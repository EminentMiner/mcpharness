/**
 * The few OS facts the rest of mcph branches on: Windows vs macOS/Linux tool locations and the
 * minimal environment trusted helpers (git, rg) run with.
 */

import { existsSync } from 'node:fs'
import { homedir, release, tmpdir, type } from 'node:os'
import { join, sep } from 'node:path'

export const IS_WIN = process.platform === 'win32'
export const IS_MAC = process.platform === 'darwin'
export const IS_LINUX = process.platform === 'linux'

/** Returns the first candidate path that exists on disk. */
export function firstExisting(candidates: readonly string[]): string | undefined {
  return candidates.find((c) => existsSync(c))
}

/** OS name for the model's host info line. */
export function osLabel(): string {
  if (IS_WIN) return 'Windows 11'
  if (IS_MAC) return `macOS (Darwin ${release()})`
  return `${type()} ${release()}`
}

/** Where `hooksPath` etc. point to disable a feature. */
export const NULL_DEVICE = IS_WIN ? 'NUL' : '/dev/null'

/** System bin dirs only (plus Homebrew), never the caller's PATH, so a shadowed binary never runs. */
const POSIX_SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin'

/** Absolute paths of common install spots for a tool, in trust order. */
function toolCandidates(name: 'git' | 'rg'): string[] {
  if (IS_WIN) {
    return name === 'git'
      ? ['C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files\\Git\\bin\\git.exe']
      : []
  }
  return ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].map((d) => join(d, name))
}

function macHasDeveloperTools(): boolean {
  return (
    existsSync('/Library/Developer/CommandLineTools/usr/bin/git') ||
    existsSync('/Applications/Xcode.app/Contents/Developer/usr/bin/git')
  )
}

/** MCPH_GIT_PATH, else a git at a fixed system location. Undefined when none is installed. */
export function trustedGitPath(): string | undefined {
  const envPath = process.env.MCPH_GIT_PATH
  if (envPath && existsSync(envPath)) return envPath
  return toolCandidates('git').find(
    (c) => existsSync(c) && !(IS_MAC && c === '/usr/bin/git' && !macHasDeveloperTools()),
  )
}

/** Default ripgrep: dataDir-style `<LOCALAPPDATA>\mcph\bin\rg.exe` on Windows, else a system rg. */
export function defaultRgPath(): string {
  if (IS_WIN) return join(process.env.LOCALAPPDATA ?? '', 'mcph', 'bin', 'rg.exe')
  return (
    [join(homedir(), '.mcph', 'bin', 'rg'), ...toolCandidates('rg')].find((c) => existsSync(c)) ??
    join(homedir(), '.mcph', 'bin', 'rg')
  )
}

/** Minimal environment for trusted helper binaries (git, rg). */
export function cleanToolEnv(pathForWindows = ''): Record<string, string> {
  if (IS_WIN) {
    return {
      PATH: pathForWindows,
      SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
      ComSpec: process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe',
      WINDIR: process.env.WINDIR ?? 'C:\\Windows',
      TEMP: process.env.TEMP ?? 'C:\\Windows\\Temp',
      TMP: process.env.TMP ?? 'C:\\Windows\\Temp',
      PATHEXT: process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD',
    }
  }
  return {
    PATH: POSIX_SYSTEM_PATH,
    HOME: homedir(),
    TMPDIR: tmpdir(),
    LANG: process.env.LANG ?? 'en_US.UTF-8',
  }
}

/** Case folding for path comparison: Windows and default macOS volumes ignore case, Linux does not. */
export function foldPath(p: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'linux' ? p : p.toLowerCase()
}

/** True when `path` is `root` or below it (both already absolute and normalized). */
export function isPathInside(path: string, root: string): boolean {
  const p = foldPath(path)
  const r = foldPath(root)
  return p === r || p.startsWith(r.endsWith('/') || r.endsWith('\\') ? r : r + sep)
}
