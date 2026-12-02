/**
 * macOS (and best-effort Linux) data sources for the `host` tool. Each returns the same shape the
 * Windows PowerShell scripts in host.ts produce, so host.ts formats both the same way.
 * Only fixed absolute binaries run; caller values go in argv, never into a shell string.
 */

import { execFile, spawn } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { accessSync, existsSync, constants as fsConstants, readdirSync, statSync } from 'node:fs'
import os from 'node:os'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

function firstExisting(candidates: readonly string[]): string {
  return candidates.find((p) => existsSync(p)) ?? (candidates[0] as string)
}

async function tryRun(
  file: string,
  args: readonly string[],
  timeout = 8000,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(file, [...args], {
      timeout,
      maxBuffer: 32 * 1024 * 1024,
      env: env ?? { ...process.env, LC_ALL: 'C' },
    })
    return stdout
  } catch (err) {
    return (err as { stdout?: string }).stdout ?? ''
  }
}

const TOOLS = [
  'node',
  'python3',
  'git',
  'pwsh',
  'brew',
  'docker',
  'ffmpeg',
  'ffprobe',
  'yt-dlp',
  'magick',
  'mediainfo',
  'adb',
  'fastboot',
  'java',
  'gradle',
  'scrcpy',
  'xcodebuild',
  'swift',
]

/** First executable regular file named `name` on PATH or in the Homebrew/system bin dirs. */
export function whichTool(name: string): string | undefined {
  const dirs = [
    ...(process.env.PATH ?? '').split(':'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ]
  for (const d of dirs) {
    if (!d) continue
    const p = join(d, name)
    try {
      if (!statSync(p).isFile()) continue
      accessSync(p, fsConstants.X_OK)
      return p
    } catch {}
  }
  return undefined
}

/** Pure: `key: value` lines (sw_vers, route get, pmset) into a map. */
export function parseColonLines(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const m = /^\s*([^:]+?):\s*(.*)$/.exec(line)
    if (m?.[1] && m[2] !== undefined) out[m[1]] = m[2].trim()
  }
  return out
}

