/**
 * Egress URL and IP filtering and validation against McphConfig.
 */

import { execFile } from 'node:child_process'
import * as dns from 'node:dns/promises'
import { realpathSync } from 'node:fs'
import { isIP } from 'node:net'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { HarnessError } from '../errors.ts'
import { isBlockedIp, isLoopbackIp } from '../net/ip-guard.ts'
import { firstExisting, foldPath } from '../platform.ts'
import type { McphConfig } from '../types.ts'

export { isBlockedIp, isLoopbackIp }

/** Decides whether a loopback port is served by a process the agent started. */
export type AgentOwnedPortCheck = (port: number) => Promise<boolean>

export interface EgressOptions {
  readonly isAgentOwnedPort?: AgentOwnedPortCheck
}

/**
 * Local loopback ports the browser may reach (configured ports minus the harness's own).
 */
export function allowedLocalPorts(config: McphConfig): number[] {
  return config.browserAllowedLocalPorts.filter(
    (p) => p !== config.publicPort && p !== config.adminPort && p !== config.tailnetServePort,
  )
}

/**
 * Loopback port decision. Harness ports are excluded first, so neither configured ports
 * nor the agent-owned probe can admit them.
 */
async function isLocalPortAllowed(
  port: number,
  config: McphConfig,
  options: EgressOptions,
): Promise<boolean> {
  const isHarnessPort =
    port === config.publicPort || port === config.adminPort || port === config.tailnetServePort
  if (isHarnessPort) return false
  if (config.browserAllowedLocalPorts.includes(port)) return true
  if (!options.isAgentOwnedPort) return false
  try {
    return await options.isAgentOwnedPort(port)
  } catch {
    return false
  }
}

export interface ProcessRow {
  readonly pid: number
  readonly ppid: number
  readonly exe?: string | null
}

export interface ListenerRow {
  readonly port: number
  readonly pid: number
}

/**
 * Loopback ports whose listener is a JobManager job (a process running as the jobwrap
 * executable) or a descendant of one. Pure: callers supply the process and listener tables.
 */
export function ownedLoopbackPorts(
  procs: readonly ProcessRow[],
  listeners: readonly ListenerRow[],
  jobwrapExe: string,
): Set<number> {
  const wrapper = foldPath(jobwrapExe)
  const children = new Map<number, number[]>()
  for (const p of procs) {
    const list = children.get(p.ppid) ?? []
    list.push(p.pid)
    children.set(p.ppid, list)
  }
  const stack = procs.filter((p) => foldPath(p.exe ?? '') === wrapper).map((p) => p.pid)
  const owned = new Set<number>()
  while (stack.length > 0) {
    const pid = stack.pop() as number
    if (owned.has(pid)) continue
    owned.add(pid)
    for (const child of children.get(pid) ?? []) stack.push(child)
  }
  const ports = new Set<number>()
  for (const l of listeners) {
    if (owned.has(l.pid)) ports.add(l.port)
  }
  return ports
}

const OWNED_PORT_TTL_MS = 3000
const execFileAsync = promisify(execFile)

/**
 * Builds the agent-owned loopback probe for the given jobwrap executable. One batched
 * PowerShell/CIM query per refresh, cached for ~3s. Any probe failure fails closed.
 * Uses Windows process and port metadata. Other platforms fail closed.
 */
export function makeAgentOwnedPortChecker(jobwrapExe: string): AgentOwnedPortCheck {
  if (process.platform !== 'win32') return makePosixAgentOwnedPortChecker(jobwrapExe)

  const script = [
    '$procs = @(Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; exe = $_.ExecutablePath } })',
    '$listeners = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ port = [int]$_.LocalPort; pid = [int]$_.OwningProcess } })',
    '[pscustomobject]@{ procs = $procs; listeners = $listeners } | ConvertTo-Json -Compress -Depth 4',
  ].join('; ')

  let cached: { readonly at: number; readonly ports: Set<number> } | undefined
  let inflight: Promise<void> | undefined

  const probe = async (): Promise<void> => {
    let ports = new Set<number>()
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, timeout: 8000, maxBuffer: 16 * 1024 * 1024 },
      )
      const data = JSON.parse(stdout) as {
        procs?: ProcessRow[] | ProcessRow
        listeners?: ListenerRow[] | ListenerRow
      }
      const toArray = <T>(v: T[] | T | undefined): T[] =>
        v === undefined ? [] : Array.isArray(v) ? v : [v]
      ports = ownedLoopbackPorts(toArray(data.procs), toArray(data.listeners), jobwrapExe)
    } catch {
      ports = new Set()
    }
    cached = { at: Date.now(), ports }
  }

  return async (port: number): Promise<boolean> => {
    if (!cached || Date.now() - cached.at > OWNED_PORT_TTL_MS) {
      inflight ??= probe().finally(() => {
        inflight = undefined
      })
      await inflight
    }
    return cached?.ports.has(port) ?? false
  }
}

