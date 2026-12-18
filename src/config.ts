/**
 * Configuration loader and environment variable expansion for mcph.
 */

import { execFile, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { HarnessError } from './errors.ts'
import { atomicWriteFile } from './fs/textio.ts'
import { IS_WIN } from './platform.ts'
import {
  type McphConfig,
  type OutputCompactionMode,
  POLICY_BYPASS_FEATURES,
  type PolicyBypassFeature,
  type PolicyMode,
  type StaticClientConfig,
  type ToolProfile,
} from './types.ts'

export const TOOL_PROFILE_EXCLUDED: Record<ToolProfile, ReadonlySet<string>> = {
  full: new Set(),
  coding: new Set(['browser', 'look', 'desktop']),
  web: new Set(['desktop']),
}

/** Expands %VAR% (Windows style), plus a leading ~ and $VAR / ${VAR} on macOS/Linux. */
function expandWinEnv(value: string): string {
  if (!IS_WIN) {
    value = value.replace(/^~(?=$|\/)/, homedir())
    value = value.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (_, a?: string, b?: string) => {
      const key = (a ?? b) as string
      const found = process.env[key]
      if (!found) throw new HarnessError(`Missing environment variable $${key}`, 'INTERNAL')
      return found
    })
  }
  return value.replace(/%([^%]+)%/g, (_, key: string) => {
    const found = process.env[key]
    if (!found) {
      throw new HarnessError(`Missing environment variable %${key}%`, 'INTERNAL')
    }
    return found
  })
}

function defaultDataDir(): string {
  if (!IS_WIN) return join(homedir(), '.mcph')
  const localAppData = process.env.LOCALAPPDATA
  if (!localAppData) {
    throw new HarnessError('LOCALAPPDATA environment variable is not set', 'INTERNAL')
  }
  return join(localAppData, 'mcph')
}

function detectFixedDriveRoots(): readonly string[] {
  if (!IS_WIN) return ['/']
  const roots: string[] = []
  for (let code = 67; code <= 90; code++) {
    const drive = `${String.fromCharCode(code)}:\\`
    try {
      if (existsSync(drive)) {
        roots.push(realpathSync.native(drive))
      }
    } catch {}
  }
  return roots.length > 0 ? roots : [realpathSync.native(process.cwd())]
}

function parseRoots(raw: unknown): readonly string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HarnessError('config.roots must be a non-empty array of directories', 'INVALID_ARGS')
  }
  if (raw.length === 1 && raw[0] === '*') {
    return detectFixedDriveRoots()
  }
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new HarnessError('Each root in config.roots must be a non-empty string', 'INVALID_ARGS')
    }
    const expanded = resolve(expandWinEnv(item))
    if (!existsSync(expanded)) {
      throw new HarnessError(`Configured root does not exist: ${expanded}`, 'FS_NOT_FOUND')
    }
    out.push(realpathSync.native(expanded))
  }
  return out
}

function parsePort(raw: unknown, fallback: number, name: string): number {
  if (raw === undefined) return fallback
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1024 || raw > 65535) {
    throw new HarnessError(`Invalid port for ${name}`, 'INVALID_ARGS')
  }
  return raw
}

function parsePolicyMode(raw: unknown): PolicyMode {
  if (raw === undefined) return 'turbo'
  if (raw === 'turbo' || raw === 'strict') return raw
  throw new HarnessError(`Invalid policyMode: ${String(raw)}`, 'INVALID_ARGS')
}

function parseToolProfile(raw: unknown): ToolProfile {
  if (raw === undefined) return 'full'
  if (raw === 'full' || raw === 'coding' || raw === 'web') return raw
  throw new HarnessError(`Invalid toolProfile: ${String(raw)}`, 'INVALID_ARGS')
}

function parseOutputCompaction(raw: unknown): OutputCompactionMode {
  if (raw === undefined) return 'off'
  if (raw === 'off' || raw === 'on') return raw
  throw new HarnessError(`Invalid outputCompaction: ${String(raw)}`, 'INVALID_ARGS')
}

function parseToolNameList(raw: unknown, name: string): readonly string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string' || x.trim() === '')) {
    throw new HarnessError(`config.${name} must be an array of non-empty strings`, 'INVALID_ARGS')
  }
  return [...raw]
}

const VALID_POLICY_BYPASS: ReadonlySet<string> = new Set(POLICY_BYPASS_FEATURES)

function parsePolicyBypass(raw: unknown): readonly PolicyBypassFeature[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new HarnessError(
      `config.policyBypass must be an array of feature names. Valid values: ${POLICY_BYPASS_FEATURES.join(', ')}`,
      'INVALID_ARGS',
    )
  }
  const seen = new Set<PolicyBypassFeature>()
  for (const item of raw) {
    if (typeof item !== 'string' || !VALID_POLICY_BYPASS.has(item)) {
      throw new HarnessError(
        `Unknown config.policyBypass feature '${String(item)}'. Valid values: ${POLICY_BYPASS_FEATURES.join(', ')}`,
        'INVALID_ARGS',
      )
    }
    seen.add(item as PolicyBypassFeature)
  }
  return seen.size > 0 ? [...seen] : undefined
}