/** Pure: `df -kP` rows for real volumes (/, /Volumes/*, /System/Volumes/Data, /home...). */
export function parseDf(text: string): {
  mount: string
  root: string
  totalGB: number
  usedGB: number
  freeGB: number
  freePct: number | null
}[] {
  const rows: {
    mount: string
    root: string
    totalGB: number
    usedGB: number
    freeGB: number
    freePct: number | null
  }[] = []
  for (const line of text.split('\n').slice(1)) {
    const m = /\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(.+)$/.exec(line)
    if (!m?.[4]) continue
    const mount = m[4].trim()
    if (!/^\/$|^\/Volumes\/|^\/System\/Volumes\/Data$|^\/home|^\/mnt\//.test(mount)) continue
    const totalK = Number(m[1] ?? '0')
    const usedK = Number(m[2] ?? '0')
    const freeK = Number(m[3] ?? '0')
    const gb = (k: number) => Math.round((k / 1024 / 1024) * 10) / 10
    rows.push({
      mount,
      root: mount,
      totalGB: gb(totalK),
      usedGB: gb(usedK),
      freeGB: gb(freeK),
      freePct: totalK > 0 ? Math.round((freeK / totalK) * 1000) / 10 : null,
    })
  }
  return rows
}

/** Pure: USB devices from `system_profiler SPUSBDataType -json` (nested hubs flattened, hubs dropped). */
export function parseUsbTree(json: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  const walk = (items: unknown): void => {
    if (!Array.isArray(items)) return
    for (const it of items as Record<string, unknown>[]) {
      const name = String(it._name ?? '')
      if (name && !/hub|bus$/i.test(name) && out.length < 25) {
        out.push({
          name,
          manufacturer: it.manufacturer ?? null,
          vid: it.vendor_id ?? null,
          pid: it.product_id ?? null,
          serial: it.serial_num ?? null,
        })
      }
      walk(it._items)
    }
  }
  try {
    walk((JSON.parse(json) as { SPUSBDataType?: unknown }).SPUSBDataType)
  } catch {}
  return out
}

export async function posixSystemInfo(): Promise<Record<string, unknown>> {
  const isMac = process.platform === 'darwin'
  const [sw, model, df, batt, displays, usb] = await Promise.all([
    isMac ? tryRun('/usr/bin/sw_vers', []) : Promise.resolve(''),
    isMac ? tryRun('/usr/sbin/sysctl', ['-n', 'hw.model']) : Promise.resolve(''),
    tryRun('/bin/df', ['-kP']),
    isMac ? tryRun('/usr/bin/pmset', ['-g', 'batt']) : Promise.resolve(''),
    isMac
      ? tryRun('/usr/sbin/system_profiler', ['SPDisplaysDataType', '-json'], 20000)
      : Promise.resolve(''),
    isMac
      ? tryRun('/usr/sbin/system_profiler', ['SPUSBDataType', '-json'], 20000)
      : Promise.resolve(''),
  ])
  let comPorts: string[] = []
  try {
    comPorts = readdirSync('/dev')
      .filter((n) => /^cu\./.test(n) || /^tty(?:USB|ACM)\d/.test(n))
      .map((n) => `/dev/${n}`)
  } catch {}
  const v = parseColonLines(sw)
  const batteryMatch = /(\d+)%;\s*([^;]+)/.exec(batt)
  const onAcPower = /AC Power/i.test(batt)
  let gpus: unknown[] = []
  try {
    const parsed = JSON.parse(displays) as { SPDisplaysDataType?: Record<string, unknown>[] }
    gpus = (parsed.SPDisplaysDataType ?? []).map((g) => ({
      name: g.sppci_model ?? g._name,
      vram: g.spdisplays_vram ?? g.spdisplays_vram_shared ?? null,
      cores: g.sppci_cores ?? null,
    }))
  } catch {}
  const toolchains: Record<string, string> = {}
  for (const t of TOOLS) {
    const p = whichTool(t)
    if (p) toolchains[t] = p
  }
  const home = os.homedir()
  const androidSdkPath = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(home, 'Library', 'Android', 'sdk'),
    join(home, 'Android', 'Sdk'),
  ].find((c): c is string => Boolean(c && existsSync(join(c, 'platform-tools'))))
  let androidSdk: Record<string, unknown> | undefined
  if (androidSdkPath) {
    const ptPath = join(androidSdkPath, 'platform-tools')
    let buildTools: string[] = []
    try {
      buildTools = readdirSync(join(androidSdkPath, 'build-tools'), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
    } catch {}
    androidSdk = { path: androidSdkPath, platformTools: ptPath, buildTools }
    const adb = join(ptPath, 'adb')
    const fb = join(ptPath, 'fastboot')
    if (!toolchains.adb && existsSync(adb)) toolchains.adb = adb
    if (!toolchains.fastboot && existsSync(fb)) toolchains.fastboot = fb
  }
  return {
    osName: v.ProductName ?? os.type(),
    osVersion: v.ProductVersion ?? os.release(),
    osBuild: v.BuildVersion ?? null,
    model: model.trim() || null,
    drives: parseDf(df),
    gpus,
    battery: batteryMatch
      ? {
          percent: Number(batteryMatch[1]),
          chargePct: Number(batteryMatch[1]),
          state: batteryMatch[2]?.trim(),
          onAcPower,
        }
      : null,
    comPorts,
    serialDevices: comPorts.map((port) => ({ port, name: port.replace(/^\/dev\/(?:cu\.)?/, '') })),
    usbDevices: parseUsbTree(usb),
    toolchains,
    ...(androidSdk ? { androidSdk } : {}),
  }
}

/** Pure: `ping -c N` summary into loss and round-trip stats. */
export function parsePing(target: string, text: string): Record<string, unknown> {
  const sent = Number(/(\d+) packets transmitted/.exec(text)?.[1] ?? 3)
  const received = Number(/(\d+) (?:packets )?received/.exec(text)?.[1] ?? 0)
  const rtt = /= ([\d.]+)\/([\d.]+)\/([\d.]+)\//.exec(text)
  const lossPct = sent > 0 ? Math.round(((sent - received) / sent) * 1000) / 10 : 100
  if (!rtt) {
    return {
      target,
      received,
      sent,
      lossPct,
      minMs: null,
      avgMs: null,
      maxMs: null,
      jitterMs: null,
    }
  }
  const [minMs, avgMs, maxMs] = [rtt[1], rtt[2], rtt[3]].map(Number) as [number, number, number]
  return {
    target,
    received,
    sent,
    lossPct,
    minMs,
    avgMs,
    maxMs,
    jitterMs: Math.round((maxMs - minMs) * 100) / 100,
  }
}

/** Pure: established-socket counts per process from `lsof -Fpc`. */
export function parseLsofProcs(text: string): { pid: number; process: string; count: number }[] {
  const counts = new Map<number, { pid: number; process: string; count: number }>()
  let pid = 0
  let name = 'unknown'
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('c')) name = line.slice(1)
    else if (line.startsWith('n') && pid > 0) {
      const row = counts.get(pid) ?? { pid, process: name, count: 0 }
      row.count += 1
      counts.set(pid, row)
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count)
}

