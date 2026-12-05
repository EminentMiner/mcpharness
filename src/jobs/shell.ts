/**
 * Shell command preparation, executable resolution, and environment scrubbing.
 * @module mcph/jobs/shell
 */

import { randomUUID } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, unlinkSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { HarnessError } from '../errors.ts'

export type ShellKind = 'powershell' | 'cmd' | 'bash'

export const ENV_OVERRIDES = {
  NO_COLOR: '1',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
  PYTHONUNBUFFERED: '1',
  PYTHONIOENCODING: 'utf-8',
  PYTHONUTF8: '1',
} as const

/**
 * Applies encoding settings independently because some hosts have no console.
 * Suppresses PowerShell progress records in non-interactive output.
 */
export const ENCODING_PREAMBLE = [
  "$ProgressPreference='SilentlyContinue'; ",
  'try { [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false) } catch {}; ',
  'try { [Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false) } catch {}; ',
  'try { $OutputEncoding=[System.Text.UTF8Encoding]::new($false) } catch {}; ',
  "try { $PSDefaultParameterValues['*:Encoding']='utf8' } catch {}; ",
].join('')

export const ENCODING_EPILOGUE =
  '\nif ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }'

export const BLOCKED_CALLER_ENV_KEYS = new Set([
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'BASH_ENV',
  'ENV',
  'CDPATH',
  'PROMPT_COMMAND',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'RUBYOPT',
  'PERL5OPT',
  'IFS',
])

export function isBlockedCallerEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  return BLOCKED_CALLER_ENV_KEYS.has(upper) || upper.startsWith('DYLD_')
}

export const SAFE_ENV_ALLOWLIST = [
  'PATH',
  'SystemRoot',
  'ComSpec',
  'TEMP',
  'TMP',
  'PATHEXT',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'SYSTEMDRIVE',
  'WINDIR',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TERM',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'XDG_SESSION_TYPE',
  'XDG_CURRENT_DESKTOP',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'DBUS_SESSION_BUS_ADDRESS',
  'DEVELOPER_DIR',
  'SDKROOT',
] as const

/** The shell `exec` uses when none is given: PowerShell on Windows, bash on macOS/Linux. */
export function defaultShell(): ShellKind {
  return process.platform === 'win32' ? 'powershell' : 'bash'
}

export function candidatePwshPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const programFiles = env.ProgramFiles ?? 'C:\\Program Files'
  const systemRoot = env.SystemRoot ?? 'C:\\Windows'
  const candidates = [join(programFiles, 'PowerShell', '7', 'pwsh.exe')]
  for (const entry of (env.PATH ?? '').split(';')) {
    const trimmed = entry.trim().replace(/^"|"$/g, '')
    if (trimmed.length === 0) continue
    candidates.push(join(trimmed, 'pwsh.exe'))
  }
  candidates.push(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))
  return candidates
}

function candidateExists(candidate: string): boolean {
  try {
    const stat = lstatSync(candidate)
    return stat.isFile() || stat.isSymbolicLink()
  } catch {
    return false
  }
}

export function resolvePwshPath(
  configured?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (configured !== undefined && configured.length > 0) return configured
  if (platform === 'win32') {
    for (const candidate of candidatePwshPaths(env)) {
      if (candidateExists(candidate)) return candidate
    }
  } else {
    for (const candidate of [
      '/opt/homebrew/bin/pwsh',
      '/usr/local/bin/pwsh',
      '/usr/bin/pwsh',
      '/snap/bin/pwsh',
    ]) {
      if (candidateExists(candidate)) return candidate
    }
  }
  return 'pwsh'
}

export const resolvePwsh = resolvePwshPath

const POSIX_FALLBACK_PATH_DIRS = [
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/local/sbin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
  '/snap/bin',
] as const

export function scrubbedParentEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {}
  const allowedSet = new Set(SAFE_ENV_ALLOWLIST.map((k) => k.toUpperCase()))
  for (const [key, value] of Object.entries(parentEnv)) {
    if (value !== undefined && allowedSet.has(key.toUpperCase())) {
      env[key] = value
    }
  }
  if (process.platform !== 'win32') {
    // LaunchAgents / GUI-launched mcph on macOS inherit a minimal PATH without Homebrew or node's bin dir.
    const cur = (env.PATH ?? '').split(':').filter(Boolean)
    const seen = new Set(cur)
    for (const dir of [dirname(process.execPath), ...POSIX_FALLBACK_PATH_DIRS]) {
      if (dir && !seen.has(dir)) {
        cur.push(dir)
        seen.add(dir)
      }
    }
    env.PATH = cur.join(':')
  }
  return env
}

