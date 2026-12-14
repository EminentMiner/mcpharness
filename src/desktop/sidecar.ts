/**
 * Desktop sidecar RPC client communicating with native desk.exe via 4-byte LE length-prefixed JSON protocol over stdin/stdout.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ensureNativeBinary } from '../../native/build.ts'
import { type ErrorCode, HarnessError } from '../errors.ts'
import { IS_WIN } from '../platform.ts'
import type { DesktopElementMark, DesktopFrame, DesktopMonitorInfo } from '../types.ts'

export interface DesktopSidecarOptions {
  readonly dataDir: string
  readonly requestTimeoutMs?: number
  readonly nativeDir?: string
  readonly adminPort?: number
}

export interface DesktopWindowInfo {
  readonly hwnd: string
  readonly title: string
  readonly processName: string
  readonly bounds: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
  readonly foreground: boolean
  readonly protected: boolean
  readonly minimized?: boolean
}

export interface DesktopCaptureParams {
  readonly action?: 'screen' | 'window'
  readonly monitor?: number
  readonly hwnd?: string
  readonly titleContains?: string
  readonly maxDim?: number
  readonly format?: 'jpeg' | 'png'
  readonly includeUia?: boolean
  readonly query?: string
}

export interface DesktopCaptureResult extends DesktopFrame {
  readonly mimeType: 'image/jpeg' | 'image/png'
  readonly imageBase64: string
  readonly rawWidth: number
  readonly rawHeight: number
  readonly redactedCount: number
  readonly uiaTimedOut?: boolean
  /** Controls that matched, including those past the returned cap. */
  readonly elementsTotal: number
}

export interface DesktopInputParams {
  readonly action:
    | 'click'
    | 'double_click'
    | 'right_click'
    | 'move'
    | 'drag'
    | 'type'
    | 'hotkey'
    | 'scroll'
  readonly shotId?: string
  readonly ref?: string
  readonly x?: number
  readonly y?: number
  readonly toX?: number
  readonly toY?: number
  readonly text?: string
  readonly keys?: readonly string[]
  readonly deltaX?: number
  readonly deltaY?: number
  readonly expectedHwnd?: string
  readonly dryRun?: boolean
}

export interface DesktopUiaActionParams {
  readonly action: 'invoke' | 'set_value' | 'toggle'
  readonly shotId: string
  readonly ref: string
  readonly value?: string
  readonly expectedHwnd?: string
}

interface PendingRequest {
  readonly resolve: (res: Record<string, unknown>) => void
  readonly reject: (err: Error) => void
  readonly timer: NodeJS.Timeout
}

const KNOWN_ERROR_CODES: readonly ErrorCode[] = [
  'INVALID_ARGS',
  'FS_OUTSIDE_ROOT',
  'FS_BAD_PATH',
  'FS_SENSITIVE_DENIED',
  'FS_NOT_FOUND',
  'FS_EXISTS',
  'FS_NOT_TEXT',
  'FS_NOT_OBSERVED',
  'FS_STALE_VERSION',
  'FS_BUSY',
  'FS_TOO_LARGE',
  'PATCH_PARSE',
  'PATCH_NO_MATCH',
  'PATCH_DUPLICATE_TARGET',
  'JOB_NOT_FOUND',
  'JOB_LIMIT',
  'SPAWN_FAILED',
  'CONTAINMENT_FAILED',
  'RG_UNAVAILABLE',
  'GIT_FAILED',
  'BROWSER_NOT_RUNNING',
  'BROWSER_PIPE_FAILED',
  'BROWSER_PROFILE_LOCKED',
  'BROWSER_BLOCKED_URL',
  'NAV_TIMEOUT',
  'EVAL_ERROR',
  'REF_STALE',
  'WINDOW_NOT_FOUND',
  'E_SECURE_DESKTOP',
  'E_UIPI_ELEVATED',
  'FOCUS_STOLEN',
  'WINDOW_OCCLUDED',
  'E_INPUT_PARTIAL',
  'IMAGE_TOO_LARGE',
  'DESK_DPI_INVALID',
  'DESK_TIMEOUT',
  'DESK_CRASHED',
  'DESK_UNAVAILABLE',
  'DESK_PROTOCOL',
  'APPROVAL_REQUIRED',
  'APPROVAL_DENIED',
  'CALL_INTERRUPTED',
  'CALL_CANCELLED',
  'INTERNAL',
]

function toErrorCode(raw: string): ErrorCode {
  if (KNOWN_ERROR_CODES.includes(raw as ErrorCode)) {
    return raw as ErrorCode
  }
  return 'INTERNAL'
}