export async function posixNetDiag(): Promise<Record<string, unknown>> {
  const adapters = Object.entries(os.networkInterfaces()).flatMap(([name, addrs]) =>
    (addrs ?? [])
      .filter((a) => !a.internal)
      .map((a) => ({ name, family: a.family, address: a.address, mac: a.mac })),
  )
  const isMac = process.platform === 'darwin'
  const lsofBin = firstExisting(['/usr/sbin/lsof', '/usr/bin/lsof'])
  const ipBin = firstExisting(['/sbin/ip', '/usr/sbin/ip', '/usr/bin/ip'])
  const pingBin = firstExisting(['/sbin/ping', '/usr/bin/ping', '/bin/ping'])
  const [route, dnsText, established] = await Promise.all([
    isMac
      ? tryRun('/sbin/route', ['-n', 'get', 'default'])
      : tryRun(ipBin, ['route', 'show', 'default']),
    isMac ? tryRun('/usr/sbin/scutil', ['--dns']) : tryRun('/bin/cat', ['/etc/resolv.conf']),
    tryRun(lsofBin, ['-nP', '-iTCP', '-sTCP:ESTABLISHED', '-Fpcn']),
  ])
  const gateway = isMac
    ? (parseColonLines(route).gateway ?? null)
    : (/via (\S+)/.exec(route)?.[1] ?? null)
  const dnsServers = [
    ...new Set(
      [...dnsText.matchAll(/nameserver(?:\[\d+\])?\s*:?\s*([0-9a-f.:]+)/gi)].map((m) => m[1]),
    ),
  ]
  const targets = [...(gateway ? [gateway] : []), '1.1.1.1', '8.8.8.8']
  const pings = await Promise.all(
    targets.map(async (t) => {
      const isV6 = t.includes(':')
      if (isMac && isV6) {
        return parsePing(t, await tryRun('/sbin/ping6', ['-c', '3', t], 10000))
      }
      return parsePing(t, await tryRun(pingBin, ['-c', '3', '-W', isMac ? '1200' : '2', t], 10000))
    }),
  )
  const started = Date.now()
  let dnsOk = true
  let dnsError: string | undefined
  try {
    await lookup('example.com')
  } catch (err) {
    dnsOk = false
    dnsError = err instanceof Error ? err.message : String(err)
  }
  const dnsMs = Date.now() - started
  return {
    adapters,
    gateway,
    dnsServers,
    pings,
    dnsMs,
    dnsLookupMs: dnsMs,
    dnsOk,
    ...(dnsError ? { dnsError } : {}),
    topSocketProcesses: parseLsofProcs(established)
      .slice(0, 8)
      .map((p) => ({ pid: p.pid, process: p.process, establishedSockets: p.count })),
  }
}

/** Pure: `[dd-]hh:mm:ss.ss` / `mm:ss.ss` CPU time to seconds. */
export function cpuSeconds(t: string): number {
  const [dayPart, rest] = t.includes('-') ? t.split('-') : ['0', t]
  const parts = (rest ?? '').replaceAll(',', '.').split(':').map(Number)
  let s = 0
  for (const p of parts) s = s * 60 + (Number.isFinite(p) ? p : 0)
  return Math.round((Number(dayPart) * 86400 + s) * 100) / 100
}

