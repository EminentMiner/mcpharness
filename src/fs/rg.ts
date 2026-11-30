/**
 * Ripgrep integration module for code search and file listing.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { TextDecoder } from 'node:util'
import { HarnessError } from '../errors.ts'

export function resolveRgPath(configRgPath?: string): string {
  const p = configRgPath ?? join(process.env.LOCALAPPDATA ?? '', 'mcpharness', 'bin', 'rg.exe')
  if (!existsSync(p)) {
    throw new HarnessError(`Ripgrep binary not found at ${p}`, 'RG_UNAVAILABLE', {
      hint: 'Ensure ripgrep is installed at LOCALAPPDATA\\mcpharness\\bin\\rg.exe or configured via mcph.config.json',
    })
  }
  return p
}

export interface RgMatch {
  readonly path: string
  readonly lineNumber: number
  readonly lineText: string
}

function buildCleanRgEnv(): NodeJS.ProcessEnv {
  return {
    SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
    ComSpec: process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe',
    WINDIR: process.env.WINDIR ?? 'C:\\Windows',
    TEMP: process.env.TEMP ?? 'C:\\Windows\\Temp',
    TMP: process.env.TMP ?? 'C:\\Windows\\Temp',
    PATH: '',
  }
}

export async function runRgSearch(options: {
  rgPath: string
  cwd: string
  pattern: string
  paths?: readonly string[]
  glob?: string
  fixedStrings?: boolean
  caseSensitive?: boolean
  maxResults?: number
  contextLines?: number
  signal?: AbortSignal
}): Promise<readonly RgMatch[]> {
  const args: string[] = ['--json', '--max-columns=2000']
  if (options.fixedStrings) {
    args.push('--fixed-strings')
  }
  if (options.caseSensitive === false) {
    args.push('-i')
  }
  if (options.glob) {
    args.push('--glob', options.glob)
  }
  if (options.contextLines !== undefined && options.contextLines > 0) {
    args.push('-C', String(options.contextLines))
  }
  args.push('--regexp', options.pattern)
  if (options.paths && options.paths.length > 0) {
    args.push('--', ...options.paths)
  } else {
    args.push('--', '.')
  }

  const maxRes = options.maxResults ?? 1000
  const matches: RgMatch[] = []
  const cleanEnv = buildCleanRgEnv()

  return new Promise((resolve, reject) => {
    let cp: ChildProcess | undefined
    let limitReached = false
    try {
      cp = spawn(options.rgPath, args, {
        cwd: options.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        env: cleanEnv,
        signal: options.signal,
      })
    } catch (err) {
      return reject(
        new HarnessError(
          `Failed to spawn ripgrep: ${err instanceof Error ? err.message : String(err)}`,
          'RG_UNAVAILABLE',
          {
            cause: err,
          },
        ),
      )
    }

    if (!cp) {
      return reject(new HarnessError('Failed to spawn ripgrep process', 'RG_UNAVAILABLE'))
    }

    let stdoutBuffer = ''
    const decoder = new TextDecoder('utf-8')

    cp.stdout?.on('data', (chunk: Buffer) => {
      if (limitReached) return
      stdoutBuffer += decoder.decode(chunk, { stream: true })
      const lines = stdoutBuffer.split('\n')
      stdoutBuffer = lines.pop() ?? ''

      for (const line of lines) {
        if (limitReached) break
        if (!line.trim()) continue
        try {
          const obj = JSON.parse(line)
          if (obj.type === 'match') {
            const data = obj.data
            const filePath = data.path?.text ?? ''
            const lineNumber = data.line_number ?? 0
            const lineText = data.lines?.text ?? ''
            matches.push({
              path: filePath,
              lineNumber,
              lineText: lineText.replace(/\r?\n$/, ''),
            })
            if (matches.length >= maxRes) {
              limitReached = true
              cp?.kill()
              break
            }
          }
        } catch {}
      }
    })

    let stderrBuffer = ''
    const decoderStderr = new TextDecoder('utf-8')
    cp.stderr?.on('data', (chunk: Buffer) => {
      stderrBuffer += decoderStderr.decode(chunk, { stream: true })
    })

    cp.on('error', (err) => {
      reject(
        new HarnessError(`Ripgrep spawn error: ${err.message}`, 'RG_UNAVAILABLE', {
          cause: err,
        }),
      )
    })

    cp.on('close', (code) => {
      stdoutBuffer += decoder.decode(new Uint8Array(0), { stream: false })
      stderrBuffer += decoderStderr.decode(new Uint8Array(0), { stream: false })

      if (limitReached || code === 0 || code === 1 || code === null) {
        resolve(matches)
      } else if (code === 2) {
        reject(
          new HarnessError(
            `Ripgrep error (exit code 2): ${stderrBuffer.trim() || 'Invalid regex or arguments'}`,
            'INVALID_ARGS',
            {
              data: { stderr: stderrBuffer },
            },
          ),
        )
      } else {
        reject(
          new HarnessError(
            `Ripgrep exited with code ${code}: ${stderrBuffer.trim()}`,
            'RG_UNAVAILABLE',
            {
              data: { code, stderr: stderrBuffer },
            },
          ),
        )
      }
    })
  })
}

export async function runRgFiles(options: {
  rgPath: string
  cwd: string
  paths?: readonly string[]
  glob?: string
  maxResults?: number
  signal?: AbortSignal
}): Promise<readonly string[]> {
  const args: string[] = ['--files', '--hidden', '--sort=modified']
  if (options.glob) {
    args.push('--glob', options.glob)
  }
  if (options.paths && options.paths.length > 0) {
    args.push('--', ...options.paths)
  }

  const maxRes = options.maxResults ?? 10000
  const files: string[] = []
  const cleanEnv = buildCleanRgEnv()

  return new Promise((resolve, reject) => {
    let cp: ChildProcess | undefined
    let limitReached = false
    try {
      cp = spawn(options.rgPath, args, {
        cwd: options.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        env: cleanEnv,
        signal: options.signal,
      })
    } catch (err) {
      return reject(
        new HarnessError(
          `Failed to spawn ripgrep files: ${err instanceof Error ? err.message : String(err)}`,
          'RG_UNAVAILABLE',
          {
            cause: err,
          },
        ),
      )
    }

    if (!cp) {
      return reject(new HarnessError('Failed to spawn ripgrep files process', 'RG_UNAVAILABLE'))
    }

    let stdoutBuffer = ''
    const decoder = new TextDecoder('utf-8')

    cp.stdout?.on('data', (chunk: Buffer) => {
      if (limitReached) return
      stdoutBuffer += decoder.decode(chunk, { stream: true })
      const lines = stdoutBuffer.split(/\r?\n/)
      stdoutBuffer = lines.pop() ?? ''

      for (const line of lines) {
        if (limitReached) break
        if (!line) continue
        files.push(line)
        if (files.length >= maxRes) {
          limitReached = true
          cp?.kill()
          break
        }
      }
    })

    let stderrBuffer = ''
    const decoderStderr = new TextDecoder('utf-8')
    cp.stderr?.on('data', (chunk: Buffer) => {
      stderrBuffer += decoderStderr.decode(chunk, { stream: true })
    })

    cp.on('error', (err) => {
      reject(
        new HarnessError(`Ripgrep files spawn error: ${err.message}`, 'RG_UNAVAILABLE', {
          cause: err,
        }),
      )
    })

    cp.on('close', (code) => {
      stdoutBuffer += decoder.decode(new Uint8Array(0), { stream: false })
      stderrBuffer += decoderStderr.decode(new Uint8Array(0), { stream: false })

      if (limitReached || code === 0 || code === 1 || code === null) {
        if (stdoutBuffer.trim()) {
          for (const l of stdoutBuffer.split(/\r?\n/)) {
            if (l.trim() && files.length < maxRes) {
              files.push(l.trim())
            }
          }
        }
        resolve(files.slice(0, maxRes))
      } else {
        reject(
          new HarnessError(
            `Ripgrep files exited with code ${code}: ${stderrBuffer.trim()}`,
            'RG_UNAVAILABLE',
            {
              data: { code, stderr: stderrBuffer },
            },
          ),
        )
      }
    })
  })
}
