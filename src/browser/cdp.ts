/**
 * CDP client and Chrome process launcher using remote debugging pipe.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { HarnessError } from '../errors.ts'
import { IS_MAC, IS_WIN } from '../platform.ts'

export type CdpEventHandler = (params: Record<string, unknown>, sessionId?: string) => void

export interface CdpLaunchOptions {
  readonly executablePath?: string
  readonly args: readonly string[]
  readonly connectTimeoutMs?: number
}

/**
 * Resolves Chrome, Edge or Chromium at the standard Windows, macOS and Linux install locations.
 */
export function resolveChromeExecutable(explicitPath?: string): string {
  if (explicitPath && existsSync(explicitPath)) {
    return explicitPath
  }

  const candidates: (string | undefined)[] = [explicitPath]
  if (IS_WIN) {
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
    const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    const localAppData =
      process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? 'C:', 'AppData', 'Local')
    candidates.push(
      join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    )
  } else if (IS_MAC) {
    for (const base of ['/Applications', join(homedir(), 'Applications')]) {
      for (const app of [
        'Google Chrome.app/Contents/MacOS/Google Chrome',
        'Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
        'Chromium.app/Contents/MacOS/Chromium',
        'Brave Browser.app/Contents/MacOS/Brave Browser',
        'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        'Arc.app/Contents/MacOS/Arc',
      ]) {
        candidates.push(join(base, app))
      }
    }
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/brave-browser',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/snap/bin/chromium',
      '/usr/local/bin/chromium',
    )
  }

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate
    }
  }

  throw new HarnessError(
    'Could not locate Google Chrome or Microsoft Edge executable.',
    'BROWSER_PIPE_FAILED',
    {
      hint: 'Provide an explicit executablePath or install Google Chrome.',
    },
  )
}

interface PendingCommand {
  readonly resolve: (val: unknown) => void
  readonly reject: (err: Error) => void
}

/**
 * CDP Client communicating via Chrome remote-debugging-pipe (stdio[3] / stdio[4]).
 */
export class CdpClient {
  private readonly child: ChildProcess
  private readonly stderrChunks: string[] = []
  private readBuffer = Buffer.alloc(0)
  private nextId = 1
  private readonly pending = new Map<number, PendingCommand>()
  private readonly eventHandlers = new Map<string, Set<CdpEventHandler>>()
  private readonly anyHandlers = new Set<
    (event: string, params: Record<string, unknown>, sessionId?: string) => void
  >()
  private isClosed = false

