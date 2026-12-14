/**
 * Job manager and wrapped subprocess execution for mcph.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { ensureNativeBinary } from '../../native/build.ts'
import { HarnessError } from '../errors.ts'
import type { Logger } from '../log.ts'
import { collapseCarriageReturns, stripDangerousAnsi } from '../retention/ansi.ts'
import type { JobView } from '../types.ts'
import { type JobChannel, OutputRing } from './ring.ts'
import { childEnv, prepareShellCommand, type ShellKind } from './shell.ts'

export const MAX_JOBS_PER_SESSION = 16
export const MAX_JOBS_TOTAL = 32
export const MAX_SETTLED_JOBS = 64
export const LIVE_RING_BYTES = 256 * 1024
export const SETTLED_RING_BYTES = 16 * 1024
export const MAX_SPILL_BYTES = 64 * 1024 * 1024

export interface JobMetrics {
  readonly totalProcesses: number
  readonly userMs: number
  readonly kernelMs: number
  readonly peakJobMemBytes: number
  readonly readBytes: number
  readonly writeBytes: number
  /** Processes the command left behind, ended with the job (Windows only). */
  readonly leftRunning?: readonly string[]
}

export interface JobManagerOptions {
  readonly dataDir: string
  readonly jobwrapPath?: string
  readonly pwshPath?: string
  readonly memMb?: number
  readonly maxProcs?: number
  readonly logger?: Logger
}

export interface StartJobOptions {
  readonly sessionId: string
  readonly familyId?: string
  readonly shell: ShellKind
  readonly command: string
  readonly cwd: string
  readonly stdin?: string
  readonly keepStdin?: boolean
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly timeoutMs?: number
  /** A server or app meant to keep running, rather than a command expected to finish. */
  readonly daemon?: boolean
}

export interface JobPollResult {
  readonly view: JobView
  readonly text: string
  readonly nextOffset: number
  readonly lossy: boolean
  readonly spillPath?: string
  readonly metrics?: JobMetrics
}

interface InternalJob {
  readonly jobId: string
  readonly sessionId: string
  readonly familyId?: string
  readonly shell: ShellKind
  readonly commandPreview: string
  readonly cwd: string
  readonly daemon: boolean
  status: 'running' | 'exited' | 'killed' | 'timeout' | 'lost'
  stopRequested: 'killed' | 'timeout' | null
  exitCode: number | null
  readonly startedAt: number
  endedAt: number | null
  readonly ring: OutputRing
  modelCursor: number
  readonly spillPath: string
  spillFd: number | null
  spillBytes: number
  readonly metricsPath: string
  metrics?: JobMetrics
  child: ChildProcess
  stdinOpen: boolean
  settled: boolean
  timeoutTimer?: NodeJS.Timeout
  readonly settleWaiters: Set<(view: JobView) => void>
}

/**
 * Slice a UTF-8 buffer from the start up to `maxBytes` without splitting a code point.
 */
function utf8Head(text: string, maxBytes: number): { text: string; bytes: number } {
  const raw = Buffer.from(text, 'utf8')
  if (raw.length <= maxBytes) {
    return { text, bytes: raw.length }
  }
  let end = maxBytes
  while (end > 0 && ((raw[end] as number) & 0xc0) === 0x80) {
    end -= 1
  }
  const head = raw.subarray(0, end)
  return { text: head.toString('utf8'), bytes: head.length }
}

/**
 * Drop the first `skipBytes` UTF-8 bytes from `text`, advancing past continuation bytes.
 */
function utf8SliceFrom(text: string, skipBytes: number): { text: string; skippedBytes: number } {
  if (skipBytes <= 0) {
    return { text, skippedBytes: 0 }
  }
  const raw = Buffer.from(text, 'utf8')
  if (skipBytes >= raw.length) {
    return { text: '', skippedBytes: raw.length }
  }
  let start = skipBytes
  while (start < raw.length && ((raw[start] as number) & 0xc0) === 0x80) {
    start += 1
  }
  return { text: raw.subarray(start).toString('utf8'), skippedBytes: start }
}

/**
 * Manages wrapped child jobs, live/settled output rings, and bounded spill files.
 */
export class JobManager {
  private readonly dataDir: string
  private readonly jobwrapPath?: string
  private readonly pwshPath?: string
  private readonly memMb?: number
  private readonly maxProcs?: number
  private readonly logger?: Logger
  private resolvedJobwrapPath?: string
  private readonly jobs = new Map<string, InternalJob>()