export async function posixProcesses(
  filter: string,
  limit: number,
  sortBy: 'cpu' | 'mem',
): Promise<Record<string, unknown>> {
  const text = await tryRun('/bin/ps', ['-axww', '-o', 'pid=,rss=,time=,comm='])
  const needle = filter.toLowerCase()
  const procs = text
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => {
      const path = m[4]?.trim() ?? ''
      return {
        pid: Number(m[1]),
        name: basename(path),
        memMB: Math.round((Number(m[2]) / 1024) * 10) / 10,
        cpuSec: cpuSeconds(m[3] ?? ''),
        threads: null,
        handles: null,
        path: path.startsWith('/') ? path : null,
      }
    })
    .filter((p) => needle === '' || p.name.toLowerCase().includes(needle))
    .sort((a, b) => (sortBy === 'cpu' ? b.cpuSec - a.cpuSec : b.memMB - a.memMB))
    .slice(0, limit)
  return { processes: procs }
}

/** Pure: `lsof -F pcn` listener rows (n = `addr:port`, `*:port`, `[::1]:port`). */
export function parseLsofPorts(
  text: string,
  proto: 'TCP' | 'UDP',
): { proto: 'TCP' | 'UDP'; localAddress: string; port: number; pid: number; process: string }[] {
  const rows: {
    proto: 'TCP' | 'UDP'
    localAddress: string
    port: number
    pid: number
    process: string
  }[] = []
  const seen = new Set<string>()
  let pid = 0
  let name = 'unknown'
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('c'))
      name = line
        .slice(1)
        .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(Number.parseInt(h, 16)))
    else if (line.startsWith('n')) {
      const m = /^n(.*):(\d+)$/.exec(line)
      if (!m || m[1]?.includes('->')) continue
      const localAddress = (m[1] ?? '').replace(/^\[|\]$/g, '').replace(/^\*$/, '0.0.0.0')
      const key = `${pid}|${localAddress}|${m[2]}`
      if (seen.has(key)) continue
      seen.add(key)
      rows.push({ proto, localAddress, port: Number(m[2]), pid, process: name })
    }
  }
  return rows
}

export async function posixPorts(): Promise<{ tcp: unknown[]; udp: unknown[] }> {
  const lsofBin = firstExisting(['/usr/sbin/lsof', '/usr/bin/lsof'])
  const [tcp, udp, comm, cmd] = await Promise.all([
    tryRun(lsofBin, ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn']),
    tryRun(lsofBin, ['-nP', '-iUDP', '-Fpcn']),
    tryRun('/bin/ps', ['-axww', '-o', 'pid=,comm=']),
    tryRun('/bin/ps', ['-axww', '-o', 'pid=,command=']),
  ])
  const byPid = (text: string) =>
    new Map(
      text
        .split('\n')
        .map((l) => /^\s*(\d+)\s+(.+)$/.exec(l))
        .filter((m): m is RegExpExecArray => m !== null)
        .map((m) => [Number(m[1]), (m[2] ?? '').trim()] as const),
    )
  const paths = byPid(comm)
  const commands = byPid(cmd)
  const enrich = (r: ReturnType<typeof parseLsofPorts>[number]) => {
    const path = paths.get(r.pid) ?? null
    const fullName = path ? basename(path) : r.process
    return {
      ...r,
      process: fullName || r.process,
      path: path?.startsWith('/') ? path : null,
      command: commands.get(r.pid) ?? null,
    }
  }
  return {
    tcp: parseLsofPorts(tcp, 'TCP').map(enrich),
    udp: parseLsofPorts(udp, 'UDP').map(enrich),
  }
}

/** Pure: parse one unified-log ndjson line into the event shape host.ts reports. */
export function parseLogEventLine(line: string): Record<string, unknown> | undefined {
  if (!line.startsWith('{')) return undefined
  try {
    const e = JSON.parse(line) as Record<string, unknown>
    const msg = String(e.eventMessage ?? '')
      .replace(/\s+/g, ' ')
      .trim()
    return {
      time: e.timestamp,
      id: null,
      level: e.messageType,
      provider: e.subsystem || basename(String(e.processImagePath ?? '')) || 'unknown',
      message: msg.length > 300 ? `${msg.slice(0, 297)}...` : msg,
    }
  } catch {
    return undefined
  }
}

/** Pure: unified-log ndjson lines into the event shape host.ts reports. */
export function parseLogNdjson(text: string, limit: number): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = []
  for (const line of text.split('\n')) {
    const parsed = parseLogEventLine(line)
    if (parsed) events.push(parsed)
  }
  return events.slice(-limit).reverse()
}