  private constructor(child: ChildProcess) {
    this.child = child

    const failAll = (err: Error) => {
      this.isClosed = true
      for (const p of this.pending.values()) {
        p.reject(err)
      }
      this.pending.clear()
    }

    const onPipeError = (err: Error) => {
      const stderrTail = this.stderrChunks.join('').trim().slice(-400)
      failAll(
        new HarnessError(
          `Chrome CDP pipe error: ${err.message}${stderrTail ? ` (${stderrTail})` : ''}`,
          'BROWSER_NOT_RUNNING',
          { cause: err },
        ),
      )
    }

    const stderr = child.stderr
    if (stderr) {
      stderr.on('error', () => {})
      stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8')
        this.stderrChunks.push(text)
        if (this.stderrChunks.length > 32) {
          this.stderrChunks.shift()
        }
      })
    }

    const writePipe = child.stdio[3] as NodeJS.WritableStream | undefined
    writePipe?.on('error', onPipeError)

    const stdout = child.stdio[4] as NodeJS.ReadableStream | undefined
    if (stdout) {
      stdout.on('error', onPipeError)
      stdout.on('data', (chunk: Buffer) => {
        this.readBuffer = Buffer.concat([this.readBuffer, chunk])
        while (true) {
          const idx = this.readBuffer.indexOf(0)
          if (idx < 0) break
          const frameBytes = this.readBuffer.subarray(0, idx)
          this.readBuffer = this.readBuffer.subarray(idx + 1)
          this.handleFrame(frameBytes.toString('utf8'))
        }
      })
    }

    child.on('error', onPipeError)
    child.on('exit', (code) => {
      const stderrTail = this.stderrChunks.join('').trim().slice(-400)
      failAll(
        new HarnessError(
          `Chrome process exited with code ${code}${stderrTail ? `: ${stderrTail}` : ''}`,
          'BROWSER_NOT_RUNNING',
        ),
      )
    })
  }

  /**
   * Launches Chrome with remote debugging pipe and connects the CDP client.
   */
  static async launch(options: CdpLaunchOptions): Promise<CdpClient> {
    const chromeExe = resolveChromeExecutable(options.executablePath)
    const args = [...options.args]
    if (!args.includes('--remote-debugging-pipe')) {
      args.push('--remote-debugging-pipe')
    }

    let child: ChildProcess
    try {
      child = spawn(chromeExe, args, {
        stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      throw new HarnessError(`Failed to spawn Chrome process: ${err}`, 'BROWSER_PIPE_FAILED', {
        cause: err,
      })
    }

    const client = new CdpClient(child)
    const connectTimeoutMs = options.connectTimeoutMs ?? 10_000

    let launchTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        client.send('Browser.getVersion'),
        new Promise((_, reject) => {
          launchTimer = setTimeout(() => {
            client.close().catch(() => {})
            const stderrStr = client.stderrChunks.join('')
            if (
              stderrStr.includes('singleton') ||
              stderrStr.includes('lock') ||
              stderrStr.includes('Profile')
            ) {
              reject(
                new HarnessError(
                  'Chrome user data directory profile is locked',
                  'BROWSER_PROFILE_LOCKED',
                  {
                    hint: 'Close existing Chrome instances using this profile or use a temporary user data dir.',
                  },
                ),
              )
            } else {
              reject(
                new HarnessError('CDP connection timed out', 'BROWSER_PIPE_FAILED', {
                  hint: 'Check Chrome launch arguments or stderr output.',
                }),
              )
            }
          }, connectTimeoutMs)
        }),
      ])
    } catch (err) {
      client.close().catch(() => {})
      if (err instanceof HarnessError) throw err
      const stderrStr = client.stderrChunks.join('')
      if (stderrStr.includes('singleton') || stderrStr.includes('lock')) {
        throw new HarnessError('Chrome profile locked', 'BROWSER_PROFILE_LOCKED', {
          cause: err,
        })
      }
      throw new HarnessError(`CDP launch failed: ${err}`, 'BROWSER_PIPE_FAILED', {
        cause: err,
      })
    } finally {
      if (launchTimer !== undefined) clearTimeout(launchTimer)
    }

    return client
  }

  private handleFrame(jsonStr: string): void {
    if (!jsonStr.trim()) return
    let msg: unknown
    try {
      msg = JSON.parse(jsonStr) as Record<string, unknown>
    } catch {
      return
    }

    const m = msg as {
      id?: number
      error?: { code: number; message: string }
      result?: unknown
      method?: string
      params?: Record<string, unknown>
      sessionId?: string
    }

    if (m.id !== undefined) {
      const p = this.pending.get(m.id)
      if (p) {
        this.pending.delete(m.id)
        if (m.error) {
          p.reject(
            new HarnessError(`CDP Error ${m.error.code}: ${m.error.message}`, 'INTERNAL', {
              data: m.error,
            }),
          )
        } else {
          p.resolve(m.result)
        }
      }
    } else if (m.method) {
      const method = m.method
      const params = m.params ?? {}
      const sessionId = m.sessionId

      const handlers = this.eventHandlers.get(method)
      if (handlers) {
        for (const h of handlers) {
          try {
            h(params, sessionId)
          } catch {}
        }
      }

      for (const h of this.anyHandlers) {
        try {
          h(method, params, sessionId)
        } catch {}
      }
    }
  }

  /**
   * Sends a CDP command and awaits its result.
   */
  async send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs = 30_000,
  ): Promise<T> {
    if (this.isClosed) {
      throw new HarnessError('CdpClient is closed', 'BROWSER_NOT_RUNNING', {
        hint: 'Call browser(action="goto", ...) or browser(action="new_tab") to start a browser session.',
      })
    }

    const id = this.nextId++
    const payload: Record<string, unknown> = { id, method }
    if (params) payload.params = params
    if (sessionId) payload.sessionId = sessionId

    const writePipe = this.child.stdio[3] as NodeJS.WritableStream | undefined
    if (!writePipe?.writable) {
      throw new HarnessError('CDP write pipe is not writable', 'BROWSER_NOT_RUNNING', {
        hint: 'The browser process exited; call browser(action="goto", ...) to relaunch.',
      })
    }

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(
          new HarnessError(`CDP command ${method} timed out`, 'NAV_TIMEOUT', {
            hint: 'Increase timeout_ms or verify the page/tab is responsive.',
          }),
        )
      }, timeoutMs)

      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer)
          resolve(val as T)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        },
      })

      try {
        writePipe.write(`${JSON.stringify(payload)}\0`)
      } catch (err) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(
          new HarnessError(`Failed to write CDP command ${method}: ${err}`, 'BROWSER_NOT_RUNNING', {
            cause: err,
          }),
        )
      }
    })
  }

  /**
   * Subscribes to a CDP event. Returns unsubscribe function.
   */
  on(event: string, handler: CdpEventHandler): () => void {
    let set = this.eventHandlers.get(event)
    if (!set) {
      set = new Set()
      this.eventHandlers.set(event, set)
    }
    set.add(handler)
    return () => this.off(event, handler)
  }

  /**
   * Unsubscribes from a CDP event.
   */
  off(event: string, handler: CdpEventHandler): void {
    const set = this.eventHandlers.get(event)
    if (set) {
      set.delete(handler)
      if (set.size === 0) {
        this.eventHandlers.delete(event)
      }
    }
  }

  /**
   * Subscribes to any CDP event. Returns unsubscribe function.
   */
  onAny(
    handler: (event: string, params: Record<string, unknown>, sessionId?: string) => void,
  ): () => void {
    this.anyHandlers.add(handler)
    return () => {
      this.anyHandlers.delete(handler)
    }
  }

  get closed(): boolean {
    return this.isClosed
  }

  /**
   * Closes the CDP client and terminates the Chrome process.
   */
  async close(): Promise<void> {
    if (this.isClosed) return

    let closeTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.send('Browser.close').catch(() => {}),
        new Promise((resolve) => {
          closeTimer = setTimeout(resolve, 1000)
        }),
      ])
    } catch {
    } finally {
      if (closeTimer !== undefined) clearTimeout(closeTimer)
    }

    this.isClosed = true

    try {
      this.child.kill('SIGKILL')
    } catch {}

    const err = new HarnessError('CdpClient closed', 'BROWSER_NOT_RUNNING')
    for (const p of this.pending.values()) {
      p.reject(err)
    }
    this.pending.clear()
  }
}