  constructor(options: JobManagerOptions) {
    this.dataDir = options.dataDir
    this.jobwrapPath = options.jobwrapPath
    this.pwshPath = options.pwshPath
    this.memMb = options.memMb
    this.maxProcs = options.maxProcs
    this.logger = options.logger
  }

  /** True while a command that is expected to finish is still running. */
  hasUnfinishedCommand(): boolean {
    for (const j of this.jobs.values()) if (!j.settled && !j.daemon) return true
    return false
  }

  getJobwrapPath(): string {
    if (this.resolvedJobwrapPath) return this.resolvedJobwrapPath
    if (this.jobwrapPath) {
      this.resolvedJobwrapPath = this.jobwrapPath
      return this.resolvedJobwrapPath
    }
    const csPath = resolve(import.meta.dirname, '../../native/jobwrap.cs')
    this.resolvedJobwrapPath = ensureNativeBinary('jobwrap', [csPath], { dataDir: this.dataDir })
    return this.resolvedJobwrapPath
  }

  private makeJobView(j: InternalJob): JobView {
    return {
      jobId: j.jobId,
      sessionId: j.sessionId,
      shell: j.shell,
      commandPreview: j.commandPreview,
      cwd: j.cwd,
      status: j.status,
      exitCode: j.exitCode,
      startedAt: j.startedAt,
      endedAt: j.endedAt,
      totalBytes: j.ring.total,
      modelCursor: j.modelCursor,
    }
  }