/** POSIX jobwrap runs as `node .../native/posix/jobwrap.ts ...`, so it is found by command line. */
const POSIX_JOBWRAP_SCRIPT = resolve(import.meta.dirname, '../../native/posix/jobwrap.ts')
const POSIX_JOBWRAP_REAL = (() => {
  try {
    return realpathSync.native(POSIX_JOBWRAP_SCRIPT)
  } catch {
    return POSIX_JOBWRAP_SCRIPT
  }
})()

/** Pure: `ps -axww -o pid=,ppid=,command=` rows; jobwrap processes get `exe` = the wrapper path. */
export function parsePsRows(stdout: string, jobwrapExe: string): ProcessRow[] {
  const rows: ProcessRow[] = []
  const prefixes = [
    `${process.execPath} ${POSIX_JOBWRAP_SCRIPT} `,
    `${process.execPath} ${POSIX_JOBWRAP_REAL} `,
  ]
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (!m) continue
    const command = m[3] ?? ''
    const isWrapper = prefixes.some((p) => command.startsWith(p))
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      exe: isWrapper ? jobwrapExe : null,
    })
  }
  return rows
}

/** Pure: `lsof -nP -iTCP -sTCP:LISTEN -Fpn` output (p<pid> then n<addr>:<port> lines). */
export function parseLsofListeners(stdout: string): ListenerRow[] {
  const out: ListenerRow[] = []
  let pid = 0
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n')) {
      const port = Number(/:(\d+)$/.exec(line)?.[1])
      if (pid > 0 && Number.isInteger(port) && port > 0) out.push({ port, pid })
    }
  }
  return out
}

/** Pure: Linux `ss -H -ltnp` listening TCP sockets into `{ port, pid }` listener rows. */
export function parseSsListeners(stdout: string): ListenerRow[] {
  const out: ListenerRow[] = []
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split(/\s+/)
    const localCol = parts[3]
    if (!localCol) continue
    const port = Number(/:(\d+)$/.exec(localCol)?.[1])
    if (!Number.isInteger(port) || port <= 0) continue
    for (const m of line.matchAll(/\("[^"]+",pid=(\d+)/g)) {
      const pid = Number(m[1])
      if (pid > 0) out.push({ port, pid })
    }
  }
  return out
}

async function runPosixProbe(file: string, args: readonly string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync(file, [...args], {
      timeout: 8000,
      maxBuffer: 16 * 1024 * 1024,
    })
    return stdout
  } catch (err) {
    return (err as { stdout?: string }).stdout ?? ''
  }
}

