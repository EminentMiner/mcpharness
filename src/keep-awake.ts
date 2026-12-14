/**
 * Optional wake lock: while a model is working, the PC does not idle into sleep (Modern Standby
 * freezes mcph, and the client sees a ~20 s hang and then a 502). Opt in with `"keepAwake": true`.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { IS_MAC, IS_WIN } from './platform.ts'

const IDLE_RELEASE_MS = 10 * 60_000
const CHECK_INTERVAL_MS = 30_000

export interface KeepAwakeOptions {
  /** Path of jobwrap.exe, which holds the Windows request (`--keep-awake`). */
  readonly jobwrapPath: () => string
  /** True while a command that is meant to finish is still running (servers do not count). */
  readonly isWorking: () => boolean
  readonly idleMs?: number
  readonly checkMs?: number
}

/** Each helper holds the lock until its stdin closes, so the lock can never outlive mcph. */
function helperCommand(jobwrapPath: () => string): readonly [string, readonly string[]] {
  if (IS_WIN) return [jobwrapPath(), ['--keep-awake']]
  if (IS_MAC) return ['/usr/bin/caffeinate', ['-i', '/bin/cat']]
  return [
    'systemd-inhibit',
    ['--what=idle:sleep', '--who=mcph', '--why=An agent is working', '/bin/cat'],
  ]
}

export class KeepAwake {
  private readonly options: KeepAwakeOptions
  private helper: ChildProcess | undefined
  private lastActivity = 0
  private timer: NodeJS.Timeout | undefined

  constructor(options: KeepAwakeOptions) {
    this.options = options
  }

  get held(): boolean {
    return this.helper !== undefined
  }

  /** Call on every tool call: takes the lock, or keeps it for another idle period. */
  touch(): void {
    this.lastActivity = Date.now()
    if (this.helper) return
    const [file, args] = helperCommand(this.options.jobwrapPath)
    const helper = spawn(file, [...args], {
      stdio: ['pipe', 'ignore', 'inherit'],
      windowsHide: true,
    })
    const lost = (why: string): void => {
      if (this.helper !== helper) return
      this.release()
      console.error(`keepAwake: the PC may sleep during work (${file}: ${why})`)
    }
    helper.on('error', (err) => lost(err.message))
    helper.on('exit', (code) => lost(`exited with code ${code}`))
    helper.stdin?.on('error', () => {})
    helper.unref()
    this.helper = helper
    this.timer = setInterval(() => {
      const idleMs = this.options.idleMs ?? IDLE_RELEASE_MS
      if (Date.now() - this.lastActivity > idleMs && !this.options.isWorking()) this.release()
    }, this.options.checkMs ?? CHECK_INTERVAL_MS)
    this.timer.unref()
  }

  release(): void {
    const helper = this.helper
    this.helper = undefined
    clearInterval(this.timer)
    helper?.stdin?.end()
  }
}
