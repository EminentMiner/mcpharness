/**
 * Host OS, workspace switching, network diagnostics, process/port, binary/SQLite inspection,
 * event log, clipboard, and desktop-open tool for full-computer Windows 11 access.
 */

import { execFile } from 'node:child_process'
import {
  closeSync,
  type Dirent,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from 'node:fs'
import os from 'node:os'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { HarnessDb } from '../db/db.ts'
import { HarnessError } from '../errors.ts'
import { gitStatus, gitTopLevel } from '../fs/git.ts'
import { resolveInRoots } from '../fs/paths.ts'
import { IS_WIN } from '../platform.ts'
import { fitToBudget, TOOL_RESULT_BUDGET_BYTES } from '../retention/budget.ts'
import { discoverSkills, loadWorkspaceInstructions, searchSkills } from '../skills/skills.ts'
import type { McphConfig, ToolContext, ToolDefinition, ToolResult } from '../types.ts'
import { computeFileSha256Stream, inspectBinaryHeader, inspectTabularText } from './file_inspect.ts'
import { formatAge, getHandoff, type HandoffRow, listTasks } from './handoff.ts'
import {
  posixClipboardRead,
  posixClipboardWrite,
  posixEventLogs,
  posixNetDiag,
  posixOpen,
  posixPorts,
  posixProcesses,
  posixSystemInfo,
} from './host-posix.ts'

const execFileAsync = promisify(execFile)

const HOST_ACTIONS = [
  'switch_workspace',
  'system_info',
  'net_diag',
  'processes',
  'ports',
  'file_info',
  'event_logs',
  'clipboard_read',
  'clipboard_write',
  'open_path',
] as const

type HostAction = (typeof HOST_ACTIONS)[number]

const MAX_UNTRACKED_LINES = 20
const MAX_RELEVANT_SKILLS = 8

/**
 * Search words for a workspace's stack, from its top-level entry names. Used as the skill query
 * for switch_workspace relevance. Returns '' when no stack marker is present.
 */
export function workspaceStackQuery(entryNames: readonly string[]): string {
  const has = (re: RegExp) => entryNames.some((n) => re.test(n))
  const words: string[] = []
  if (has(/^package\.json$/i)) words.push('node', 'javascript', 'web')
  if (has(/\.py$/i) || has(/^pyproject\.toml$/i)) words.push('python')
  if (has(/^Cargo\.toml$/i)) words.push('rust')
  if (has(/^go\.mod$/i)) words.push('go')
  if (has(/\.(tsx|jsx)$/i)) words.push('react', 'frontend')
  if (has(/^index\.html$/i) || has(/\.css$/i)) words.push('web', 'frontend', 'ui')
  return [...new Set(words)].join(' ')
}

const EXCERPT_EXTS = new Set(['.md', '.txt', ''])
const EXCERPT_BYTES = 4096

/** First 4 KiB of a doc-like file (.md, .txt, or no extension); '' for anything else or on error. */
export function readTextExcerpt(path: string): string {
  if (!EXCERPT_EXTS.has(extname(path).toLowerCase())) return ''
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const buf = Buffer.alloc(EXCERPT_BYTES)
    const n = readSync(fd, buf, 0, EXCERPT_BYTES, 0)
    return buf.toString('utf8', 0, n)
  } catch {
    return ''
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

const SECRET_NAME = 'pass(?:word)?|pwd|token|secret|api[-_]?key|auth|credential'
const SECRET_INLINE = new RegExp(
  `([-/]{1,2}[\\w-]*(?:${SECRET_NAME})s?[\\w-]*)([=:])("[^"]*"|'[^']*'|\\S+)`,
  'gi',
)
const SECRET_SPACED = new RegExp(
  `(^|\\s)(--?[\\w-]*(?:${SECRET_NAME})s?[\\w-]*)(\\s+)(?!-)("[^"]*"|'[^']*'|\\S+)`,
  'gi',
)
const SECRET_ENV = new RegExp(`(^|\\s)(\\w*(?:${SECRET_NAME})s?\\w*)=(\\S+)`, 'gi')
const URL_USERINFO = /([a-z][\w+.-]*:\/\/)[^\s/@]*:[^\s/@]*@/gi

/** Masks secret-looking values in a process command line. Exported for tests. */
export function redactProcessCommand(cmd: string): string {
  return cmd
    .replace(URL_USERINFO, '$1***@')
    .replace(SECRET_INLINE, '$1$2***')
    .replace(SECRET_SPACED, '$1$2$3***')
    .replace(SECRET_ENV, '$1$2=***')
}

/**
 * Git status limited to the workspace (`-- .`). When the workspace is a subfolder of a
 * larger repo, the repo root is named so ancestor-repo noise is not mistaken for workspace state.
 * Throws when cwd is not inside a git repository.
 */
export async function workspaceGitSummary(cwd: string, signal?: AbortSignal): Promise<string> {
  const rawStatus = (await gitStatus(cwd, ['.'], signal)).trimEnd()
  let untrackedSeen = 0
  let untrackedDropped = 0
  const keptLines: string[] = []
  for (const line of rawStatus ? rawStatus.split('\n') : []) {
    if (line.startsWith('??') && ++untrackedSeen > MAX_UNTRACKED_LINES) {
      untrackedDropped++
      continue
    }
    keptLines.push(line)
  }
  if (untrackedDropped > 0) keptLines.push(`(+${untrackedDropped} more)`)
  const status = keptLines.join('\n')
  let top = ''
  try {
    top = await gitTopLevel(cwd, signal)
  } catch {
    top = ''
  }
  if (!top || resolve(top).toLowerCase() === resolve(cwd).toLowerCase()) return status
  const header = `repo root: ${resolve(top)} (workspace is a subfolder)`
  return status ? `${header}\n${status}` : header
}

const BLOCKED_OPEN_EXTS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.ps1',
  '.vbs',
  '.js',
  '.msi',
  '.scr',
  '.com',
  '.wsf',
  '.wsh',
  '.vbe',
  '.jse',
  '.hta',
  '.cpl',
  '.msc',
  '.pif',
  '.reg',
  '.scf',
  '.jar',
  '.psm1',
  '.psd1',
  '.app',
  '.command',
  '.tool',
  '.sh',
  '.zsh',
  '.bash',
  '.csh',
  '.py',
  '.rb',
  '.pl',
  '.pkg',
  '.mpkg',
  '.dmg',
  '.workflow',
  '.action',
  '.terminal',
  '.scpt',
  '.scptd',
  '.applescript',
  '.inetloc',
  '.webloc',
  '.fileloc',
  '.mobileconfig',
  '.prefpane',
])

function expandUserTarget(raw: string): string {
  const profile = process.env.USERPROFILE ?? os.homedir()
  let out = raw.trim()
  if (out === '~') return profile
  if (out.startsWith('~/') || out.startsWith('~\\')) {
    out = join(profile, out.slice(2))
  }
  if (!IS_WIN) {
    out = out.replace(
      /\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g,
      (m, a?: string, b?: string) => process.env[(a ?? b) as string] ?? m,
    )
  }
  return out.replace(/%([^%]+)%/g, (_, key: string) => process.env[key] ?? `%${key}%`)
}