function hintForDeskError(code: ErrorCode): string | undefined {
  switch (code) {
    case 'E_SECURE_DESKTOP':
      return 'Unlock the desktop session or dismiss system auth prompts; headless or locked sessions without an interactive display cannot capture the screen.'
    case 'E_UIPI_ELEVATED':
      return 'Target window is elevated (admin); target a non-elevated window or run mcph elevated.'
    case 'WINDOW_NOT_FOUND':
      return 'Call look(action="windows") to list visible windows and verify hwnd/title_contains (minimized windows cannot be captured).'
    case 'REF_STALE':
      return 'Capture a fresh screenshot via look(action="screen" | "window") to obtain a current shot_id and element refs.'
    case 'FOCUS_STOLEN':
      return 'Foreground window changed before the action ran; refocus the target window or omit expected_hwnd.'
    case 'WINDOW_OCCLUDED':
      return 'If that window is a dialog of the same app, handle it first. Otherwise use uia_invoke / uia_set_value with a ref, which work on covered windows.'
    case 'DESK_UNAVAILABLE':
      return 'Ensure an interactive desktop session is active, permissions are granted, and the target window is not protected.'
    case 'DESK_TIMEOUT':
      return 'Retry with include_uia=false or target a specific window instead of the full desktop.'
    case 'DESK_CRASHED':
      return 'Retry the look/desktop command so the sidecar process respawns cleanly.'
    case 'INTERNAL':
      return 'Verify an interactive desktop session is available and retry.'
    default:
      return undefined
  }
}

/**
 * Manages the native desk.exe subprocess and provides type-safe IPC RPC methods.
 */
export class DesktopSidecar {
  private dataDir: string
  private requestTimeoutMs: number
  private nativeDir: string
  private adminPort?: number
  private exePathCache?: string
  private child?: ChildProcess
  private nextId = 1
  private pending = new Map<number, PendingRequest>()
  private readBuffer = Buffer.alloc(0)
  private stderrTail = ''
  private disposed = false

  constructor(options: DesktopSidecarOptions) {
    this.dataDir = options.dataDir
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000
    this.nativeDir = options.nativeDir ?? resolve(import.meta.dirname, '../../native/desk')
    this.adminPort = options.adminPort
  }

  getExePath(): string {
    if (this.exePathCache) {
      return this.exePathCache
    }
    if (!IS_WIN) {
      this.exePathCache = ensureNativeBinary('desk', [], { dataDir: this.dataDir })
      return this.exePathCache
    }
    const windir = process.env.WINDIR ?? 'C:\\Windows'
    const wpfDir = join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'WPF')

    const references = [
      '/r:System.Drawing.dll',
      '/r:System.Windows.Forms.dll',
      `/r:${join(wpfDir, 'UIAutomationClient.dll')}`,
      `/r:${join(wpfDir, 'UIAutomationTypes.dll')}`,
      `/r:${join(wpfDir, 'WindowsBase.dll')}`,
    ]

    const csFiles = [
      join(this.nativeDir, 'Protocol.cs'),
      join(this.nativeDir, 'Dpi.cs'),
      join(this.nativeDir, 'Capture.cs'),
      join(this.nativeDir, 'UiaSnapshot.cs'),
      join(this.nativeDir, 'Input.cs'),
      join(this.nativeDir, 'Program.cs'),
    ]

    for (const f of csFiles) {
      if (!existsSync(f)) {
        throw new HarnessError(`Native desk C# source file not found: ${f}`, 'FS_NOT_FOUND', {
          hint: 'Ensure native desk sources exist.',
        })
      }
    }

