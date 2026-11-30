/**
 * Git integration module for repository status, diffs, logs, and shows.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { TextDecoder } from 'node:util'
import { HarnessError } from '../errors.ts'

export function validateGitRev(rev: string): string {
  if (!/^[A-Za-z0-9_./~^@{}:-]+$/.test(rev) || rev.startsWith('-')) {
    throw new HarnessError(`Invalid git revision format: ${rev}`, 'INVALID_ARGS')
  }
  return rev
}

function resolveGitPath(): string {
  const envPath = process.env.MCPH_GIT_PATH
  if (envPath && existsSync(envPath)) {
    return envPath
  }
  const candidates = [
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files\\Git\\bin\\git.exe',
  ]
  for (const c of candidates) {
    if (existsSync(c)) {
      return c
    }
  }
  throw new HarnessError('Trusted git.exe not found on system', 'GIT_FAILED')
}

async function runGit(
  cwd: string,
  subcmd: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  const gitExe = resolveGitPath()
  const baseArgs = [
    '--no-pager',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=NUL',
    '-c',
    'diff.external=',
    '-c',
    'core.pager=cat',
    subcmd,
  ]

  const isDiffFamily = subcmd === 'diff' || subcmd === 'show' || subcmd === 'log'
  const fullArgs = isDiffFamily
    ? [...baseArgs, '--no-ext-diff', '--no-textconv', ...args]
    : [...baseArgs, ...args]

  const cleanEnv = {
    PATH: 'C:\\Program Files\\Git\\cmd;C:\\Program Files\\Git\\bin;C:\\Windows\\System32',
    SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
    ComSpec: process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe',
    WINDIR: process.env.WINDIR ?? 'C:\\Windows',
    TEMP: process.env.TEMP ?? 'C:\\Windows\\Temp',
    TMP: process.env.TMP ?? 'C:\\Windows\\Temp',
    PATHEXT: process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '',
    GIT_CONFIG_SYSTEM: '',
  }

  return new Promise((resolve, reject) => {
    let cp: ChildProcess | undefined
    try {
      cp = spawn(gitExe, fullArgs, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        env: cleanEnv,
        signal,
      })
    } catch (err) {
      return reject(
        new HarnessError(
          `Failed to spawn git: ${err instanceof Error ? err.message : String(err)}`,
          'GIT_FAILED',
          { cause: err },
        ),
      )
    }

    if (!cp) {
      return reject(new HarnessError('Failed to spawn git process', 'GIT_FAILED'))
    }

    let stdout = ''
    let stderr = ''
    const maxOutputBytes = 4 * 1024 * 1024
    let totalBytes = 0

    const decoderStdout = new TextDecoder('utf-8')
    const decoderStderr = new TextDecoder('utf-8')

    cp.stdout?.on('data', (chunk: Buffer) => {
      totalBytes += chunk.byteLength
      if (totalBytes > maxOutputBytes) {
        cp?.kill()
        return reject(new HarnessError('Git output exceeded 4 MiB limit', 'GIT_FAILED'))
      }
      stdout += decoderStdout.decode(chunk, { stream: true })
    })

    cp.stderr?.on('data', (chunk: Buffer) => {
      stderr += decoderStderr.decode(chunk, { stream: true })
    })

    cp.on('error', (err) => {
      reject(
        new HarnessError(`Git spawn error: ${err.message}`, 'GIT_FAILED', {
          cause: err,
        }),
      )
    })

    cp.on('close', (code) => {
      stdout += decoderStdout.decode(new Uint8Array(0), { stream: false })
      stderr += decoderStderr.decode(new Uint8Array(0), { stream: false })

      if (code === 0) {
        resolve(stdout)
      } else {
        reject(
          new HarnessError(
            `Git ${subcmd} failed with exit code ${code}: ${stderr.trim()}`,
            'GIT_FAILED',
            {
              data: { code, stderr, stdout },
            },
          ),
        )
      }
    })
  })
}

export async function gitStatus(
  cwd: string,
  pathspecs?: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  const args = ['--porcelain=v1']
  if (pathspecs && pathspecs.length > 0) {
    args.push('--', ...pathspecs)
  }
  return runGit(cwd, 'status', args, signal)
}

export async function gitDiff(
  cwd: string,
  opts?: {
    staged?: boolean
    pathspecs?: readonly string[]
    rev?: string
    signal?: AbortSignal
  },
): Promise<string> {
  const args: string[] = []
  if (opts?.staged) {
    args.push('--staged')
  }
  if (opts?.rev) {
    args.push(validateGitRev(opts.rev))
  }
  if (opts?.pathspecs && opts.pathspecs.length > 0) {
    args.push('--', ...opts.pathspecs)
  }
  return runGit(cwd, 'diff', args, opts?.signal)
}

export async function gitLog(
  cwd: string,
  opts?: {
    rev?: string
    maxCount?: number
    pathspecs?: readonly string[]
    signal?: AbortSignal
  },
): Promise<string> {
  const args: string[] = [`--max-count=${opts?.maxCount ?? 50}`, '--oneline']
  if (opts?.rev) {
    args.push(validateGitRev(opts.rev))
  }
  if (opts?.pathspecs && opts.pathspecs.length > 0) {
    args.push('--', ...opts.pathspecs)
  }
  return runGit(cwd, 'log', args, opts?.signal)
}

export async function gitShow(
  cwd: string,
  rev: string,
  pathspecs?: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  const validRev = validateGitRev(rev)
  const args: string[] = [validRev]
  if (pathspecs && pathspecs.length > 0) {
    args.push('--', ...pathspecs)
  }
  return runGit(cwd, 'show', args, signal)
}

/** Repository root for cwd, routed through the hardened runGit path. Throws outside a repo. */
export async function gitTopLevel(cwd: string, signal?: AbortSignal): Promise<string> {
  return (await runGit(cwd, 'rev-parse', ['--show-toplevel'], signal)).trim()
}