function normalizeFuzzy(value: string): string {
  return value.toLowerCase().replace(/[\s/_-]+/g, '')
}

export function findFuzzyWorkspaceDir(rawTarget: string, cwd: string): string | undefined {
  const expanded = expandUserTarget(rawTarget)
  const resolvedCwd = resolve(cwd)
  const parentCwd = dirname(resolvedCwd)
  const directCandidates = [resolve(cwd, expanded)]
  const profile = process.env.USERPROFILE ?? os.homedir()
  if (profile) {
    directCandidates.push(resolve(profile, expanded))
  }
  for (const cand of directCandidates) {
    try {
      if (existsSync(cand) && statSync(cand).isDirectory()) {
        return cand
      }
    } catch {}
  }

  const normalizedQuery = normalizeFuzzy(rawTarget.replace(/^[a-zA-Z]:[\\/]/, ''))
  if (!normalizedQuery) return undefined

  const searchBases = [
    resolvedCwd,
    ...(parentCwd !== dirname(parentCwd) ? [parentCwd] : []),
    profile,
    join(profile, 'Downloads'),
    join(profile, 'Desktop'),
    join(profile, 'Documents'),
    join(profile, 'Projects'),
    join(profile, 'Developer'),
    join(profile, 'source', 'repos'),
    join(profile, 'OneDrive', 'Desktop'),
    join(profile, 'OneDrive', 'Documents'),
  ]

  const matches: Array<{ readonly path: string; readonly score: number }> = []
  const seen = new Set<string>()

  const scanDir = (baseDir: string, depth: number): void => {
    if (depth > 2 || !existsSync(baseDir)) return
    let entries: Dirent[]
    try {
      entries = readdirSync(baseDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const full = join(baseDir, entry.name)
      const key = full.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)

      const normRel = normalizeFuzzy(
        profile && full.toLowerCase().startsWith(profile.toLowerCase())
          ? full.slice(profile.length)
          : full,
      )
      const normName = normalizeFuzzy(entry.name)
      const isLocal =
        full.toLowerCase().startsWith(`${resolvedCwd.toLowerCase()}${sep}`) ||
        (parentCwd !== dirname(parentCwd) &&
          full.toLowerCase().startsWith(`${parentCwd.toLowerCase()}${sep}`))
      const localBoost = isLocal ? 20 : 0
      if (normRel === normalizedQuery || normName === normalizedQuery) {
        matches.push({ path: full, score: 100 + localBoost })
      } else if (normRel.endsWith(normalizedQuery)) {
        matches.push({ path: full, score: 80 + localBoost })
      } else if (normName.includes(normalizedQuery)) {
        matches.push({ path: full, score: 50 + localBoost })
      }

      if (depth < 2) {
        scanDir(full, depth + 1)
      }
    }
  }

  for (const base of searchBases) {
    if (base) scanDir(base, 1)
  }

  matches.sort((a, b) => b.score - a.score || a.path.length - b.path.length)
  return matches[0]?.path
}

/**
 * Caller-controlled values must never be spliced into `script`. Pass them in `env` and
 * read them as `$env:NAME` inside the script (PowerShell treats U+2018/2019 as quotes too).
 */
async function runPowerShellJson(
  script: string,
  timeoutMs = 8000,
  env?: Readonly<Record<string, string>>,
): Promise<unknown> {
  const wrapped =
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n$ProgressPreference = 'SilentlyContinue'\n$InformationPreference = 'SilentlyContinue'\n" +
    script
  const encoded = Buffer.from(wrapped, 'utf16le').toString('base64')
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      ...(env ? { env: { ...process.env, ...env } } : {}),
    },
  )
  const trimmed = stdout.trim()
  if (!trimmed) return {}
  return JSON.parse(trimmed)
}

/** Pure: launches a URL or path with Start-Process. The target travels in env, never in the script. */
export function buildStartProcessInvocation(target: string): {
  args: string[]
  env: Record<string, string>
} {
  return {
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Start-Process -FilePath $env:MCPH_ARG_TARGET',
    ],
    env: { MCPH_ARG_TARGET: target },
  }
}

export interface PortRow {
  proto: 'TCP' | 'UDP'
  localAddress: string
  port: number
  pid: number
  process: string
  path: string | null
  command: string | null
}

export interface PortConflict {
  proto: 'TCP' | 'UDP'
  port: number
  count: number
  pids: number[]
  processes: string[]
  addresses: string[]
  multiProcess: boolean
}

export interface PortFilterOptions {
  /** Only these ports; explicitly requested ports bypass the system/ephemeral hiding. */
  ports?: readonly number[]
  proto?: 'tcp' | 'udp' | 'all'
  includeSystem?: boolean
}

export interface PortFilterResult {
  listeners: PortRow[]
  free?: number[]
  totalTcp: number
  totalUdp: number
  hidden: { system: number; ephemeral: number; udp: number }
  truncated: boolean
  conflicts: PortConflict[]
}

const PORT_LISTENER_LIMIT = 200
const EPHEMERAL_PORT_START = 49152
const SYSTEM_PROCESS_NAMES = new Set([
  'system',
  'svchost',
  'lsass',
  'services',
  'wininit',
  'spoolsv',
  'mdnsresponder',
  'rapportd',
  'controlcenter',
  'airplayxpchelper',
  'sharingd',
  'identityservicesd',
  'launchd',
])

function isSystemPortRow(row: PortRow): boolean {
  if (row.pid === 0 || row.pid === 4) return true
  return SYSTEM_PROCESS_NAMES.has(row.process.toLowerCase().replace(/\.exe$/, ''))
}

/**
 * Pure filter for action=ports. Hides system and ephemeral listeners by default and counts them,
 * and reports a conflict only when one port is bound by two or more different pids.
 */