function parseStaticClients(raw: unknown): readonly StaticClientConfig[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    throw new HarnessError('config.staticClients must be an array', 'INVALID_ARGS')
  }
  return raw as StaticClientConfig[]
}

function findTailscaleExe(): string | undefined {
  return [
    'C:\\Program Files\\Tailscale\\tailscale.exe',
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
    '/opt/homebrew/bin/tailscale',
    '/usr/local/bin/tailscale',
    '/usr/bin/tailscale',
  ].find((p) => (IS_WIN ? p.includes('\\') : !p.includes('\\')) && existsSync(p))
}

function parseTailscaleDnsName(raw: string): string | undefined {
  try {
    const parsed = JSON.parse(raw) as { Self?: { DNSName?: string } }
    const dns = parsed.Self?.DNSName?.replace(/\.+$/, '').trim().toLowerCase()
    return dns || undefined
  } catch {
    return undefined
  }
}

export function detectTailscaleHostname(): string | undefined {
  const tsExe = findTailscaleExe()
  if (!tsExe) return undefined
  try {
    const out = execFileSync(tsExe, ['status', '--json'], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
    })
    return parseTailscaleDnsName(out)
  } catch {
    return undefined
  }
}

export function detectTailscaleHostnameAsync(): Promise<string | undefined> {
  const tsExe = findTailscaleExe()
  if (!tsExe) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    try {
      execFile(
        tsExe,
        ['status', '--json'],
        {
          encoding: 'utf8',
          timeout: 2000,
          windowsHide: true,
        },
        (err, stdout) => {
          if (err || typeof stdout !== 'string') {
            resolve(undefined)
            return
          }
          resolve(parseTailscaleDnsName(stdout))
        },
      )
    } catch {
      resolve(undefined)
    }
  })
}

/**
 * Load mcph configuration from explicit path, ./mcph.config.json, or the data dir's config.json
 * (%LOCALAPPDATA%\mcph on Windows, ~/.mcph on macOS/Linux).
 */