  private evictSettledJobs(): void {
    const settledList: InternalJob[] = []
    for (const j of this.jobs.values()) {
      if (j.settled) {
        settledList.push(j)
      }
    }
    if (settledList.length <= MAX_SETTLED_JOBS) return
    settledList.sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt))
    const toRemove = settledList.length - MAX_SETTLED_JOBS
    for (let i = 0; i < toRemove; i++) {
      const j = settledList[i]
      if (j) {
        this.jobs.delete(j.jobId)
      }
    }
  }

  /**
   * Spawn a shell command inside `jobwrap.exe` and track its output and lifecycle.
   */
  startJob(opts: StartJobOptions): JobView {
    const jobwrapExe = this.getJobwrapPath()

    let runningTotal = 0
    let runningSession = 0
    for (const j of this.jobs.values()) {
      if (!j.settled) {
        runningTotal += 1
        if (j.sessionId === opts.sessionId) {
          runningSession += 1
        }
      }
    }

    if (runningSession >= MAX_JOBS_PER_SESSION) {
      throw new HarnessError(`Session job limit reached (${MAX_JOBS_PER_SESSION})`, 'JOB_LIMIT', {
        hint: 'Wait for or kill existing jobs in this session before starting new ones.',
      })
    }
    if (runningTotal >= MAX_JOBS_TOTAL) {
      throw new HarnessError(`Total job limit reached (${MAX_JOBS_TOTAL})`, 'JOB_LIMIT', {
        hint: 'Wait for or kill existing jobs across sessions before starting new ones.',
      })
    }

    const spillDir = join(this.dataDir, 'spill')
    mkdirSync(spillDir, { recursive: true })

    const jobId = `job_${randomUUID().replaceAll('-', '').slice(0, 12)}`
    const spillPath = join(spillDir, `${jobId}.log`)
    const metricsPath = join(spillDir, `${jobId}.metrics.json`)

    let spillFd: number | null = null
    let prepared: ReturnType<typeof prepareShellCommand> | undefined

    try {
      spillFd = openSync(spillPath, 'w')
      prepared = prepareShellCommand(opts.shell, opts.command, {
        pwshPath: this.pwshPath,
        tempDir: spillDir,
      })
    } catch (err) {
      if (spillFd !== null) {
        try {
          closeSync(spillFd)
        } catch {}
      }
      prepared?.cleanup?.()
      const msg = err instanceof Error ? err.message : String(err)
      throw new HarnessError(`Failed to prepare job: ${msg}`, 'SPAWN_FAILED', { cause: err })
    }

    const jobwrapArgs: string[] = []
    if (this.memMb !== undefined) {
      jobwrapArgs.push(`--mem-mb=${this.memMb}`)
    }
    if (this.maxProcs !== undefined) {
      jobwrapArgs.push(`--max-procs=${this.maxProcs}`)
    }
    jobwrapArgs.push(`--metrics-file=${metricsPath}`)
    jobwrapArgs.push(`--cmd-b64=${Buffer.from(prepared.rawCmdLine, 'utf8').toString('base64')}`)

    let child: ChildProcess
    try {
      child = spawn(jobwrapExe, jobwrapArgs, {
        cwd: opts.cwd,
        env: childEnv(opts.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      if (spillFd !== null) {
        try {
          closeSync(spillFd)
        } catch {}
      }
      prepared.cleanup?.()
      const msg = err instanceof Error ? err.message : String(err)
      throw new HarnessError(`Failed to spawn jobwrap process: ${msg}`, 'SPAWN_FAILED', {
        cause: err,
      })
    }

    const job: InternalJob = {
      jobId,
      sessionId: opts.sessionId,
      familyId: opts.familyId,
      shell: opts.shell,
      commandPreview: opts.command.length > 120 ? `${opts.command.slice(0, 117)}...` : opts.command,
      cwd: opts.cwd,
      daemon: opts.daemon === true,
      status: 'running',
      stopRequested: null,
      exitCode: null,
      startedAt: Date.now(),
      endedAt: null,
      ring: new OutputRing(),
      modelCursor: 0,
      spillPath,
      spillFd,
      spillBytes: 0,
      metricsPath,
      child,
      stdinOpen: opts.keepStdin === true,
      settled: false,
      settleWaiters: new Set(),
    }

    this.jobs.set(jobId, job)
    this.logger?.info('job_started', {
      jobId,
      sessionId: opts.sessionId,
      command: job.commandPreview,
    })

    if (child.stdin) {
      child.stdin.on('error', () => {})
      try {
        if (opts.stdin !== undefined && opts.stdin.length > 0) {
          child.stdin.write(opts.stdin)
        }
        if (opts.keepStdin !== true) {
          child.stdin.end()
        }
      } catch {
        try {
          child.stdin.end()
        } catch {}
        job.stdinOpen = false
      }
    }

    const appendDecoded = (text: string, channel: JobChannel): void => {
      if (text.length === 0) return
      job.ring.append(text, { channel }, LIVE_RING_BYTES)
      if (job.spillFd !== null && job.spillBytes < MAX_SPILL_BYTES) {
        const buf = Buffer.from(text, 'utf8')
        const remaining = MAX_SPILL_BYTES - job.spillBytes
        let end = Math.min(buf.length, remaining)
        if (end < buf.length && end > 0) {
          let i = end - 1
          while (i > 0 && end - i < 4 && ((buf[i] as number) & 0xc0) === 0x80) i--
          const lead = buf[i] as number
          const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1
          if (need > end - i) end = i
        }
        const toWrite = buf.subarray(0, end)
        if (toWrite.length > 0) {
          try {
            writeSync(job.spillFd, toWrite)
            job.spillBytes += toWrite.length
          } catch {}
        }
      }
    }

    const attachStream = (stream: NodeJS.ReadableStream | null, channel: JobChannel): void => {
      if (!stream) return
      const decoder = new TextDecoder('utf-8', { fatal: false })
      let trailingCr = false
      const preserveLeadingCr = (raw: string, collapsed: string): string => {
        if (
          raw.startsWith('\r') &&
          !raw.startsWith('\r\n') &&
          collapsed.length > 0 &&
          !collapsed.startsWith('\r') &&
          !collapsed.startsWith('\n')
        ) {
          return `\r${collapsed}`
        }
        return collapsed
      }
      stream.on('data', (chunk: Buffer) => {
        let text = decoder.decode(chunk, { stream: true })
        if (trailingCr) {
          text = `\r${text}`
          trailingCr = false
        }
        if (text.endsWith('\r')) {
          trailingCr = true
          text = text.slice(0, -1)
        }
        const collapsed = preserveLeadingCr(text, collapseCarriageReturns(text))
        appendDecoded(collapsed, channel)
      })
      stream.on('end', () => {
        let text = decoder.decode()
        if (trailingCr) {
          text = `\r${text}`
          trailingCr = false
        }
        const collapsed = preserveLeadingCr(text, collapseCarriageReturns(text))
        appendDecoded(collapsed, channel)
      })
    }

    attachStream(child.stdout, 'stdout')
    attachStream(child.stderr, 'stderr')

    const finalizeJob = (finalStatus: InternalJob['status'], exitCode: number | null): void => {
      if (job.settled) return
      job.settled = true
      job.endedAt = Date.now()
      job.exitCode = exitCode
      job.status = job.stopRequested ?? finalStatus

      if (job.stdinOpen && job.child.stdin) {
        try {
          job.child.stdin.end()
        } catch {}
        job.stdinOpen = false
      }

      if (job.spillFd !== null) {
        try {
          closeSync(job.spillFd)
        } catch {}
        job.spillFd = null
      }

      try {
        prepared.cleanup?.()
      } catch {}

      if (job.timeoutTimer) {
        clearTimeout(job.timeoutTimer)
        job.timeoutTimer = undefined
      }

      try {
        if (existsSync(job.metricsPath)) {
          const rawMetrics = readFileSync(job.metricsPath, 'utf8')
          job.metrics = JSON.parse(rawMetrics) as JobMetrics
          unlinkSync(job.metricsPath)
        }
      } catch {}

      const keep = Math.max(SETTLED_RING_BYTES, job.ring.total - job.modelCursor)
      job.ring.trim(keep)

      const view = this.makeJobView(job)
      for (const waiter of job.settleWaiters) {
        waiter(view)
      }
      job.settleWaiters.clear()

      this.logger?.info('job_settled', { jobId, status: job.status, exitCode: job.exitCode })
      this.evictSettledJobs()
    }

    child.on('error', (err) => {
      this.logger?.error('job_error', { jobId, error: err.message })
      if (child.pid === undefined) {
        finalizeJob('lost', -1)
      }
    })

    child.on('close', (code) => {
      finalizeJob('exited', code !== null ? code : -1)
    })

    if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
      job.timeoutTimer = setTimeout(() => {
        if (!job.settled && job.status === 'running') {
          job.stopRequested = 'timeout'
          try {
            child.kill()
          } catch {}
        }
      }, opts.timeoutMs)
    }

    return this.makeJobView(job)
  }

  private canAccessJob(job: InternalJob, sessionId?: string, familyId?: string): boolean {
    if (sessionId === undefined) return true
    if (job.sessionId === sessionId) return true
    if (familyId !== undefined && job.familyId === familyId) return true
    return false
  }

  /**
   * Write UTF-8 input to a running job's open stdin pipe.
   */
  writeStdin(
    jobId: string,
    data: string,
    sessionId?: string,
    familyId?: string,
  ): { readonly writtenBytes: number } {
    const job = this.jobs.get(jobId)
    if (!job) {
      throw new HarnessError(`Job not found: ${jobId}`, 'JOB_NOT_FOUND')
    }
    if (!this.canAccessJob(job, sessionId, familyId)) {
      throw new HarnessError('Access denied to job', 'APPROVAL_DENIED')
    }
    if (job.settled) {
      throw new HarnessError(
        `Job ${jobId} has already settled (status: ${job.status}, exitCode: ${job.exitCode})`,
        'INVALID_ARGS',
        {
          hint: 'Inspect output with exec(action="poll", job_id="...") or start a new job with keep_stdin: true.',
        },
      )
    }
    if (
      !job.stdinOpen ||
      !job.child.stdin ||
      job.child.stdin.destroyed ||
      job.child.stdin.writableEnded
    ) {
      throw new HarnessError(`Job ${jobId} does not have an open stdin pipe`, 'INVALID_ARGS', {
        hint: 'Start the job with keep_stdin: true or daemon: true to send interactive stdin.',
      })
    }
    const buf = Buffer.from(data, 'utf8')
    job.child.stdin.write(buf)
    return { writtenBytes: buf.byteLength }
  }

  /**
   * Wait up to `waitMs` (or until `signal` aborts) for a job to settle.
   */
  async wait(
    jobId: string,
    waitMs: number,
    signal?: AbortSignal,
    sessionId?: string,
    familyId?: string,
  ): Promise<JobView> {
    const job = this.jobs.get(jobId)
    if (!job || !this.canAccessJob(job, sessionId, familyId)) {
      throw new HarnessError(`Job not found: ${jobId}`, 'JOB_NOT_FOUND')
    }
    if (job.settled || waitMs <= 0 || signal?.aborted) {
      return this.makeJobView(job)
    }

    return new Promise<JobView>((resolvePromise) => {
      let done = false

      const finish = (view: JobView): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        job.settleWaiters.delete(onSettle)
        signal?.removeEventListener('abort', onAbort)
        resolvePromise(view)
      }

      const onSettle = (view: JobView): void => {
        finish(view)
      }

      const onAbort = (): void => {
        finish(this.makeJobView(job))
      }

      const timer = setTimeout(() => {
        finish(this.makeJobView(job))
      }, waitMs)

      job.settleWaiters.add(onSettle)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /**
   * Read buffered output from `offset` (defaulting to the model cursor) up to `maxBytes`.
   */
  poll(
    jobId: string,
    offset?: number,
    maxBytes?: number,
    sessionId?: string,
    familyId?: string,
  ): JobPollResult {
    const job = this.jobs.get(jobId)
    if (!job || !this.canAccessJob(job, sessionId, familyId)) {
      throw new HarnessError(`Job not found: ${jobId}`, 'JOB_NOT_FOUND')
    }

    const requestedFrom = offset ?? job.modelCursor
    const from = Math.min(Math.max(0, requestedFrom), job.ring.total)
    const readRes = job.ring.readFrom(from)

    let rawAccum = ''
    let startOffset = from
    let rawBytesConsumed = 0
    let hasLossy = readRes.lossy

    for (const chunk of readRes.chunks) {
      let piece = chunk.text
      let pieceStart = chunk.at
      if (pieceStart < from) {
        const requestedSkip = from - pieceStart
        const sliced = utf8SliceFrom(piece, requestedSkip)
        if (sliced.skippedBytes > requestedSkip) {
          hasLossy = true
        }
        piece = sliced.text
        pieceStart += sliced.skippedBytes
      }
      if (piece.length === 0) continue

      if (rawAccum.length === 0) {
        startOffset = pieceStart
      }

      if (maxBytes !== undefined && maxBytes > 0) {
        const hasStandaloneCr = piece.includes('\r') || rawAccum.includes('\r')
        if (!hasStandaloneCr) {
          const remaining = maxBytes - rawBytesConsumed
          if (remaining <= 0) break
          const head = utf8Head(piece, remaining)
          rawAccum += head.text
          rawBytesConsumed += head.bytes
          if (head.bytes < Buffer.byteLength(piece, 'utf8') || rawBytesConsumed >= maxBytes) {
            break
          }
        } else {
          rawAccum += piece
          rawBytesConsumed += Buffer.byteLength(piece, 'utf8')
          const sanitizedLen = Buffer.byteLength(
            collapseCarriageReturns(stripDangerousAnsi(rawAccum)),
            'utf8',
          )
          if (
            sanitizedLen >= maxBytes ||
            rawBytesConsumed >= Math.max(maxBytes * 16, LIVE_RING_BYTES)
          ) {
            break
          }
        }
      } else {
        rawAccum += piece
        rawBytesConsumed += Buffer.byteLength(piece, 'utf8')
      }
    }

    const nextOffset =
      readRes.chunks.length === 0
        ? Math.min(Math.max(from, job.ring.earliest), job.ring.total)
        : startOffset + rawBytesConsumed

    if (offset === undefined || nextOffset > job.modelCursor) {
      job.modelCursor = Math.min(Math.max(0, nextOffset), job.ring.total)
    }

    if (job.settled && job.modelCursor >= job.ring.total) {
      job.ring.trim(SETTLED_RING_BYTES)
    }

    let sanitized = collapseCarriageReturns(stripDangerousAnsi(rawAccum))
    if (maxBytes !== undefined && maxBytes > 0) {
      const head = utf8Head(sanitized, maxBytes)
      sanitized = head.text
    }

    return {
      view: this.makeJobView(job),
      text: sanitized,
      nextOffset,
      lossy: hasLossy,
      ...(job.spillBytes > 0 ? { spillPath: job.spillPath } : {}),
      ...(job.metrics ? { metrics: job.metrics } : {}),
    }
  }

  /**
   * Terminate a running job and its wrapped Windows Job Object process tree.
   */
  async kill(jobId: string, sessionId?: string, familyId?: string): Promise<JobView> {
    const job = this.jobs.get(jobId)
    if (!job || !this.canAccessJob(job, sessionId, familyId)) {
      throw new HarnessError(`Job not found: ${jobId}`, 'JOB_NOT_FOUND')
    }

    if (!job.settled) {
      job.stopRequested = 'killed'
      try {
        job.child.kill()
      } catch {}
      await this.wait(jobId, 3000, undefined, sessionId, familyId)
    }

    return this.makeJobView(job)
  }

  /**
   * Get metrics for a job if available.
   */
  getMetrics(jobId: string, sessionId?: string, familyId?: string): JobMetrics | undefined {
    const job = this.jobs.get(jobId)
    if (!job || !this.canAccessJob(job, sessionId, familyId)) {
      throw new HarnessError(`Job not found: ${jobId}`, 'JOB_NOT_FOUND')
    }
    return job.metrics
  }

  /**
   * List job snapshots, optionally filtered to a session or OAuth family.
   */
  list(sessionId?: string, familyId?: string): readonly JobView[] {
    const views: JobView[] = []
    for (const job of this.jobs.values()) {
      if (this.canAccessJob(job, sessionId, familyId)) {
        views.push(this.makeJobView(job))
      }
    }
    return views
  }

  /**
   * Terminate all active jobs cleanly during shutdown.
   */
  async dispose(): Promise<void> {
    const promises: Promise<JobView>[] = []
    for (const job of this.jobs.values()) {
      if (!job.settled) {
        promises.push(this.kill(job.jobId, job.sessionId))
      }
    }
    await Promise.all(promises)
  }
}