export function filterPortListeners(
  rows: readonly PortRow[],
  opts: PortFilterOptions = {},
): PortFilterResult {
  const proto = opts.proto ?? 'tcp'
  const requested = opts.ports && opts.ports.length > 0 ? new Set(opts.ports) : null
  const scoped = rows.filter((r) => !requested || requested.has(r.port))
  const tcpRows = scoped.filter((r) => r.proto === 'TCP')
  const udpRows = scoped.filter((r) => r.proto === 'UDP')
  const candidates = [...(proto === 'udp' ? [] : tcpRows), ...(proto === 'tcp' ? [] : udpRows)]

  const hidden = { system: 0, ephemeral: 0, udp: proto === 'tcp' ? udpRows.length : 0 }
  const shown: PortRow[] = []
  for (const row of candidates) {
    if (requested?.has(row.port) || opts.includeSystem) {
      shown.push(row)
    } else if (isSystemPortRow(row)) {
      hidden.system++
    } else if (row.port >= EPHEMERAL_PORT_START) {
      hidden.ephemeral++
    } else {
      shown.push(row)
    }
  }
  shown.sort((a, b) => a.port - b.port || a.proto.localeCompare(b.proto))

  const groups = new Map<string, PortRow[]>()
  for (const row of shown) {
    const key = `${row.proto}:${row.port}`
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
  }
  const conflicts: PortConflict[] = []
  for (const group of groups.values()) {
    const pids = [...new Set(group.map((r) => r.pid))]
    if (pids.length < 2) continue
    const processes = [...new Set(group.map((r) => r.process))]
    conflicts.push({
      proto: group[0]?.proto ?? 'TCP',
      port: group[0]?.port ?? 0,
      count: group.length,
      pids,
      processes,
      addresses: [...new Set(group.map((r) => r.localAddress))],
      multiProcess: processes.length > 1,
    })
  }
  conflicts.sort((a, b) => a.port - b.port)

  const result: PortFilterResult = {
    listeners: shown.slice(0, PORT_LISTENER_LIMIT),
    totalTcp: tcpRows.length,
    totalUdp: udpRows.length,
    hidden,
    truncated: shown.length > PORT_LISTENER_LIMIT,
    conflicts: conflicts.slice(0, 30),
  }
  if (requested) {
    const listening = new Set(candidates.map((r) => r.port))
    result.free = [...requested].filter((p) => !listening.has(p)).sort((a, b) => a - b)
  }
  return result
}

/**
 * Create the `host` MCP tool for full-computer Windows 11 operations.
 */
/**
 * Cap a list-shaped host payload to the per-call text budget; shrunk lists are named with a count.
 */
function boundedHostPayload(
  payload: Record<string, unknown>,
  listKeys: readonly string[],
): { readonly payload: Record<string, unknown> } {
  return { payload: fitToBudget(payload, listKeys, TOOL_RESULT_BUDGET_BYTES).payload }
}

/** Pulls the first dotted version number out of a tool's --version output, e.g. 'v26.7.0' -> '26.7.0'. */
export function parseToolVersion(output: string): string | null {
  return output.match(/(?<![\d.])(\d+(?:\.\d+)+)/)?.[1] ?? null
}

const STORE_STUB_MESSAGE =
  /was not found; run without arguments to install from the Microsoft Store/i
const WINDOWS_APPS_PATH = /[\\/]Microsoft[\\/]WindowsApps[\\/]/i
const MAC_STUB_MESSAGE =
  /Unable to locate a Java Runtime|No developer tools were found|xcode-select: error: tool|requires xcode, but active developer directory/i
const MAC_SYSTEM_BIN_PATH = /^\/usr\/bin\//

export interface ToolchainProbeOutcome {
  /** Exit code, or null when the process did not exit normally (missing, timed out, killed). */
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly output: string
}

/**
 * Classifies a probe run of a toolchain executable. A WindowsApps path (App Execution Alias)
 * or macOS `/usr/bin` Apple shim that prints an install prompt, or whose probe fails, is a stub.
 */
export function classifyToolchainProbe(
  path: string,
  probe: ToolchainProbeOutcome,
): { readonly version: string | null; readonly stub: boolean } {
  const output = probe.output.replaceAll('\0', '')
  const storeMessage = STORE_STUB_MESSAGE.test(output)
  const macStubMessage = MAC_STUB_MESSAGE.test(output)
  const version =
    probe.exitCode === 0 && !probe.timedOut && !storeMessage && !macStubMessage
      ? parseToolVersion(output)
      : null
  const stub =
    (WINDOWS_APPS_PATH.test(path) && (storeMessage || version === null)) ||
    (MAC_SYSTEM_BIN_PATH.test(path) && macStubMessage)
  return { version, stub }
}

/** Version probe arguments per toolchain; anything not listed uses --version. */
const TOOL_VERSION_ARGS: Readonly<Record<string, readonly string[]>> = {
  ffmpeg: ['-version'],
  ffprobe: ['-version'],
  magick: ['-version'],
  java: ['-version'],
  xcodebuild: ['-version'],
  adb: ['version'],
  'nvidia-smi': ['--query-gpu=driver_version', '--format=csv,noheader'],
}
const TOOL_PROBE_TIMEOUT_MS = 2500
const TOOLCHAIN_CACHE_TTL_MS = 60_000

export interface ToolchainEntry {
  readonly name: string
  readonly path: string
  readonly version: string | null
  readonly stub: boolean
}

const toolchainProbeCache = new Map<string, { at: number; result: Promise<ToolchainEntry> }>()

async function probeToolchain(name: string, path: string): Promise<ToolchainEntry> {
  let probe: ToolchainProbeOutcome
  try {
    const { stdout, stderr } = await execFileAsync(
      path,
      [...(TOOL_VERSION_ARGS[name] ?? ['--version'])],
      { windowsHide: true, timeout: TOOL_PROBE_TIMEOUT_MS, maxBuffer: 256 * 1024 },
    )
    probe = { exitCode: 0, timedOut: false, output: `${stdout}\n${stderr}` }
  } catch (err) {
    const e = err as {
      code?: unknown
      killed?: boolean
      signal?: string
      stdout?: string
      stderr?: string
    }
    probe = {
      exitCode: typeof e.code === 'number' ? e.code : null,
      timedOut: e.killed === true || e.signal === 'SIGTERM',
      output: `${e.stdout ?? ''}\n${e.stderr ?? ''}`,
    }
  }
  return { name, path, ...classifyToolchainProbe(path, probe) }
}

/** Probes one toolchain, reusing a result for the same name+path for 60 seconds. */
function probeToolchainCached(name: string, path: string): Promise<ToolchainEntry> {
  const key = `${name}|${path}`
  const now = Date.now()
  const hit = toolchainProbeCache.get(key)
  if (hit && now - hit.at < TOOLCHAIN_CACHE_TTL_MS) return hit.result
  const result = probeToolchain(name, path)
  toolchainProbeCache.set(key, { at: now, result })
  return result
}