export function childEnv(extra?: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
  const env = scrubbedParentEnv()
  for (const [key, value] of Object.entries(ENV_OVERRIDES)) {
    env[key] = value
  }
  if (extra === undefined) return env

  if (process.platform !== 'win32') {
    const res: Record<string, string> = { ...env }
    for (const [k, v] of Object.entries(extra)) {
      if (isBlockedCallerEnvKey(k)) continue
      if (v !== undefined) {
        res[k] = v
      } else {
        delete res[k]
      }
    }
    return res
  }

  let entries: [string, string][] = Object.entries(env)
  for (const [key, value] of Object.entries(extra)) {
    if (isBlockedCallerEnvKey(key)) continue
    const normalized = key.toUpperCase()
    entries = entries.filter(([inherited]) => inherited.toUpperCase() !== normalized)
    if (value !== undefined) {
      entries.push([key, value])
    }
  }
  return Object.fromEntries(entries)
}

function quoteWin32Arg(arg: string): string {
  if (arg.length === 0) return '""'
  if (!/[\s"\\^&|<>]/.test(arg)) return arg
  let res = '"'
  let slashes = 0
  for (let i = 0; i < arg.length; i++) {
    const ch = arg[i]
    if (ch === '\\') {
      slashes++
    } else if (ch === '"') {
      res += `${'\\'.repeat(slashes * 2 + 1)}"`
      slashes = 0
    } else {
      res += '\\'.repeat(slashes) + ch
      slashes = 0
    }
  }
  res += `${'\\'.repeat(slashes * 2)}"`
  return res
}

/**
 * The command line jobwrap receives (base64'd): a Windows command line string, or on macOS/Linux
 * a JSON argv array (no shell re-parsing on the way).
 */
function toCmdLine(exe: string, args: readonly string[]): string {
  if (process.platform !== 'win32') return JSON.stringify([exe, ...args])
  return `${quoteWin32Arg(exe)} ${args.map(quoteWin32Arg).join(' ')}`
}

export interface PreparedShellCommand {
  readonly shell: ShellKind
  readonly exe: string
  readonly args: readonly string[]
  readonly rawCmdLine: string
  readonly cleanup?: () => void
}

export function prepareShellCommand(
  shell: ShellKind,
  command: string,
  options?: { readonly pwshPath?: string; readonly tempDir?: string },
): PreparedShellCommand {
  if (command.includes('\0')) {
    throw new HarnessError('Command cannot contain NUL bytes', 'INVALID_ARGS')
  }

  if (shell === 'powershell') {
    const pwshExe = resolvePwshPath(options?.pwshPath)
    const script = `${ENCODING_PREAMBLE}
${command}${ENCODING_EPILOGUE}`
    const hasParamOrUsing = /^\s*(using|param)\b/i.test(command)
    if (script.length <= 8000 && !hasParamOrUsing) {
      const encoded = Buffer.from(script, 'utf16le').toString('base64')
      const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]
      const rawCmdLine = toCmdLine(pwshExe, args)
      return {
        shell,
        exe: pwshExe,
        args,
        rawCmdLine,
      }
    }
    const targetTempDir = options?.tempDir ?? tmpdir()
    mkdirSync(targetTempDir, { recursive: true })
    const scriptPath = join(targetTempDir, `mcph-ps-${randomUUID()}.ps1`)
    const fd = openSync(scriptPath, 'wx', 0o600)
    try {
      const contentBuf = Buffer.from(`\uFEFF${command}`, 'utf8')
      writeSync(fd, contentBuf, 0, contentBuf.length, 0)
    } finally {
      closeSync(fd)
    }
    const escapedPs1 = scriptPath.replaceAll("'", "''")
    const args = [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `${ENCODING_PREAMBLE}& '${escapedPs1}'; if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`,
    ]
    const rawCmdLine = toCmdLine(pwshExe, args)
    return {
      shell,
      exe: pwshExe,
      args,
      rawCmdLine,
      cleanup: () => {
        try {
          unlinkSync(scriptPath)
        } catch {}
      },
    }
  }

  if (shell === 'cmd') {
    if (process.platform !== 'win32') {
      throw new HarnessError('cmd is only available on Windows', 'INVALID_ARGS', {
        hint: 'Use shell="bash" (the default here) or "powershell" if pwsh is installed.',
      })
    }
    if (/[\r\n]/.test(command)) {
      throw new HarnessError('cmd commands cannot contain CR or LF characters', 'INVALID_ARGS')
    }
    if (command.length > 8000) {
      throw new HarnessError('cmd command length exceeds 8000 characters', 'INVALID_ARGS')
    }
    const cmdExe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe')
    const args = ['/d', '/s', '/c', command]
    const rawCmdLine = `"${cmdExe}" /d /s /c "${command}"`
    return {
      shell,
      exe: cmdExe,
      args,
      rawCmdLine,
    }
  }

  if (shell === 'bash') {
    const bashExe =
      process.platform === 'win32'
        ? 'C:\\Program Files\\Git\\bin\\bash.exe'
        : (['/bin/bash', '/usr/bin/bash'].find(candidateExists) ?? '/bin/bash')
    const args = ['--noprofile', '--norc', '-c', command]
    const rawCmdLine = toCmdLine(bashExe, args)
    return {
      shell,
      exe: bashExe,
      args,
      rawCmdLine,
    }
  }

  throw new HarnessError(`Unsupported shell kind: ${String(shell)}`, 'INVALID_ARGS')
}