export function loadConfig(argv: readonly string[] = process.argv.slice(2)): McphConfig {
  const dataDirDefault = defaultDataDir()
  const localConfigPath = join(dataDirDefault, 'config.json')
  const repoConfigPath = resolve('mcph.config.json')

  let configPath: string | undefined
  const cfgFlagIdx = argv.indexOf('--config')
  if (cfgFlagIdx >= 0) {
    const val = argv[cfgFlagIdx + 1]
    if (!val) throw new HarnessError('--config requires a path', 'INVALID_ARGS')
    configPath = resolve(val)
  } else if (existsSync(repoConfigPath)) {
    configPath = repoConfigPath
  } else if (existsSync(localConfigPath)) {
    configPath = localConfigPath
  }

  let raw: Record<string, unknown> = {}
  if (configPath) {
    if (!existsSync(configPath)) {
      throw new HarnessError(`Config file not found: ${configPath}`, 'FS_NOT_FOUND')
    }
    const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new HarnessError('Config file must be a JSON object', 'INVALID_ARGS')
    }
    raw = parsed as Record<string, unknown>
  }

  let cliDataDir: string | undefined
  const ddIdx = argv.indexOf('--data-dir')
  if (ddIdx >= 0) {
    const val = argv[ddIdx + 1]
    if (!val) throw new HarnessError('--data-dir requires a path', 'INVALID_ARGS')
    cliDataDir = resolve(expandWinEnv(val))
  }

  const dataDir =
    cliDataDir ??
    (typeof raw.dataDir === 'string' && raw.dataDir.trim() !== ''
      ? resolve(expandWinEnv(raw.dataDir))
      : dataDirDefault)

  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  if (!IS_WIN) {
    try {
      chmodSync(dataDir, 0o700)
    } catch {}
  }
  mkdirSync(join(dataDir, 'bin'), { recursive: true, mode: 0o700 })
  mkdirSync(join(dataDir, 'spill'), { recursive: true, mode: 0o700 })
  mkdirSync(join(dataDir, 'logs'), { recursive: true, mode: 0o700 })
  mkdirSync(join(dataDir, 'browser'), { recursive: true, mode: 0o700 })

  const fullComputerAccess = raw.fullComputerAccess !== false
  const roots =
    raw.roots !== undefined
      ? parseRoots(raw.roots)
      : fullComputerAccess
        ? detectFixedDriveRoots()
        : [realpathSync.native(process.cwd())]
  const rawDefaultCwd =
    typeof raw.defaultCwd === 'string' && raw.defaultCwd.trim() !== ''
      ? resolve(expandWinEnv(raw.defaultCwd))
      : resolve(process.env.USERPROFILE ?? homedir())
  const defaultCwd = existsSync(rawDefaultCwd)
    ? realpathSync.native(rawDefaultCwd)
    : realpathSync.native(process.cwd())
  const allowNoTailscale = argv.includes('--dev-no-tailscale') || raw.allowNoTailscale === true

  const browserAllowedLocalPorts = Array.isArray(raw.browserAllowedLocalPorts)
    ? raw.browserAllowedLocalPorts.filter(
        (p): p is number => typeof p === 'number' && Number.isInteger(p) && p > 0 && p <= 65535,
      )
    : [3000, 5173, 8080]

  const skillDirs = Array.isArray(raw.skillDirs)
    ? raw.skillDirs
        .filter((d): d is string => typeof d === 'string' && d.trim() !== '')
        .map((d) => resolve(expandWinEnv(d)))
    : undefined

  const holdMs =
    typeof raw.holdMs === 'number' &&
    Number.isInteger(raw.holdMs) &&
    raw.holdMs >= 1000 &&
    raw.holdMs <= 55000
      ? raw.holdMs
      : 45000

  const envApprovalMs = process.env.MCPH_APPROVAL_TIMEOUT_MS
    ? Number(process.env.MCPH_APPROVAL_TIMEOUT_MS)
    : undefined
  const rawApprovalMs =
    typeof raw.approvalTimeoutMs === 'number' ? raw.approvalTimeoutMs : envApprovalMs
  const approvalTimeoutMs =
    rawApprovalMs !== undefined &&
    Number.isInteger(rawApprovalMs) &&
    rawApprovalMs >= 1000 &&
    rawApprovalMs <= 300_000
      ? rawApprovalMs
      : 60_000

  const enableCodeMode = raw.enableCodeMode !== false
  const tailscaleHostname =
    typeof raw.tailscaleHostname === 'string' && raw.tailscaleHostname.trim() !== ''
      ? raw.tailscaleHostname.trim().replace(/\.+$/, '').toLowerCase()
      : detectTailscaleHostname()

  return {
    roots,
    fullComputerAccess,
    defaultCwd,
    publicPort: parsePort(raw.publicPort, 7801, 'publicPort'),
    adminPort: parsePort(raw.adminPort, 7802, 'adminPort'),
    tailnetServePort: parsePort(raw.tailnetServePort, 8443, 'tailnetServePort'),
    policyMode: parsePolicyMode(raw.policyMode),
    dataDir,
    rgPath: typeof raw.rgPath === 'string' ? resolve(expandWinEnv(raw.rgPath)) : undefined,
    browserAllowedLocalPorts,
    staticClients: parseStaticClients(raw.staticClients),
    allowNoTailscale,
    devHost: typeof raw.devHost === 'string' ? raw.devHost : undefined,
    tailscaleHostname,
    skillDirs,
    holdMs,
    approvalTimeoutMs,
    enableCodeMode,
    toolProfile: parseToolProfile(raw.toolProfile),
    enabledTools: parseToolNameList(raw.enabledTools, 'enabledTools'),
    disabledTools: parseToolNameList(raw.disabledTools, 'disabledTools'),
    outputCompaction: parseOutputCompaction(raw.outputCompaction),
    driftNudges: raw.driftNudges === true,
    keepAwake: raw.keepAwake === true,
    paused: raw.paused === true,
    policyBypass: parsePolicyBypass(raw.policyBypass),
    configPath: configPath ?? localConfigPath,
  }
}

export type LiveConfigPatch = Partial<
  Pick<
    McphConfig,
    | 'policyMode'
    | 'enableCodeMode'
    | 'toolProfile'
    | 'enabledTools'
    | 'disabledTools'
    | 'outputCompaction'
    | 'driftNudges'
    | 'paused'
  >
>

/**
 * Atomically persist live-toggleable config fields into mcph.config.json (single source of truth)
 * and update the shared in-memory config object only after the write succeeds.
 */
export async function updateConfigValues(
  config: McphConfig,
  patch: LiveConfigPatch,
): Promise<string> {
  const target = config.configPath ?? join(config.dataDir, 'config.json')
  let current: Record<string, unknown> = {}
  if (existsSync(target)) {
    const parsed: unknown = JSON.parse(readFileSync(target, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new HarnessError(`Config file is not a JSON object: ${target}`, 'INVALID_ARGS')
    }
    current = { ...(parsed as Record<string, unknown>) }
  }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete current[k]
    else current[k] = v
  }
  await atomicWriteFile(target, Buffer.from(`${JSON.stringify(current, null, 2)}\n`, 'utf8'))
  Object.assign(config, patch)
  return target
}