export function createHostTool(config: McphConfig, db?: HarnessDb): ToolDefinition {
  return {
    name: 'host',
    title: 'Host & Workspace Control',
    description:
      'Full-computer host tool (Windows or macOS): switch workspace (switch_workspace), inspect OS/hardware/toolchains (system_info), network diagnostics (net_diag), list processes/ports, inspect binary/media/SQLite/tabular metadata (file_info), read event logs, access clipboard, or open files/URLs.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...HOST_ACTIONS],
          description: 'Host operation to perform',
        },
        target: {
          type: 'string',
          description: 'Project name/path for switch_workspace, or file/URL for open_path',
        },
        path: {
          type: 'string',
          description: 'Target file path for file_info',
        },
        filter: {
          type: 'string',
          description: 'Optional case-insensitive process name filter for action=processes',
        },
        port: {
          type: 'integer',
          minimum: 1,
          maximum: 65535,
          description: 'Optional TCP/UDP port number filter for action=ports',
        },
        ports: {
          type: 'array',
          items: { type: 'integer', minimum: 1, maximum: 65535 },
          maxItems: 50,
          description:
            'action=ports: return only listeners on these ports; requested ports with no listener are listed in free',
        },
        proto: {
          type: 'string',
          enum: ['tcp', 'udp', 'all'],
          description: 'action=ports protocol (default tcp)',
        },
        include_system: {
          type: 'boolean',
          description:
            'action=ports: include system-owned listeners (pid 0/4, svchost, lsass, etc.) and ephemeral ports >= 49152 (default false)',
        },
        log_name: {
          type: 'string',
          enum: ['System', 'Application'],
          description: 'Windows Event Log name for action=event_logs (default System)',
        },
        level: {
          type: 'string',
          enum: ['Error', 'Warning', 'Information'],
          description: 'Optional event level filter for action=event_logs',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum items to return (processes/event_logs)',
        },
        sort_by: {
          type: 'string',
          enum: ['mem', 'cpu'],
          description: 'Sort order for action=processes (default mem)',
        },
        hours: {
          type: 'integer',
          minimum: 1,
          maximum: 720,
          description: 'Optional lookback window in hours for action=event_logs',
        },
        text: {
          type: 'string',
          description: 'UTF-8 text for action=clipboard_write',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Host & Workspace Control',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
      const action = args.action as HostAction
      if (typeof action !== 'string' || !HOST_ACTIONS.includes(action)) {
        throw new HarnessError(`Invalid host action: ${String(args.action)}`, 'INVALID_ARGS')
      }

      if (action === 'switch_workspace') {
        const rawTarget = typeof args.target === 'string' ? args.target : ''
        if (!rawTarget.trim()) {
          throw new HarnessError('switch_workspace requires non-empty target', 'INVALID_ARGS')
        }
        const candidate = findFuzzyWorkspaceDir(rawTarget, ctx.cwd)
        if (!candidate) {
          throw new HarnessError(
            `Workspace directory not found for '${rawTarget}'`,
            'FS_NOT_FOUND',
            {
              hint: 'Provide a full path or project folder name under Downloads/Desktop/Documents.',
            },
          )
        }
        const resolved = resolveInRoots(candidate, ctx.cwd, config.roots, true)
        if (!statSync(resolved).isDirectory()) {
          throw new HarnessError(`Target is not a directory: ${resolved}`, 'FS_BAD_PATH')
        }
        ctx.setCwd?.(resolved)

        const dirEntries = readdirSync(resolved, { withFileTypes: true })
        const topEntries = dirEntries
          .slice(0, 40)
          .map((e) => `${e.isDirectory() ? '[dir]' : '[file]'} ${e.name}`)

        let gitSummary = ''
        try {
          gitSummary = await workspaceGitSummary(resolved, ctx.signal)
        } catch {
          gitSummary = '(not a git repository)'
        }
        const instructions = loadWorkspaceInstructions(resolved, 2500)
        const allSkills = discoverSkills(config.skillDirs, resolved)
        const query = [workspaceStackQuery(dirEntries.map((e) => e.name)), basename(resolved)]
          .join(' ')
          .trim()
        const relevant = query
          ? searchSkills(allSkills, query, MAX_RELEVANT_SKILLS).map((s) => s.name)
          : []
        const skills =
          allSkills.length > 0
            ? {
                count: allSkills.length,
                relevant,
                note: 'Use workflow(action="load_skill") or the skills catalog for others.',
              }
            : undefined

        let handoff: HandoffRow | undefined
        try {
          handoff = db ? getHandoff(db, ctx.workspace ?? resolved) : undefined
        } catch {}
        let tasks: string[] = []
        try {
          tasks = db ? listTasks(db, ctx.workspace ?? resolved).map((t) => t.task) : []
        } catch {}
        const resume = handoff && {
          focus: handoff.focus,
          age: formatAge(handoff.updated_at),
          by: handoff.family_id === ctx.familyId ? 'this account' : 'another account',
          ...(tasks.length > 0 ? { tasks } : {}),
          hint: 'workflow(action="resume") for the full brief',
        }
        const resolvedKey = resolved.toLowerCase()
        const others = (ctx.activeWorkspaces?.() ?? [])
          .filter((w) => w.path.toLowerCase() !== (ctx.workspace ?? resolved).toLowerCase())
          .filter((w) => w.path.toLowerCase() !== resolvedKey)
          .map((w) => ({ path: w.path, focus: w.focus, idle: formatAge(w.lastUsedAt) }))

        const payload = {
          cwd: resolved,
          topEntries,
          gitSummary,
          ...(resume ? { resume } : {}),
          ...(others.length > 0
            ? {
                otherActiveWorkspaces: others,
                note: 'Several projects are active on this account: pass absolute paths (exec cwd, workflow path) while they are.',
              }
            : {}),
          ...(instructions ? { instructions } : {}),
          ...(skills ? { skills } : {}),
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        }
      }

      if (action === 'system_info') {
        const psData = !IS_WIN
          ? await posixSystemInfo()
          : ((await runPowerShellJson(
              `
$drives = @(Get-PSDrive -PSProvider FileSystem | Where-Object { $null -ne $_.Free -or $null -ne $_.Used } | ForEach-Object {
  $tot = if ($null -ne $_.Free -and $null -ne $_.Used) { $_.Free + $_.Used } else { $null }
  $freePct = if ($null -ne $_.Free -and $null -ne $_.Used -and $tot -gt 0) { [math]::Round(($_.Free / $tot) * 100, 1) } else { $null }
  [pscustomobject]@{
    name = $_.Name
    root = $_.Root
    freeGB = if ($null -ne $_.Free) { [math]::Round($_.Free / 1GB, 2) } else { $null }
    usedGB = if ($null -ne $_.Used) { [math]::Round($_.Used / 1GB, 2) } else { $null }
    totalGB = if ($null -ne $_.Free -and $null -ne $_.Used) { [math]::Round($tot / 1GB, 2) } else { $null }
    freePct = $freePct
  }
})
$vramMap = @{}
try {
  $gpuKeys = Get-ChildItem 'HKLM:\\SYSTEM\\ControlSet001\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^\\d{4}$' }
  foreach ($gk in $gpuKeys) {
    $desc = $gk.GetValue('DriverDesc')
    $qwMem = $gk.GetValue('HardwareInformation.qwMemorySize')
    if ($desc -and $qwMem) {
      $vramMap[$desc] = [math]::Round([int64]$qwMem / 1MB, 0)
    }
  }
} catch {}
$gpus = @(Get-CimInstance Win32_VideoController | ForEach-Object {
  $vram = if ($vramMap.ContainsKey($_.Name)) { $vramMap[$_.Name] } elseif ($_.AdapterRAM) { [math]::Round($_.AdapterRAM / 1MB, 0) } else { $null }
  [pscustomobject]@{ name = $_.Name; driverVersion = $_.DriverVersion; vramMB = $vram }
})
$tools = @{}
foreach ($t in @('node','python','git','pwsh','winget','wsl','docker','ffmpeg','ffprobe','yt-dlp','magick','mediainfo','adb','fastboot','java','gradle','scrcpy','nvidia-smi')) {
  $cmd = Get-Command $t -ErrorAction SilentlyContinue
  if ($cmd) { $tools[$t] = $cmd.Source }
}
$androidSdkPath = $null
foreach ($cand in @($env:ANDROID_HOME, $env:ANDROID_SDK_ROOT, (Join-Path $env:LOCALAPPDATA 'Android\\Sdk'))) {
  if ($cand -and (Test-Path (Join-Path $cand 'platform-tools'))) {
    $androidSdkPath = $cand
    break
  }
}
$androidSdk = $null
if ($androidSdkPath) {
  $btDirs = @()
  $btRoot = Join-Path $androidSdkPath 'build-tools'
  if (Test-Path $btRoot) {
    $btDirs = @(Get-ChildItem $btRoot -Directory | Select-Object -ExpandProperty Name)
  }
  $ptPath = Join-Path $androidSdkPath 'platform-tools'
  $androidSdk = [pscustomobject]@{
    path = $androidSdkPath
    platformTools = $ptPath
    buildTools = $btDirs
  }
  $adbExe = Join-Path $ptPath 'adb.exe'
  if (-not $tools['adb'] -and (Test-Path $adbExe)) {
    $tools['adb'] = $adbExe
  }
  $fbExe = Join-Path $ptPath 'fastboot.exe'
  if (-not $tools['fastboot'] -and (Test-Path $fbExe)) {
    $tools['fastboot'] = $fbExe
  }
}
$nvidiaGpus = @()
try {
  $nvmi = $tools['nvidia-smi']
  if ($nvmi) {
    $nvOutput = @(& $nvmi --query-gpu=name,driver_version,memory.total,memory.used,memory.free,temperature.gpu,utilization.gpu --format=csv,noheader,nounits 2>$null)
    foreach ($line in $nvOutput) {
      if (-not $line) { continue }
      $parts = @($line -split ',' | ForEach-Object { $_.Trim() })
      if ($parts.Count -ge 7) {
        $tot = if ($parts[2] -match '^-?\\d+$') { [int64]$parts[2] } else { $null }
        $used = if ($parts[3] -match '^-?\\d+$') { [int64]$parts[3] } else { $null }
        $free = if ($parts[4] -match '^-?\\d+$') { [int64]$parts[4] } else { $null }
        $temp = if ($parts[5] -match '^-?\\d+$') { [int]$parts[5] } else { $null }
        $util = if ($parts[6] -match '^-?\\d+$') { [int]$parts[6] } else { $null }
        $nvidiaGpus += [pscustomobject]@{
          name = $parts[0]
          driverVersion = $parts[1]
          vramTotalMB = $tot
          vramUsedMB = $used
          vramFreeMB = $free
          temperatureC = $temp
          utilizationPct = $util
        }
      }
    }
  }
} catch {}
if ($nvidiaGpus.Count -gt 0) {
  foreach ($g in $gpus) {
    $match = $nvidiaGpus | Where-Object { $_.name.ToLower() -eq $g.name.ToLower() } | Select-Object -First 1
    if (-not $match -and $nvidiaGpus.Count -eq 1 -and $gpus.Count -eq 1) {
      $match = $nvidiaGpus[0]
    }
    if ($match) {
      $g | Add-Member -NotePropertyName 'nvidiaDriverVersion' -NotePropertyValue $match.driverVersion -Force
      $g | Add-Member -NotePropertyName 'vramTotalMB' -NotePropertyValue $match.vramTotalMB -Force
      $g | Add-Member -NotePropertyName 'vramUsedMB' -NotePropertyValue $match.vramUsedMB -Force
      $g | Add-Member -NotePropertyName 'vramFreeMB' -NotePropertyValue $match.vramFreeMB -Force
      $g | Add-Member -NotePropertyName 'temperatureC' -NotePropertyValue $match.temperatureC -Force
      $g | Add-Member -NotePropertyName 'utilizationPct' -NotePropertyValue $match.utilizationPct -Force
    }
  }
}
$osInst = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue | Select-Object -First 1
$osReg = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion' -ErrorAction SilentlyContinue
$batteryRaw = Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1
$battery = if ($batteryRaw) {
  [pscustomobject]@{
    chargePct = $batteryRaw.EstimatedChargeRemaining
    onAcPower = ($batteryRaw.BatteryStatus -eq 2 -or $batteryRaw.BatteryStatus -ge 6)
    estimatedRunMinutes = if ($batteryRaw.EstimatedRunTime -and $batteryRaw.EstimatedRunTime -lt 71582788) { [int]$batteryRaw.EstimatedRunTime } else { $null }
  }
} else { $null }
$power = (powercfg /getactivescheme 2>$null) -join ' '
$comPorts = @([System.IO.Ports.SerialPort]::GetPortNames())
$serialDevices = @()
$usbDevices = @()
try {
  $pnpPorts = @(Get-CimInstance Win32_PnPEntity -Filter "Status='OK' AND (PNPClass='Ports' OR PNPDeviceID LIKE 'USB\\\\VID_%')" -ErrorAction SilentlyContinue)
  foreach ($dev in $pnpPorts) {
    $devId = $dev.DeviceID
    $name = $dev.Name
    $mfg = $dev.Manufacturer
    $pnpId = $dev.PNPDeviceID
    $vid = $null
    $pid = $null
    if ($pnpId -match 'VID_([0-9A-Fa-f]{4})') { $vid = $matches[1].ToUpper() }
    if ($pnpId -match 'PID_([0-9A-Fa-f]{4})') { $pid = $matches[1].ToUpper() }

    if ($dev.PNPClass -eq 'Ports' -or $name -match '\\((COM\\d+)\\)' -or $name -match '\\b(COM\\d+)\\b') {
      $comName = $null
      if ($name -match '(COM\\d+)') { $comName = $matches[1] }
      elseif ($devId -match '(COM\\d+)') { $comName = $matches[1] }
      if ($comName -and -not $comPorts.Contains($comName)) {
        $comPorts += $comName
      }
      $serialDevices += [pscustomobject]@{
        port = $comName
        name = $name
        manufacturer = $mfg
        pnpDeviceId = $pnpId
        vid = $vid
        pid = $pid
      }
    } elseif ($pnpId -match '^USB\\\\') {
      if ($name -notmatch 'Root Hub' -and $name -notmatch 'Generic USB Hub' -and $usbDevices.Count -lt 25) {
        $usbDevices += [pscustomobject]@{
          name = $name
          manufacturer = $mfg
          pnpDeviceId = $pnpId
          vid = $vid
          pid = $pid
        }
      }
    }
  }
} catch {}

$sysOut = [ordered]@{
  osName = if ($osInst) { $osInst.Caption } else { $null }
  osDisplayVersion = if ($osReg) { $osReg.DisplayVersion } else { $null }
  osBuild = if ($osReg) { "$($osReg.CurrentBuild).$($osReg.UBR)" } else { $null }
  drives = $drives
  gpus = $gpus
  battery = $battery
  powerScheme = $power
  comPorts = @($comPorts | Select-Object -Unique)
  serialDevices = $serialDevices
  usbDevices = $usbDevices
  toolchains = $tools
}
if ($androidSdk) { $sysOut['androidSdk'] = $androidSdk }
[pscustomobject]$sysOut | ConvertTo-Json -Depth 6
          `,
              10000,
            )) as Record<string, unknown>)

        const cpus = os.cpus()
        const totalMem = os.totalmem()
        const freeMem = os.freemem()
        const ramUsedPct = Math.round(((totalMem - freeMem) / totalMem) * 1000) / 10
        const rawToolchains = (psData.toolchains ?? {}) as Record<string, string>
        const toolchainDetails = await Promise.all(
          Object.entries(rawToolchains).map(([name, path]) => probeToolchainCached(name, path)),
        )
        const availableToolchains = Object.fromEntries(
          toolchainDetails.filter((t) => !t.stub).map((t) => [t.name, t.path]),
        )
        const payload = {
          hostname: os.hostname(),
          osRelease: os.release(),
          arch: os.arch(),
          cpuModel: (cpus[0]?.model ?? 'unknown').trim(),
          cpuCores: cpus.length,
          ramTotalMB: Math.round(totalMem / (1024 * 1024)),
          ramFreeMB: Math.round(freeMem / (1024 * 1024)),
          ramUsedPct,
          uptimeHours: Number((os.uptime() / 3600).toFixed(2)),
          ...psData,
          toolchains: availableToolchains,
          toolchainDetails,
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        }
      }

      if (action === 'net_diag') {
        const psData = !IS_WIN
          ? await posixNetDiag()
          : ((await runPowerShellJson(
              `
$adapters = @(Get-NetAdapter | Where-Object { $_.Status -eq 'Up' } | Select-Object Name, InterfaceDescription, LinkSpeed, MacAddress, MtuSize)
$ipCfg = @(Get-NetIPConfiguration | Where-Object { $null -ne $_.IPv4Address } | ForEach-Object {
  [pscustomobject]@{
    interfaceAlias = $_.InterfaceAlias
    ipv4 = @($_.IPv4Address.IPAddress)
    gateway = @($_.IPv4DefaultGateway.NextHop | Where-Object { $_ })
    dnsServers = @(@($_.DNSServer | Where-Object { $_.AddressFamily -eq 2 } | ForEach-Object { $_.ServerAddresses }) | Where-Object { $_ })
  }
})
$wlanRaw = (netsh wlan show interfaces 2>$null)
$wlan = @{}
foreach ($line in $wlanRaw) {
  if ($line -match '^\\s*([^:]+?)\\s*:\\s*(.+)$') {
    $k = $matches[1].Trim()
    if ($k -in @('SSID','AP BSSID','BSSID','Authentication','Cipher','Profile','Radio type','Band','Channel','Receive rate (Mbps)','Transmit rate (Mbps)','Signal','State')) {
      $wlan[$k] = $matches[2].Trim()
    }
  }
}
$tcpGlobalLines = @((netsh int tcp show global 2>$null) | Where-Object { $_ -match ':' })
$tcpGlobal = @{}
foreach ($line in $tcpGlobalLines) {
  $parts = $line -split ':', 2
  if ($parts.Count -eq 2) {
    $tk = $parts[0].Trim()
    $tv = $parts[1].Trim()
    if ($tk) { $tcpGlobal[$tk] = $tv }
  }
}
$pingTargets = @('1.1.1.1','8.8.8.8')
$gwAll = @(@($ipCfg | ForEach-Object { $_.gateway } | Where-Object { $_ }) | Select-Object -First 1)
if ($gwAll.Count -gt 0 -and $gwAll[0]) { $pingTargets = @($gwAll[0]) + $pingTargets }
$rtts = @{}
foreach ($t in $pingTargets) { $rtts[$t] = @() }
for ($round = 1; $round -le 3; $round++) {
  $tasks = @()
  foreach ($t in $pingTargets) {
    $p = [System.Net.NetworkInformation.Ping]::new()
    $tasks += [pscustomobject]@{ target = $t; ping = $p; task = $p.SendPingAsync($t, 1200) }
  }
  try { [System.Threading.Tasks.Task]::WaitAll([System.Threading.Tasks.Task[]]($tasks | ForEach-Object { $_.task })) } catch {}
  foreach ($item in $tasks) {
    try {
      if ($item.task.Status -eq 'RanToCompletion' -and $item.task.Result.Status -eq [System.Net.NetworkInformation.IPStatus]::Success) {
        $rtts[$item.target] += [double]$item.task.Result.RoundtripTime
      }
    } catch {}
    finally {
      $item.ping.Dispose()
    }
  }
  if ($round -lt 3) { Start-Sleep -Milliseconds 50 }
}
$pings = @()
foreach ($target in $pingTargets) {
  $times = @($rtts[$target])
  $received = $times.Count
  $sent = 3
  $lossPct = [math]::Round((($sent - $received) / $sent) * 100, 1)
  if ($received -gt 0) {
    $avg = [math]::Round(($times | Measure-Object -Average).Average, 2)
    $min = ($times | Measure-Object -Minimum).Minimum
    $max = ($times | Measure-Object -Maximum).Maximum
    $jitter = [math]::Round($max - $min, 2)
    $pings += [pscustomobject]@{ target = $target; received = $received; sent = $sent; lossPct = $lossPct; minMs = [double]$min; avgMs = [double]$avg; maxMs = [double]$max; jitterMs = [double]$jitter }
  } else {
    $pings += [pscustomobject]@{ target = $target; received = 0; sent = $sent; lossPct = $lossPct; minMs = $null; avgMs = $null; maxMs = $null; jitterMs = $null }
  }
}
$dnsSw = [System.Diagnostics.Stopwatch]::StartNew()
$dnsOk = $true
$dnsError = $null
try {
  $null = Resolve-DnsName -Name 'example.com' -Type A -DnsOnly -ErrorAction Stop
} catch {
  $dnsOk = $false
  $dnsError = $_.Exception.Message
}
$dnsSw.Stop()
$topNetProcs = @(Get-NetTCPConnection -State Established -ErrorAction SilentlyContinue | Group-Object OwningProcess | Sort-Object Count -Descending | Select-Object -First 8 | ForEach-Object {
  $proc = Get-Process -Id ([int]$_.Name) -ErrorAction SilentlyContinue
  [pscustomobject]@{ pid = [int]$_.Name; process = if ($proc) { $proc.ProcessName } else { 'unknown' }; establishedSockets = $_.Count }
})
$diagObj = [ordered]@{
  adapters = $adapters
  ipConfig = $ipCfg
  wlan = $wlan
  tcpGlobal = $tcpGlobal
  pings = $pings
  dnsLookupMs = $dnsSw.ElapsedMilliseconds
  dnsOk = $dnsOk
  topSocketProcesses = $topNetProcs
}
if ($dnsError) { $diagObj['dnsError'] = $dnsError }
[pscustomobject]$diagObj | ConvertTo-Json -Depth 5
          `,
              15000,
            )) as Record<string, unknown>)

        return {
          content: [{ type: 'text', text: JSON.stringify(psData, null, 2) }],
          structuredContent: psData,
        }
      }

      if (action === 'processes') {
        const filter = typeof args.filter === 'string' ? args.filter.trim() : ''
        const limit = typeof args.limit === 'number' ? Math.min(100, Math.max(1, args.limit)) : 25
        const sortBy = args.sort_by === 'cpu' ? 'CPU' : 'WorkingSet64'
        const psData = !IS_WIN
          ? await posixProcesses(filter, limit, sortBy === 'CPU' ? 'cpu' : 'mem')
          : ((await runPowerShellJson(
              `
$filter = [string]$env:MCPH_ARG_FILTER
$procs = Get-Process | Where-Object { $filter -eq '' -or $_.ProcessName -like ('*' + $filter + '*') } |
  Sort-Object ${sortBy} -Descending | Select-Object -First ${limit} |
  ForEach-Object {
    $procPath = $null
    try { $procPath = $_.Path } catch {}
    [pscustomobject]@{
      pid = $_.Id
      name = $_.ProcessName
      memMB = [math]::Round($_.WorkingSet64 / 1MB, 1)
      cpuSec = if ($null -ne $_.CPU) { [math]::Round($_.CPU, 2) } else { $null }
      threads = $_.Threads.Count
      handles = $_.HandleCount
      path = $procPath
    }
  }
[pscustomobject]@{ processes = @($procs) } | ConvertTo-Json -Depth 3
          `,
              8000,
              { MCPH_ARG_FILTER: filter },
            )) as Record<string, unknown>)

        const bounded = boundedHostPayload(psData, ['processes'])
        return {
          content: [{ type: 'text', text: JSON.stringify(bounded.payload, null, 2) }],
          structuredContent: bounded.payload,
        }
      }

      if (action === 'ports') {
        const requestedPorts = [
          ...(Array.isArray(args.ports) ? args.ports : []),
          ...(typeof args.port === 'number' ? [args.port] : []),
        ].filter((p): p is number => Number.isInteger(p) && p >= 1 && p <= 65535)
        const ports = [...new Set(requestedPorts)]
        const proto = args.proto === 'udp' || args.proto === 'all' ? args.proto : 'tcp'
        const raw = !IS_WIN
          ? await posixPorts()
          : ((await runPowerShellJson(
              `
$pMap = @{}
$pPathMap = @{}
Get-Process | ForEach-Object {
  $pMap[$_.Id] = $_.ProcessName
  try { $pPathMap[$_.Id] = $_.Path } catch {}
}
$cmdMap = @{}
try {
  Get-CimInstance -ClassName Win32_Process -Property ProcessId,CommandLine -ErrorAction Stop | ForEach-Object {
    if ($_.CommandLine) { $cmdMap[[int]$_.ProcessId] = [string]$_.CommandLine }
  }
} catch {}
$tcpAll = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
  Sort-Object LocalPort | ForEach-Object {
    $pidNum = [int]$_.OwningProcess
    $procName = if ($pMap.ContainsKey($pidNum)) { $pMap[$pidNum] } else { 'unknown' }
    $procPath = if ($pPathMap.ContainsKey($pidNum)) { $pPathMap[$pidNum] } else { $null }
    $procCmd = if ($cmdMap.ContainsKey($pidNum)) { $cmdMap[$pidNum] } else { $null }
    [pscustomobject]@{ proto = 'TCP'; localAddress = $_.LocalAddress; port = [int]$_.LocalPort; pid = $pidNum; process = $procName; path = $procPath; command = $procCmd }
  })
$udpAll = @(Get-NetUDPEndpoint -ErrorAction SilentlyContinue |
  Sort-Object LocalPort | ForEach-Object {
    $pidNum = [int]$_.OwningProcess
    $procName = if ($pMap.ContainsKey($pidNum)) { $pMap[$pidNum] } else { 'unknown' }
    $procPath = if ($pPathMap.ContainsKey($pidNum)) { $pPathMap[$pidNum] } else { $null }
    $procCmd = if ($cmdMap.ContainsKey($pidNum)) { $cmdMap[$pidNum] } else { $null }
    [pscustomobject]@{ proto = 'UDP'; localAddress = $_.LocalAddress; port = [int]$_.LocalPort; pid = $pidNum; process = $procName; path = $procPath; command = $procCmd }
  })

[pscustomobject]@{ tcp = $tcpAll; udp = $udpAll } | ConvertTo-Json -Depth 4
          `,
              8000,
            )) as { tcp?: unknown; udp?: unknown })
        const toRows = (value: unknown): PortRow[] =>
          (Array.isArray(value) ? value : [value]).filter(
            (r): r is PortRow =>
              typeof r === 'object' && r !== null && typeof (r as PortRow).port === 'number',
          )
        const filtered = filterPortListeners([...toRows(raw.tcp), ...toRows(raw.udp)], {
          ports,
          proto,
          includeSystem: args.include_system === true,
        })
        const listeners = filtered.listeners.map((l) => {
          if (typeof l.command !== 'string') return l
          const redacted = redactProcessCommand(l.command)
          return {
            ...l,
            command: redacted.length > 200 ? `${redacted.slice(0, 200)}...` : redacted,
          }
        })
        const psData = {
          proto,
          listeners,
          ...(filtered.free ? { free: filtered.free } : {}),
          totalTcp: filtered.totalTcp,
          totalUdp: filtered.totalUdp,
          hidden: filtered.hidden,
          truncated: filtered.truncated,
          conflicts: filtered.conflicts,
        }

        const bounded = boundedHostPayload(psData, ['listeners', 'conflicts', 'free'])
        return {
          content: [{ type: 'text', text: JSON.stringify(bounded.payload, null, 2) }],
          structuredContent: bounded.payload,
        }
      }

      if (action === 'file_info') {
        const rawPath = typeof args.path === 'string' ? args.path : ''
        if (!rawPath.trim()) {
          throw new HarnessError('file_info requires path', 'INVALID_ARGS')
        }
        const resolved = resolveInRoots(rawPath, ctx.cwd, config.roots, true)
        const st = statSync(resolved)
        const sha256 = st.isFile() ? computeFileSha256Stream(resolved, st.size) : undefined
        const ext = extname(resolved).toLowerCase()
        let headerMeta = st.isFile() && st.size > 0 ? inspectBinaryHeader(resolved, st.size) : {}
        if (
          Object.keys(headerMeta).length === 0 &&
          st.isFile() &&
          st.size > 0 &&
          (ext === '.csv' || ext === '.tsv' || ext === '.jsonl' || ext === '.ndjson')
        ) {
          headerMeta = inspectTabularText(resolved, st.size, ext)
        }
        const payload = {
          path: resolved,
          isFile: st.isFile(),
          isDirectory: st.isDirectory(),
          sizeBytes: st.size,
          mtimeIso: st.mtime.toISOString(),
          ext,
          ...(sha256 ? { sha256 } : {}),
          ...headerMeta,
        }
        const bounded = boundedHostPayload(payload, ['sampleKeys', 'headers', 'columns'])
        return {
          content: [{ type: 'text', text: JSON.stringify(bounded.payload, null, 2) }],
          structuredContent: bounded.payload,
        }
      }

      if (action === 'event_logs') {
        const logName = args.log_name === 'Application' ? 'Application' : 'System'
        const levelNum =
          args.level === 'Error'
            ? 2
            : args.level === 'Warning'
              ? 3
              : args.level === 'Information'
                ? 4
                : 0
        const limit = typeof args.limit === 'number' ? Math.min(100, Math.max(1, args.limit)) : 15
        const hours = typeof args.hours === 'number' ? Math.min(720, Math.max(1, args.hours)) : 0
        const psData = !IS_WIN
          ? await posixEventLogs(
              typeof args.level === 'string' ? args.level : undefined,
              limit,
              hours,
            )
          : ((await runPowerShellJson(
              `
$filter = @{ LogName = '${logName}' }
if (${levelNum} -gt 0) { $filter.Level = ${levelNum} }
if (${hours} -gt 0) { $filter.StartTime = (Get-Date).AddHours(-${hours}) }
$events = @()
$errMsg = $null
try {
  $rawEvents = Get-WinEvent -FilterHashtable $filter -MaxEvents ${limit} -ErrorAction Stop
  foreach ($ev in $rawEvents) {
    $msg = $null
    try {
      $msg = $ev.Message
      if ($msg) {
        $cleanMsg = ($msg -replace '\\s+', ' ').Trim()
        $msg = if ($cleanMsg.Length -gt 300) { $cleanMsg.Substring(0, 297) + '...' } else { $cleanMsg }
      }
    } catch {}
    $events += [pscustomobject]@{
      time = $ev.TimeCreated.ToString('o')
      id = $ev.Id
      level = $ev.LevelDisplayName
      provider = $ev.ProviderName
      message = if ($msg) { $msg } else { '' }
    }
  }
} catch {
  if ($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*') {
    $errMsg = $_.Exception.Message
  }
}
$outObj = [ordered]@{ logName = '${logName}'; count = $events.Count; events = $events }
if ($errMsg) { $outObj['error'] = $errMsg }
[pscustomobject]$outObj | ConvertTo-Json -Depth 3
          `,
              10000,
            )) as Record<string, unknown>)

        const bounded = boundedHostPayload(psData, ['events'])
        return {
          content: [{ type: 'text', text: JSON.stringify(bounded.payload, null, 2) }],
          structuredContent: bounded.payload,
        }
      }

      if (action === 'clipboard_read') {
        const psData = !IS_WIN
          ? { text: await posixClipboardRead() }
          : ((await runPowerShellJson(
              `[pscustomobject]@{ text = (Get-Clipboard -Raw -ErrorAction SilentlyContinue) } | ConvertTo-Json`,
              4000,
            )) as { text?: string | null })
        const text = psData.text ?? ''
        return {
          content: [{ type: 'text', text }],
          structuredContent: { text, length: text.length },
        }
      }

      if (action === 'clipboard_write') {
        const text = typeof args.text === 'string' ? args.text : ''
        if (text === '') {
          if (!IS_WIN) await posixClipboardWrite(text)
          else
            await runPowerShellJson(
              `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::Clear(); '{}'`,
              4000,
            )
        } else {
          const b64 = Buffer.from(text, 'utf8').toString('base64')
          if (!IS_WIN) await posixClipboardWrite(text)
          else
            await runPowerShellJson(
              `$t = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')); Set-Clipboard -Value $t; '{}'`,
              4000,
            )
        }
        return {
          content: [
            { type: 'text', text: `Copied ${Buffer.byteLength(text, 'utf8')} bytes to clipboard.` },
          ],
          structuredContent: { ok: true, bytes: Buffer.byteLength(text, 'utf8') },
        }
      }

      const rawTarget = typeof args.target === 'string' ? args.target.trim() : ''
      if (!rawTarget) {
        throw new HarnessError('open_path requires target', 'INVALID_ARGS', {
          hint: 'Provide a target file path or URL for open_path.',
        })
      }
      if (/^https?:\/\//i.test(rawTarget)) {
        if (!IS_WIN) await posixOpen(rawTarget)
        else {
          const inv = buildStartProcessInvocation(rawTarget)
          await execFileAsync('powershell.exe', inv.args, {
            windowsHide: true,
            timeout: 5000,
            env: { ...process.env, ...inv.env },
          })
        }
        return {
          content: [{ type: 'text', text: `Opened URL: ${rawTarget}` }],
          structuredContent: { opened: rawTarget },
        }
      }
      if (!/^[a-zA-Z]:/.test(rawTarget) && /^[a-zA-Z][a-zA-Z0-9+.-]+:/i.test(rawTarget)) {
        throw new HarnessError(
          `Refusing dangerous or non-http(s) URI scheme in open_path: '${rawTarget}'`,
          'INVALID_ARGS',
          { hint: 'Only http, https, and local file paths are supported.' },
        )
      }

      let cleanedTarget = rawTarget
      if (IS_WIN) {
        const streamColon = rawTarget.indexOf(':', /^[a-zA-Z]:/.test(rawTarget) ? 2 : 0)
        const withoutStream = streamColon >= 0 ? rawTarget.slice(0, streamColon) : rawTarget
        cleanedTarget = withoutStream.trim().replace(/[.\s]+$/, '')
      }
      const resolved = resolveInRoots(cleanedTarget, ctx.cwd, config.roots, false)
      const ext = extname(resolved).toLowerCase()
      if (BLOCKED_OPEN_EXTS.has(ext)) {
        throw new HarnessError(
          `Refusing to open executable/script extension '${ext}' via open_path`,
          'INVALID_ARGS',
          { hint: 'Use exec to run scripts or executables safely.' },
        )
      }
      if (!existsSync(resolved)) {
        throw new HarnessError(`Path not found: ${resolved}`, 'FS_NOT_FOUND', {
          hint: 'Verify the target path exists before opening.',
        })
      }
      if (!IS_WIN) {
        const st = statSync(resolved)
        if (st.isFile() && (st.mode & 0o111) !== 0) {
          throw new HarnessError(
            `Refusing to open executable file via open_path: ${resolved}`,
            'INVALID_ARGS',
            { hint: 'Use exec to run executables safely.' },
          )
        }
      }
      if (!IS_WIN) await posixOpen(resolved)
      else {
        const inv = buildStartProcessInvocation(resolved)
        await execFileAsync('powershell.exe', inv.args, {
          windowsHide: true,
          timeout: 5000,
          env: { ...process.env, ...inv.env },
        })
      }
      return {
        content: [{ type: 'text', text: `Opened path: ${resolved}` }],
        structuredContent: { opened: resolved },
      }
    },
  }
}
