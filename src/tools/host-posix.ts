/**
 * macOS and Linux data sources for the `host` tool. Each returns the same shape the
 * Windows PowerShell scripts in host.ts produce, so host.ts formats all platforms the same way.
 * Only fixed absolute binaries run; caller values go in argv, never into a shell string.
 */

import { execFile, spawn } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import {
  accessSync,
  existsSync,
  constants as fsConstants,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs'
import os from 'node:os'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { firstExisting as findExisting } from '../platform.ts'

const execFileAsync = promisify(execFile)

function firstExisting(candidates: readonly string[]): string {
  return findExisting(candidates) ?? (candidates[0] as string)
}

function readSmallFile(path: string): string {
  try {
    return readFileSync(path, 'utf8').replaceAll('\0', '').trim()
  } catch {
    return ''
  }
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
  'gcc',
  'g++',
  'clang',
  'rustc',
  'cargo',
  'go',
  'nvidia-smi',
  'systemctl',
  'apt',
  'dnf',
  'pacman',
]

/** First executable regular file named `name` on PATH or in the Homebrew/system bin dirs. */
export function whichTool(name: string): string | undefined {
  const dirs = [
    ...(process.env.PATH ?? '').split(':'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/snap/bin',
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
    if (
      !/^\/$|^\/Volumes\/|^\/System\/Volumes\/Data$|^\/home(?:\/|$)|^\/mnt\/|^\/media\/|^\/run\/media\/|^\/var(?:\/|$)|^\/srv(?:\/|$)|^\/opt(?:\/|$)|^\/data(?:\/|$)/.test(
        mount,
      )
    )
      continue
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

/** Pure: `/etc/os-release` key=value lines into OS name, version, and build/codename. */
export function parseOsRelease(text: string): {
  name: string | null
  version: string | null
  build: string | null
} {
  const map: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    let val = trimmed.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).replace(/\\(["\\$`])/g, '$1')
    }
    map[key] = val
  }
  return {
    name: map.PRETTY_NAME || map.NAME || null,
    version: map.VERSION_ID || map.VERSION || null,
    build: map.BUILD_ID || map.VERSION_CODENAME || map.ID || null,
  }
}

/** Pure: `lspci` lines into GPU controller entries. */
export function parseLspciGpus(text: string): { name: string; vram: string | null; cores: null }[] {
  const out: { name: string; vram: string | null; cores: null }[] = []
  for (const line of text.split('\n')) {
    const m = /(?:VGA compatible controller|3D controller|Display controller):\s*(.+)$/i.exec(line)
    if (m?.[1]) out.push({ name: m[1].trim(), vram: null, cores: null })
  }
  return out
}

/** Pure: `nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader` lines. */
export function parseNvidiaSmiGpus(
  text: string,
): { name: string; vram: string | null; driver: string | null }[] {
  const out: { name: string; vram: string | null; driver: string | null }[] = []
  for (const line of text.split('\n')) {
    const parts = line
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    if (parts.length >= 2 && parts[0]) {
      out.push({ name: parts[0], vram: parts[1] ?? null, driver: parts[2] ?? null })
    }
  }
  return out
}

function readLinuxBattery(): {
  percent: number
  chargePct: number
  state: string
  onAcPower: boolean
} | null {
  try {
    const entries = readdirSync('/sys/class/power_supply')
    const bat = entries.find((e) => /^BAT\d*$/i.test(e))
    if (!bat) return null
    const cap = Number(readSmallFile(`/sys/class/power_supply/${bat}/capacity`))
    if (!Number.isFinite(cap)) return null
    const state = readSmallFile(`/sys/class/power_supply/${bat}/status`) || 'Unknown'
    const ac = entries.find((e) => /^(?:AC|ADP|ACAD)\d*$/i.test(e))
    const acOnline = ac ? readSmallFile(`/sys/class/power_supply/${ac}/online`) === '1' : false
    return {
      percent: cap,
      chargePct: cap,
      state,
      onAcPower: acOnline || /charging|full/i.test(state),
    }
  } catch {
    return null
  }
}

function readLinuxUsbDevices(): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  try {
    for (const entry of readdirSync('/sys/bus/usb/devices')) {
      if (out.length >= 25) break
      const base = `/sys/bus/usb/devices/${entry}`
      const vid = readSmallFile(`${base}/idVendor`)
      const pid = readSmallFile(`${base}/idProduct`)
      if (!vid || !pid) continue
      const devClass = readSmallFile(`${base}/bDeviceClass`)
      const product = readSmallFile(`${base}/product`)
      if (devClass === '09' || /root hub/i.test(product)) continue
      out.push({
        name: product || `${vid}:${pid}`,
        manufacturer: readSmallFile(`${base}/manufacturer`) || null,
        vid: `0x${vid}`,
        pid: `0x${pid}`,
        serial: readSmallFile(`${base}/serial`) || null,
      })
    }
  } catch {}
  return out
}

export async function posixSystemInfo(): Promise<Record<string, unknown>> {
  const isMac = process.platform === 'darwin'
  const isLinux = process.platform === 'linux'
  const dfBin = firstExisting(['/bin/df', '/usr/bin/df'])
  const lspciBin = isLinux
    ? findExisting(['/usr/bin/lspci', '/sbin/lspci', '/usr/sbin/lspci'])
    : undefined
  const nvidiaSmiBin = isLinux
    ? findExisting(['/usr/bin/nvidia-smi', '/usr/local/bin/nvidia-smi'])
    : undefined

  const [sw, model, df, batt, displays, usb, lspciOut, nvidiaOut] = await Promise.all([
    isMac ? tryRun('/usr/bin/sw_vers', []) : Promise.resolve(''),
    isMac ? tryRun('/usr/sbin/sysctl', ['-n', 'hw.model']) : Promise.resolve(''),
    tryRun(dfBin, ['-kP']),
    isMac ? tryRun('/usr/bin/pmset', ['-g', 'batt']) : Promise.resolve(''),
    isMac
      ? tryRun('/usr/sbin/system_profiler', ['SPDisplaysDataType', '-json'], 20000)
      : Promise.resolve(''),
    isMac
      ? tryRun('/usr/sbin/system_profiler', ['SPUSBDataType', '-json'], 20000)
      : Promise.resolve(''),
    lspciBin ? tryRun(lspciBin, []) : Promise.resolve(''),
    nvidiaSmiBin
      ? tryRun(nvidiaSmiBin, [
          '--query-gpu=name,memory.total,driver_version',
          '--format=csv,noheader',
        ])
      : Promise.resolve(''),
  ])
  let comPorts: string[] = []
  try {
    comPorts = readdirSync('/dev')
      .filter((n) => /^cu\./.test(n) || /^tty(?:USB|ACM)\d/.test(n))
      .map((n) => `/dev/${n}`)
  } catch {}

  let osName = os.type()
  let osVersion = os.release()
  let osBuild: string | null = null
  let hwModel: string | null = model.trim() || null
  let gpus: unknown[] = []
  let battery: Record<string, unknown> | null = null
  let usbDevices: Record<string, unknown>[] = []

  if (isMac) {
    const v = parseColonLines(sw)
    osName = v.ProductName ?? osName
    osVersion = v.ProductVersion ?? osVersion
    osBuild = v.BuildVersion ?? null
    const batteryMatch = /(\d+)%;\s*([^;]+)/.exec(batt)
    const onAcPower = /AC Power/i.test(batt)
    if (batteryMatch) {
      battery = {
        percent: Number(batteryMatch[1]),
        chargePct: Number(batteryMatch[1]),
        state: batteryMatch[2]?.trim(),
        onAcPower,
      }
    }
    try {
      const parsed = JSON.parse(displays) as { SPDisplaysDataType?: Record<string, unknown>[] }
      gpus = (parsed.SPDisplaysDataType ?? []).map((g) => ({
        name: g.sppci_model ?? g._name,
        vram: g.spdisplays_vram ?? g.spdisplays_vram_shared ?? null,
        cores: g.sppci_cores ?? null,
      }))
    } catch {}
    usbDevices = parseUsbTree(usb)
  } else if (isLinux) {
    const osRel = parseOsRelease(
      readSmallFile('/etc/os-release') || readSmallFile('/usr/lib/os-release'),
    )
    osName = osRel.name ?? osName
    osVersion = osRel.version ?? osVersion
    osBuild = osRel.build ?? os.release()
    hwModel =
      readSmallFile('/sys/devices/virtual/dmi/id/product_name') ||
      readSmallFile('/proc/device-tree/model') ||
      null
    battery = readLinuxBattery()
    const nvGpus = parseNvidiaSmiGpus(nvidiaOut)
    const pciGpus = parseLspciGpus(lspciOut)
    gpus =
      nvGpus.length > 0 ? [...nvGpus, ...pciGpus.filter((g) => !/nvidia/i.test(g.name))] : pciGpus
    usbDevices = readLinuxUsbDevices()
  }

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
    osName,
    osVersion,
    osBuild,
    model: hwModel,
    drives: parseDf(df),
    gpus,
    battery,
    comPorts,
    serialDevices: comPorts.map((port) => ({ port, name: port.replace(/^\/dev\/(?:cu\.)?/, '') })),
    usbDevices,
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

/** Pure: established-socket counts per process from Linux `ss -H -tnp state established`. */
export function parseSsEstablishedProcs(
  text: string,
): { pid: number; process: string; count: number }[] {
  const counts = new Map<number, { pid: number; process: string; count: number }>()
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const seenInLine = new Set<number>()
    for (const m of line.matchAll(/\("([^"]+)",pid=(\d+)/g)) {
      const pid = Number(m[2])
      if (!Number.isFinite(pid) || pid <= 0 || seenInLine.has(pid)) continue
      seenInLine.add(pid)
      const row = counts.get(pid) ?? { pid, process: m[1] ?? 'unknown', count: 0 }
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
  const ssBin = !isMac
    ? findExisting(['/usr/bin/ss', '/sbin/ss', '/usr/sbin/ss', '/bin/ss'])
    : undefined
  const lsofBin = findExisting(['/usr/sbin/lsof', '/usr/bin/lsof'])
  const ipBin = firstExisting(['/sbin/ip', '/usr/sbin/ip', '/usr/bin/ip', '/bin/ip'])
  const pingBin = firstExisting(['/sbin/ping', '/usr/bin/ping', '/bin/ping'])
  const resolvectlBin = !isMac
    ? findExisting(['/usr/bin/resolvectl', '/bin/resolvectl'])
    : undefined

  const [route, route6, dnsText, established] = await Promise.all([
    isMac
      ? tryRun('/sbin/route', ['-n', 'get', 'default'])
      : tryRun(ipBin, ['route', 'show', 'default']),
    isMac ? Promise.resolve('') : tryRun(ipBin, ['-6', 'route', 'show', 'default']),
    isMac
      ? tryRun('/usr/sbin/scutil', ['--dns'])
      : Promise.resolve(readSmallFile('/etc/resolv.conf')),
    ssBin
      ? tryRun(ssBin, ['-H', '-tnp', 'state', 'established'])
      : lsofBin
        ? tryRun(lsofBin, ['-nP', '-iTCP', '-sTCP:ESTABLISHED', '-Fpcn'])
        : Promise.resolve(''),
  ])
  const gateway = isMac
    ? (parseColonLines(route).gateway ?? null)
    : (/via (\S+)/.exec(route)?.[1] ?? /via (\S+)/.exec(route6)?.[1] ?? null)
  let dnsServers = [
    ...new Set(
      [...dnsText.matchAll(/nameserver(?:\[\d+\])?\s*:?\s*([0-9a-f.:]+)/gi)].map((m) => m[1]),
    ),
  ]
  if (
    !isMac &&
    resolvectlBin &&
    (dnsServers.length === 0 || (dnsServers.length === 1 && dnsServers[0] === '127.0.0.53'))
  ) {
    const resolvedOut = await tryRun(resolvectlBin, ['status'], 4000)
    const upstream = [
      ...new Set(
        [...resolvedOut.matchAll(/(?:Current DNS Server|DNS Servers):\s*([^\n]+)/gi)].flatMap(
          (m) => (m[1] ?? '').match(/[0-9a-f.:]+/gi) ?? [],
        ),
      ),
    ].filter((ip) => ip !== '127.0.0.53' && (ip.includes('.') || ip.includes(':')))
    if (upstream.length > 0) dnsServers = upstream
  }
  const targets = [...(gateway ? [gateway] : []), '1.1.1.1', '8.8.8.8']
  const pings = await Promise.all(
    targets.map(async (t) => {
      const isV6 = t.includes(':')
      if (isMac && isV6) {
        return parsePing(t, await tryRun('/sbin/ping6', ['-c', '3', t], 10000))
      }
      const pingArgs =
        !isMac && isV6
          ? ['-6', '-c', '3', '-W', '2', t]
          : ['-c', '3', '-W', isMac ? '1200' : '2', t]
      return parsePing(t, await tryRun(pingBin, pingArgs, 10000))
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
  const topProcs = ssBin ? parseSsEstablishedProcs(established) : parseLsofProcs(established)
  return {
    adapters,
    gateway,
    dnsServers,
    pings,
    dnsMs,
    dnsLookupMs: dnsMs,
    dnsOk,
    ...(dnsError ? { dnsError } : {}),
    topSocketProcesses: topProcs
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
  const psBin = firstExisting(['/bin/ps', '/usr/bin/ps'])
  const text = await tryRun(psBin, ['-axww', '-o', 'pid=,rss=,time=,comm='])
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

/** Pure: Linux `ss -H -ltnp` / `ss -H -lunp` listener rows. */
export function parseSsPorts(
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
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split(/\s+/)
    // ss -H -ltnp columns: State Recv-Q Send-Q LocalAddress:Port PeerAddress:Port [Process]
    const localCol = parts[3]
    if (!localCol) continue
    const m = /^(.+):(\d+)$/.exec(localCol)
    if (!m?.[1] || !m[2]) continue
    const port = Number(m[2])
    const localAddress = m[1]
      .replace(/^\[|\]$/g, '')
      .replace(/%[^%]+$/, '')
      .replace(/^\*$/, '0.0.0.0')
    const procMatches = [...line.matchAll(/\("([^"]+)",pid=(\d+)/g)]
    const owners =
      procMatches.length > 0
        ? procMatches.map((pm) => ({ pid: Number(pm[2]), process: pm[1] ?? 'unknown' }))
        : [{ pid: 0, process: 'unknown' }]
    for (const owner of owners) {
      const key = `${owner.pid}|${localAddress}|${port}`
      if (seen.has(key)) continue
      seen.add(key)
      rows.push({ proto, localAddress, port, pid: owner.pid, process: owner.process })
    }
  }
  return rows
}

export async function posixPorts(): Promise<{ tcp: unknown[]; udp: unknown[] }> {
  const psBin = firstExisting(['/bin/ps', '/usr/bin/ps'])
  const ssBin =
    process.platform === 'linux'
      ? findExisting(['/usr/bin/ss', '/sbin/ss', '/usr/sbin/ss', '/bin/ss'])
      : undefined
  const lsofBin = findExisting(['/usr/sbin/lsof', '/usr/bin/lsof'])
  const [tcp, udp, comm, cmd] = await Promise.all([
    ssBin
      ? tryRun(ssBin, ['-H', '-ltnp'])
      : lsofBin
        ? tryRun(lsofBin, ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn'])
        : Promise.resolve(''),
    ssBin
      ? tryRun(ssBin, ['-H', '-lunp'])
      : lsofBin
        ? tryRun(lsofBin, ['-nP', '-iUDP', '-Fpcn'])
        : Promise.resolve(''),
    tryRun(psBin, ['-axww', '-o', 'pid=,comm=']),
    tryRun(psBin, ['-axww', '-o', 'pid=,command=']),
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
    const path = r.pid > 0 ? (paths.get(r.pid) ?? null) : null
    const fullName = path ? basename(path) : r.process
    return {
      ...r,
      process: fullName || r.process,
      path: path?.startsWith('/') ? path : null,
      command: r.pid > 0 ? (commands.get(r.pid) ?? null) : null,
    }
  }
  const parse = ssBin ? parseSsPorts : parseLsofPorts
  return {
    tcp: parse(tcp, 'TCP').map(enrich),
    udp: parse(udp, 'UDP').map(enrich),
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

const SYSLOG_PRIORITY_NAMES = [
  'Emergency',
  'Alert',
  'Critical',
  'Error',
  'Warning',
  'Notice',
  'Information',
  'Debug',
] as const

/** Pure: builds Linux `journalctl` args for event_logs. */
export function buildLinuxJournalctlArgs(
  level: string | undefined,
  limit: number,
  hours: number,
): string[] {
  const prio = level === 'Warning' ? 'warning' : level === 'Information' ? 'info' : 'err'
  return [
    '-o',
    'json',
    '--no-pager',
    '--since',
    `${hours > 0 ? hours : 1} hours ago`,
    '-p',
    prio,
    '-n',
    String(Math.max(1, limit)),
    '-r',
  ]
}

/** Pure: parse one Linux `journalctl -o json` line into the event shape host.ts reports. */
export function parseJournalctlEventLine(line: string): Record<string, unknown> | undefined {
  if (!line.startsWith('{')) return undefined
  try {
    const e = JSON.parse(line) as Record<string, unknown>
    const rawTs = Number(e.__REALTIME_TIMESTAMP)
    const time =
      Number.isFinite(rawTs) && rawTs > 0 ? new Date(Math.floor(rawTs / 1000)).toISOString() : null
    const prioNum = Number(e.PRIORITY)
    const level =
      Number.isInteger(prioNum) && prioNum >= 0 && prioNum < SYSLOG_PRIORITY_NAMES.length
        ? SYSLOG_PRIORITY_NAMES[prioNum]
        : 'Error'
    const rawMsg = Array.isArray(e.MESSAGE)
      ? Buffer.from(e.MESSAGE as number[]).toString('utf8')
      : String(e.MESSAGE ?? '')
    const msg = rawMsg.replace(/\s+/g, ' ').trim()
    const pid = Number(e.SYSLOG_PID ?? e._PID)
    return {
      time,
      id: Number.isFinite(pid) && pid > 0 ? pid : null,
      level,
      provider: String(e.SYSLOG_IDENTIFIER || e._SYSTEMD_UNIT || e._COMM || 'unknown'),
      message: msg.length > 300 ? `${msg.slice(0, 297)}...` : msg,
    }
  } catch {
    return undefined
  }
}

/**
 * macOS unified log (`log show`) or Linux systemd journal (`journalctl`), streamed into a bounded
 * buffer so large windows never blow maxBuffer and always return the newest `limit` events.
 */
export async function posixEventLogs(
  level: string | undefined,
  limit: number,
  hours: number,
): Promise<Record<string, unknown>> {
  const cap = Math.max(1, limit)
  if (process.platform === 'linux') {
    const jctl = findExisting(['/usr/bin/journalctl', '/bin/journalctl'])
    if (!jctl) {
      return {
        logName: 'journal',
        count: 0,
        events: [],
        error: 'journalctl not found on this Linux host',
      }
    }
    const args = buildLinuxJournalctlArgs(level, cap, hours)
    const events: Record<string, unknown>[] = []
    await new Promise<void>((resolve) => {
      const child = spawn(jctl, args, {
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
      }, 15_000)
      const rl = createInterface({ input: child.stdout })
      rl.on('line', (line) => {
        if (events.length >= cap) return
        const ev = parseJournalctlEventLine(line)
        if (ev) events.push(ev)
      })
      child.on('error', finish)
      child.on('close', finish)
    })
    return { logName: 'journal', count: events.length, events }
  }
  if (process.platform !== 'darwin') {
    return {
      logName: 'journal',
      count: 0,
      events: [],
      error: 'event_logs is supported on Windows, macOS, and Linux',
    }
  }
  const args = buildMacLogShowArgs(level, hours)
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

export function resolveLinuxClipboardCandidates(
  mode: 'read' | 'write',
  env: NodeJS.ProcessEnv = process.env,
): { file: string; args: string[] }[] {
  const candidates: { file: string; args: string[] }[] = []
  if (env.WAYLAND_DISPLAY) {
    const wayland = findExisting(
      mode === 'read'
        ? ['/usr/bin/wl-paste', '/usr/local/bin/wl-paste', '/bin/wl-paste']
        : ['/usr/bin/wl-copy', '/usr/local/bin/wl-copy', '/bin/wl-copy'],
    )
    if (wayland) candidates.push({ file: wayland, args: mode === 'read' ? ['--no-newline'] : [] })
  }
  if (env.DISPLAY) {
    const xclip = findExisting(['/usr/bin/xclip', '/usr/local/bin/xclip', '/bin/xclip'])
    if (xclip) {
      candidates.push({
        file: xclip,
        args: ['-selection', 'clipboard', mode === 'read' ? '-o' : '-i'],
      })
    }
    const xsel = findExisting(['/usr/bin/xsel', '/usr/local/bin/xsel', '/bin/xsel'])
    if (xsel) {
      candidates.push({
        file: xsel,
        args: ['--clipboard', mode === 'read' ? '--output' : '--input'],
      })
    }
  }
  return candidates
}

/** Tries each backend in order. An empty Wayland clipboard is an answer, not a reason to fall back. */
export async function readClipboardFrom(
  candidates: readonly { file: string; args: string[] }[],
): Promise<string> {
  for (const tool of candidates) {
    try {
      const { stdout } = await execFileAsync(tool.file, tool.args, {
        timeout: 4000,
        maxBuffer: 32 * 1024 * 1024,
        env: UTF8_ENV(),
      })
      return stdout
    } catch (err) {
      const stderr = String((err as { stderr?: unknown }).stderr ?? '')
      if (/nothing is copied|no selection/i.test(stderr)) return ''
    }
  }
  return ''
}

export async function posixClipboardRead(): Promise<string> {
  if (process.platform === 'darwin') {
    return await tryRun('/usr/bin/pbpaste', [], 4000, UTF8_ENV())
  }
  if (process.platform === 'linux') {
    return await readClipboardFrom(resolveLinuxClipboardCandidates('read'))
  }
  return ''
}

/** Writes UTF-8 text through pbcopy (macOS) or wl-copy/xclip/xsel (Linux) stdin with a bounded timeout. */
export function posixClipboardWrite(text: string): Promise<void> {
  let candidates: { file: string; args: string[] }[] = []
  if (process.platform === 'darwin') {
    candidates = [{ file: '/usr/bin/pbcopy', args: [] }]
  } else if (process.platform === 'linux') {
    candidates = resolveLinuxClipboardCandidates('write')
    if (candidates.length === 0) {
      return Promise.reject(
        new Error(
          'Linux clipboard write requires wl-copy (Wayland) or xclip/xsel (X11). Install wl-clipboard or xclip.',
        ),
      )
    }
  } else {
    return Promise.reject(
      new Error('Clipboard write is supported on Windows, macOS, and Linux only'),
    )
  }
  const attempt = (cmd: { file: string; args: string[] }): Promise<void> =>
    new Promise((resolve, reject) => {
      let settled = false
      const child = spawn(cmd.file, cmd.args, {
        stdio: ['pipe', 'ignore', 'ignore'],
        env: UTF8_ENV(),
      })
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          child.kill('SIGKILL')
        } catch {}
        reject(new Error(`${basename(cmd.file)} timed out`))
      }, 4000)
      const done = (err?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(err)
        else resolve()
      }
      child.on('error', done)
      child.on('close', (code) =>
        code === 0 ? done() : done(new Error(`${basename(cmd.file)} exited ${code}`)),
      )
      child.stdin.end(text, 'utf8')
    })

  let chain = Promise.reject<void>(new Error('clipboard backend unavailable'))
  for (const cmd of candidates) {
    chain = chain.catch(() => attempt(cmd))
  }
  return chain
}

/** Opens a URL or file with its default app (`open` on macOS, `xdg-open` on Linux). */
export async function posixOpen(target: string): Promise<void> {
  if (process.platform === 'darwin') {
    await execFileAsync('/usr/bin/open', [target], { timeout: 5000 })
    return
  }
  const opener = findExisting(['/usr/bin/xdg-open', '/bin/xdg-open', '/usr/local/bin/xdg-open'])
  if (!opener) {
    throw new Error('xdg-open not found on this Linux host (install xdg-utils).')
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const child = spawn(opener, [target], { detached: true, stdio: 'ignore' })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.unref()
      resolve()
    }, 250)
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('exit', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0 || code === null) resolve()
      else reject(new Error(`xdg-open exited ${code}`))
    })
  })
}