/** Pure: builds `/usr/bin/log show` args (includes `--info` when requesting Information events). */
export function buildMacLogShowArgs(level: string | undefined, hours: number): string[] {
  const predicate =
    level === 'Warning'
      ? 'messageType == default'
      : level === 'Information'
        ? 'messageType == info'
        : 'messageType == error OR messageType == fault'
  return [
    'show',
    '--style',
    'ndjson',
    ...(level === 'Information' ? ['--info'] : []),
    '--last',
    `${hours > 0 ? hours : 1}h`,
    '--predicate',
    predicate,
  ]
}

/**
 * macOS unified log (`log show`), streamed into a bounded ring so large windows never blow
 * maxBuffer and always return the newest `limit` events.
 */
export async function posixEventLogs(
  level: string | undefined,
  limit: number,
  hours: number,
): Promise<Record<string, unknown>> {
  if (process.platform !== 'darwin') {
    return {
      logName: 'journal',
      count: 0,
      events: [],
      error: 'event_logs is supported on macOS and Windows',
    }
  }
  const args = buildMacLogShowArgs(level, hours)
  const cap = Math.max(1, limit)
  const ring: Record<string, unknown>[] = []
  let writeIdx = 0
  let totalSeen = 0
  await new Promise<void>((resolve) => {
    const child = spawn('/usr/bin/log', args, {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, LC_ALL: 'C' },
    })
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
      finish()
    }, 25_000)
    const rl = createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      const ev = parseLogEventLine(line)
      if (!ev) return
      ring[writeIdx] = ev
      writeIdx = (writeIdx + 1) % cap
      totalSeen++
    })
    child.on('error', finish)
    child.on('close', finish)
  })
  const ordered =
    totalSeen <= cap
      ? ring.slice(0, totalSeen)
      : [...ring.slice(writeIdx), ...ring.slice(0, writeIdx)]
  const events = ordered.reverse()
  return { logName: 'unified', count: events.length, events }
}

const UTF8_ENV = () => ({ ...process.env, LANG: 'en_US.UTF-8', LC_CTYPE: 'en_US.UTF-8' })

export async function posixClipboardRead(): Promise<string> {
  return process.platform === 'darwin' ? await tryRun('/usr/bin/pbpaste', [], 4000, UTF8_ENV()) : ''
}

/** Writes UTF-8 text through pbcopy's stdin (never argv), with a bounded timeout. */
export function posixClipboardWrite(text: string): Promise<void> {
  if (process.platform !== 'darwin') {
    return Promise.reject(new Error('Clipboard write is supported on Windows and macOS only'))
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const child = spawn('/usr/bin/pbcopy', [], {
      stdio: ['pipe', 'ignore', 'ignore'],
      env: UTF8_ENV(),
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGKILL')
      } catch {}
      reject(new Error('pbcopy timed out'))
    }, 4000)
    const done = (err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve()
    }
    child.on('error', done)
    child.on('close', (code) => (code === 0 ? done() : done(new Error(`pbcopy exited ${code}`))))
    child.stdin.end(text, 'utf8')
  })
}

/** Opens a URL or file with its default app (`open`, or `xdg-open` on Linux). */
export async function posixOpen(target: string): Promise<void> {
  const opener = process.platform === 'darwin' ? '/usr/bin/open' : '/usr/bin/xdg-open'
  await execFileAsync(opener, [target], { timeout: 5000 })
}