    this.exePathCache = ensureNativeBinary('desk', csFiles, {
      dataDir: this.dataDir,
      target: 'exe',
      references,
    })
    return this.exePathCache
  }

  private ensureStarted(): ChildProcess {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child
    }
    if (this.disposed) {
      throw new HarnessError('DesktopSidecar is disposed', 'DESK_UNAVAILABLE', {
        hint: 'Create a new DesktopSidecar instance before issuing desktop commands.',
      })
    }

    const exe = this.getExePath()
    const child = spawn(exe, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(this.adminPort
        ? { env: { ...process.env, MCPH_ADMIN_PORT: String(this.adminPort) } }
        : {}),
    })

    this.child = child
    this.readBuffer = Buffer.alloc(0)
    this.stderrTail = ''

    child.stdout?.on('data', (chunk: Buffer) => {
      this.handleStdoutData(chunk)
    })

    child.stdin?.on('error', () => {})
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      this.stderrTail = (this.stderrTail + text).slice(-4096)
      try {
        process.stderr.write(text)
      } catch {}
    })

    child.on('exit', (code, signal) => {
      this.handleCrash(
        `Process exited with code ${code}, signal ${signal}. Stderr: ${this.stderrTail}`,
      )
    })

    child.on('error', (err) => {
      this.handleCrash(`Process error: ${err.message}`)
    })

    return child
  }

  private handleCrash(reason: string): void {
    const err = new HarnessError(`Native desk process crashed: ${reason}`, 'DESK_CRASHED')
    for (const [, req] of this.pending) {
      clearTimeout(req.timer)
      req.reject(err)
    }
    this.pending.clear()
    this.child = undefined
  }

  private handleStdoutData(chunk: Buffer): void {
    this.readBuffer = Buffer.concat([this.readBuffer, chunk])
    while (this.readBuffer.length >= 4) {
      const len = this.readBuffer.readUInt32LE(0)
      if (len > 16 * 1024 * 1024) {
        try {
          this.child?.kill()
        } catch {}
        this.handleCrash(`Oversized frame from desk sidecar: ${len} bytes`)
        return
      }
      if (this.readBuffer.length < 4 + len) {
        break
      }
      const jsonBuf = this.readBuffer.subarray(4, 4 + len)
      this.readBuffer = this.readBuffer.subarray(4 + len)

      let parsed: unknown
      try {
        parsed = JSON.parse(jsonBuf.toString('utf8'))
      } catch (e) {
        this.handleCrash(
          `Malformed JSON from desk sidecar: ${e instanceof Error ? e.message : String(e)}`,
        )
        continue
      }

      const parsedObj = parsed as Record<string, unknown> | null
      const id = parsedObj?.id
      if (typeof id === 'number' && this.pending.has(id)) {
        const req = this.pending.get(id)
        if (req) {
          this.pending.delete(id)
          clearTimeout(req.timer)
          if (parsedObj?.ok === true) {
            req.resolve((parsedObj.result as Record<string, unknown>) ?? {})
          } else {
            const errObj = (parsedObj?.error as { code?: string; message?: string }) ?? {
              code: 'INTERNAL',
              message: 'Unknown error',
            }
            const code = toErrorCode(errObj.code ?? 'INTERNAL')
            const hint = hintForDeskError(code)
            req.reject(
              new HarnessError(errObj.message ?? 'Desk error', code, hint ? { hint } : undefined),
            )
          }
        }
      }
    }
  }

  private request(
    op: string,
    params: Record<string, unknown> = {},
    allowWhileDisposing = false,
  ): Promise<Record<string, unknown>> {
    if (this.disposed && !allowWhileDisposing) {
      return Promise.reject(
        new HarnessError('DesktopSidecar is disposed', 'DESK_UNAVAILABLE', {
          hint: 'Create a new DesktopSidecar instance before issuing desktop commands.',
        }),
      )
    }
    const child = this.ensureStarted()
    const id = this.nextId++

    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectPromise(
          new HarnessError(
            `Desktop sidecar request ${op} (id ${id}) timed out after ${this.requestTimeoutMs}ms`,
            'DESK_TIMEOUT',
            {
              hint: 'Retry with include_uia=false or target a specific window instead of the full screen.',
            },
          ),
        )
      }, this.requestTimeoutMs)

      this.pending.set(id, {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
      })

      const payload = Buffer.from(JSON.stringify({ id, op, params }), 'utf8')
      const lenBuf = Buffer.alloc(4)
      lenBuf.writeUInt32LE(payload.length, 0)

      try {
        child.stdin?.write(Buffer.concat([lenBuf, payload]))
      } catch (e) {
        this.pending.delete(id)
        clearTimeout(timer)
        rejectPromise(
          new HarnessError(
            `Failed to write to desk sidecar stdin: ${e instanceof Error ? e.message : String(e)}`,
            'SPAWN_FAILED',
          ),
        )
      }
    })
  }

  async ping(): Promise<{ pong: boolean; pid: number; dpiAware: boolean }> {
    const res = await this.request('ping')
    return {
      pong: res.pong === true,
      pid: typeof res.pid === 'number' ? res.pid : 0,
      dpiAware: res.dpiAware === true,
    }
  }

  async monitors(): Promise<{
    monitors: DesktopMonitorInfo[]
    virtualBounds: { x: number; y: number; width: number; height: number }
  }> {
    const res = await this.request('monitors')
    return {
      monitors: (Array.isArray(res.monitors) ? res.monitors : []) as DesktopMonitorInfo[],
      virtualBounds: (res.virtualBounds as {
        x: number
        y: number
        width: number
        height: number
      }) ?? {
        x: 0,
        y: 0,
        width: 0,
        height: 0,
      },
    }
  }

  async windows(includeMinimized = false): Promise<DesktopWindowInfo[]> {
    const res = await this.request('windows', { includeMinimized })
    return (Array.isArray(res.windows) ? res.windows : []) as DesktopWindowInfo[]
  }

  async capture(params: DesktopCaptureParams): Promise<DesktopCaptureResult> {
    const res = await this.request('capture', {
      action: params.action ?? 'screen',
      monitor: params.monitor,
      hwnd: params.hwnd,
      titleContains: params.titleContains,
      maxDim: params.maxDim,
      format: params.format ?? 'jpeg',
      includeUia: params.includeUia ?? true,
      query: params.query,
    })

    const imageBase64 = typeof res.imageBase64 === 'string' ? res.imageBase64 : ''
    const jpegBytes = Buffer.from(imageBase64, 'base64')
    const elements = (Array.isArray(res.elements) ? res.elements : []) as DesktopElementMark[]

    return {
      shotId: typeof res.shotId === 'string' ? res.shotId : '',
      width: typeof res.width === 'number' ? res.width : 0,
      height: typeof res.height === 'number' ? res.height : 0,
      scale: typeof res.scale === 'number' ? res.scale : 1,
      originX: typeof res.originX === 'number' ? res.originX : 0,
      originY: typeof res.originY === 'number' ? res.originY : 0,
      monitor: typeof res.monitor === 'number' ? res.monitor : 0,
      windowTitle: typeof res.windowTitle === 'string' ? res.windowTitle : '',
      hwnd: typeof res.hwnd === 'string' ? res.hwnd : '',
      elements,
      elementsTotal: typeof res.elementsTotal === 'number' ? res.elementsTotal : elements.length,
      mimeType: res.mimeType === 'image/png' ? 'image/png' : 'image/jpeg',
      imageBase64,
      jpegBytes,
      rawWidth: typeof res.rawWidth === 'number' ? res.rawWidth : 0,
      rawHeight: typeof res.rawHeight === 'number' ? res.rawHeight : 0,
      redactedCount: typeof res.redactedCount === 'number' ? res.redactedCount : 0,
      uiaTimedOut: typeof res.uiaTimedOut === 'boolean' ? res.uiaTimedOut : undefined,
    }
  }

  async input(params: DesktopInputParams): Promise<{
    ok: boolean
    action: string
    screenX?: number
    screenY?: number
    activated?: boolean
    dryRun?: boolean
    vks?: number[]
  }> {
    const res = await this.request('input', {
      action: params.action,
      shotId: params.shotId,
      ref: params.ref,
      x: params.x,
      y: params.y,
      toX: params.toX,
      toY: params.toY,
      text: params.text,
      keys: params.keys,
      deltaX: params.deltaX,
      deltaY: params.deltaY,
      expectedHwnd: params.expectedHwnd,
      dryRun: params.dryRun,
    })
    return {
      ok: res.ok === true,
      action: typeof res.action === 'string' ? res.action : params.action,
      screenX: typeof res.screenX === 'number' ? res.screenX : undefined,
      screenY: typeof res.screenY === 'number' ? res.screenY : undefined,
      activated: res.activated === true ? true : undefined,
      dryRun: res.dryRun === true ? true : undefined,
      vks: Array.isArray(res.vks)
        ? res.vks.filter((v): v is number => typeof v === 'number')
        : undefined,
    }
  }

  async uiaAction(params: DesktopUiaActionParams): Promise<{
    ok: boolean
    action: string
    ref: string
    state?: string
    performed?: string
    stillRunning?: boolean
  }> {
    const res = await this.request('uia_action', {
      action: params.action,
      shotId: params.shotId,
      ref: params.ref,
      value: params.value,
      expectedHwnd: params.expectedHwnd,
    })
    return {
      ok: res.ok === true,
      action: typeof res.action === 'string' ? res.action : params.action,
      ref: typeof res.ref === 'string' ? res.ref : params.ref,
      state: typeof res.state === 'string' ? res.state : undefined,
      performed: typeof res.actionResult === 'string' ? res.actionResult : undefined,
      stillRunning: res.stillRunning === true ? true : undefined,
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true

    if (this.child && !this.child.killed && this.child.exitCode === null) {
      const child = this.child
      let quitTimer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          this.request('quit', {}, true),
          new Promise((_, rej) => {
            quitTimer = setTimeout(() => rej(new Error('quit timeout')), 1000)
          }),
        ])
      } catch {
      } finally {
        if (quitTimer) clearTimeout(quitTimer)
      }
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill('SIGTERM')
        } catch {}
      }
      if (child.exitCode === null) {
        await new Promise<void>((resolveExit) => {
          const t = setTimeout(() => resolveExit(), 300)
          child.once('exit', () => {
            clearTimeout(t)
            resolveExit()
          })
        })
      }
    }

    const cancelErr = new HarnessError('DesktopSidecar disposed', 'CALL_CANCELLED')
    for (const [, req] of this.pending) {
      clearTimeout(req.timer)
      req.reject(cancelErr)
    }
    this.pending.clear()
    this.child = undefined
  }
}