function makePosixAgentOwnedPortChecker(jobwrapExe: string): AgentOwnedPortCheck {
  const psBin = firstExisting(['/bin/ps', '/usr/bin/ps']) ?? '/bin/ps'
  const ssBin =
    process.platform === 'linux'
      ? firstExisting(['/usr/bin/ss', '/sbin/ss', '/usr/sbin/ss', '/bin/ss'])
      : undefined
  const lsofBin = firstExisting(['/usr/sbin/lsof', '/usr/bin/lsof'])
  let cached: { readonly at: number; readonly ports: Set<number> } | undefined
  let inflight: Promise<void> | undefined
  const probe = async (): Promise<void> => {
    let ports = new Set<number>()
    try {
      const [psOut, listenOut] = await Promise.all([
        runPosixProbe(psBin, ['-axww', '-o', 'pid=,ppid=,command=']),
        ssBin
          ? runPosixProbe(ssBin, ['-H', '-ltnp'])
          : lsofBin
            ? runPosixProbe(lsofBin, ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'])
            : Promise.resolve(''),
      ])
      ports = ownedLoopbackPorts(
        parsePsRows(psOut, jobwrapExe),
        ssBin ? parseSsListeners(listenOut) : parseLsofListeners(listenOut),
        jobwrapExe,
      )
    } catch {
      ports = new Set()
    }
    cached = { at: Date.now(), ports }
  }
  return async (port: number): Promise<boolean> => {
    if (!cached || Date.now() - cached.at > OWNED_PORT_TTL_MS) {
      inflight ??= probe().finally(() => {
        inflight = undefined
      })
      await inflight
    }
    return cached?.ports.has(port) ?? false
  }
}

/**
 * Asserts that a raw URL is allowed according to protocol, host, port, and IP egress rules.
 */
export async function assertUrlAllowed(
  rawUrl: string,
  config: McphConfig,
  options: EgressOptions = {},
): Promise<URL> {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new HarnessError(`Invalid URL: ${rawUrl}`, 'BROWSER_BLOCKED_URL', {
      hint: 'URL must be a valid absolute HTTP/HTTPS or about:blank URL.',
    })
  }

  const protocol = url.protocol.toLowerCase()

  if (protocol === 'about:') {
    if (url.href === 'about:blank' || url.pathname === 'blank') {
      return url
    }
    throw new HarnessError(`Blocked about: URL: ${rawUrl}`, 'BROWSER_BLOCKED_URL', {
      hint: 'Only about:blank is permitted.',
    })
  }

  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new HarnessError(`Blocked protocol ${protocol}: ${rawUrl}`, 'BROWSER_BLOCKED_URL', {
      hint: 'Only http:, https:, and about:blank are allowed.',
    })
  }

  let hostname = url.hostname.toLowerCase()
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    hostname = hostname.slice(1, -1)
  }

  const port = url.port ? Number(url.port) : protocol === 'https:' ? 443 : 80

  const isExplicitLoopback =
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    (isIP(hostname) !== 0 && isLoopbackIp(hostname))

  if (isExplicitLoopback) {
    if (!(await isLocalPortAllowed(port, config, options))) {
      const ports = allowedLocalPorts(config).join(', ') || 'none configured'
      throw new HarnessError(
        `Local port ${port} is not explicitly allowed. Allowed local ports: ${ports}`,
        'BROWSER_BLOCKED_URL',
        {
          hint: `Allowed local ports: ${ports}. Run the dev server on one of them or add its port to browserAllowedLocalPorts; ports opened by servers you start with exec are allowed automatically.`,
        },
      )
    }

    if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
      try {
        const resolved = await dns.lookup(hostname, { all: true })
        if (!resolved || resolved.length === 0) {
          throw new HarnessError(
            `Failed DNS lookup for local domain: ${hostname}`,
            'BROWSER_BLOCKED_URL',
            { hint: 'Verify the local hostname resolves to a loopback address.' },
          )
        }
        for (const entry of resolved) {
          if (!isLoopbackIp(entry.address)) {
            throw new HarnessError(
              `Domain ${hostname} resolved to non-loopback IP ${entry.address}`,
              'BROWSER_BLOCKED_URL',
              { hint: 'Loopback hostnames must resolve strictly to 127.0.0.0/8 or ::1.' },
            )
          }
        }
      } catch (err) {
        if (err instanceof HarnessError) throw err
        throw new HarnessError(`DNS lookup failed for ${hostname}`, 'BROWSER_BLOCKED_URL', {
          cause: err,
          hint: 'Verify local DNS resolution or use 127.0.0.1 directly with an allowed port.',
        })
      }
    }

    return url
  }

  if (isIP(hostname) !== 0) {
    if (isBlockedIp(hostname)) {
      throw new HarnessError(`IP address ${hostname} is blocked`, 'BROWSER_BLOCKED_URL', {
        hint: 'Private, loopback, link-local (169.254.x.x), and CGNAT (100.64.x.x) IPs are blocked by browser egress policy.',
      })
    }
    return url
  }

  try {
    const resolved = await dns.lookup(hostname, { all: true })
    if (!resolved || resolved.length === 0) {
      throw new HarnessError(
        `DNS lookup returned no addresses for ${hostname}`,
        'BROWSER_BLOCKED_URL',
        { hint: 'Verify the domain name exists and DNS is reachable.' },
      )
    }
    for (const entry of resolved) {
      if (isBlockedIp(entry.address)) {
        throw new HarnessError(
          `Domain ${hostname} resolved to blocked IP ${entry.address} (DNS rebinding prevention)`,
          'BROWSER_BLOCKED_URL',
          { hint: 'DNS resolution to private, loopback, or link-local IPs is blocked.' },
        )
      }
    }
  } catch (err) {
    if (err instanceof HarnessError) throw err
    throw new HarnessError(`DNS lookup failed for domain ${hostname}`, 'BROWSER_BLOCKED_URL', {
      cause: err,
      hint: 'Verify hostname spelling and network/DNS connectivity.',
    })
  }

  return url
}

/**
 * Checks if a raw URL is allowed, returning an allowed boolean and optional reason.
 */
export async function isUrlAllowed(
  rawUrl: string,
  config: McphConfig,
  options: EgressOptions = {},
): Promise<{ readonly allowed: boolean; readonly reason?: string }> {
  try {
    await assertUrlAllowed(rawUrl, config, options)
    return { allowed: true }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return { allowed: false, reason }
  }
}
