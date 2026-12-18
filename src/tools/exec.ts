/**
 * MCP Tool definition for executing shell commands and managing background jobs.
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { HarnessError } from '../errors.ts'
import { resolveInRoots } from '../fs/paths.ts'
import type { JobManager, JobMetrics } from '../jobs/jobs.ts'
import { defaultShell, isBlockedCallerEnvKey, type ShellKind } from '../jobs/shell.ts'
import { firstExisting, IS_MAC, IS_WIN } from '../platform.ts'
import {
  captureWorkspaceSnapshot,
  diffSnapshots,
  type SnapshotDiff,
} from '../policy/consequences.ts'
import { collapseCarriageReturns, stripDangerousAnsi } from '../retention/ansi.ts'
import {
  fitToBudget,
  headTailExcerpt,
  NOTICE_RESERVE_BYTES,
  TOOL_RESULT_BUDGET_BYTES,
} from '../retention/budget.ts'
import { compactExecOutput } from '../retention/compact.ts'
import type { McphConfig, ToolContext, ToolDefinition, ToolResult } from '../types.ts'

const execFileAsync = promisify(execFile)

/** Model-facing text per exec response; leaves 1 KB for the status header. */
const PAGE_BYTES = TOOL_RESULT_BUDGET_BYTES - 1024

/** At least 4 bytes, so a page always fits one UTF-8 character and the cursor advances. */
function clampPageBytes(raw: number | undefined): number {
  return Math.max(4, Math.min(raw ?? PAGE_BYTES, PAGE_BYTES))
}

/**
 * Keep head and tail of an over-budget output; the middle is named by spill path
 * so the model can page the full raw output with from_spill polls.
 * `lossy`: the live buffer already dropped the start, so the "head" is not the first line.
 */
function shapeOutput(
  text: string,
  bodyBytes: number,
  jobId: string,
  spillPath?: string,
  lossy = false,
): string {
  const where = spillPath
    ? ` Full raw output: ${spillPath}. Page it with exec action=poll job_id=${jobId} from_spill=true offset=<nextOffset from the previous page>.`
    : ''
  const dropped = lossy ? `...[earlier output scrolled out of the live buffer.${where}]...\n` : ''
  const excerpt = headTailExcerpt(text, bodyBytes)
  if (excerpt.omittedBytes === 0) return `${dropped}${text}`
  return `${dropped}${excerpt.head}\n...[${excerpt.omittedBytes} bytes omitted from the middle.${where}]...\n${excerpt.tail}`
}

/** Read one page of the raw spill file at a byte offset, without splitting a UTF-8 sequence. */
function readSpillPage(
  path: string,
  offset: number,
  maxBytes: number,
): { readonly text: string; readonly nextOffset: number; readonly totalBytes: number } {
  const cappedBytes = Math.max(4, maxBytes)
  const totalBytes = statSync(path).size
  const start = Math.min(offset, totalBytes)
  const want = Math.min(cappedBytes, totalBytes - start)
  if (want === 0) return { text: '', nextOffset: start, totalBytes }
  const buf = Buffer.alloc(want)
  const fd = openSync(path, 'r')
  try {
    readSync(fd, buf, 0, want, start)
  } finally {
    closeSync(fd)
  }
  let end = want
  if (end < totalBytes - start) {
    let i = end - 1
    while (i > 0 && end - i < 4 && ((buf[i] as number) & 0xc0) === 0x80) i--
    const lead = buf[i] as number
    const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1
    if (need > end - i) end = i
  }
  const text = collapseCarriageReturns(stripDangerousAnsi(buf.subarray(0, end).toString('utf8')))
  return { text, nextOffset: start + end, totalBytes }
}

function formatConsequencesTrailer(metrics: JobMetrics | undefined, files: SnapshotDiff): string {
  const hasFileChanges =
    files.created.length > 0 || files.modified.length > 0 || files.deleted.length > 0
  const fileDelta =
    files.truncated && !hasFileChanges
      ? ''
      : `files: +${files.created.length} ~${files.modified.length} -${files.deleted.length}`
  if (!metrics && process.platform !== 'win32') {
    return fileDelta ? `[consequences] ${fileDelta}` : ''
  }
  const procs = metrics?.totalProcesses ?? 0
  const cpuMs = metrics ? Math.round(metrics.userMs + metrics.kernelMs) : 0
  const peakMb = metrics ? (metrics.peakJobMemBytes / (1024 * 1024)).toFixed(1) : '0.0'
  const ioWriteKb = metrics ? Math.round(metrics.writeBytes / 1024) : 0
  return `[consequences] procs=${procs} · cpu=${cpuMs}ms · peak_mem=${peakMb}MB · io_w=${ioWriteKb}KB${fileDelta ? ` · ${fileDelta}` : ''}`
}

function parseShellArg(raw: unknown): ShellKind {
  if (raw === undefined) return defaultShell()
  if (raw === 'powershell' || raw === 'cmd' || raw === 'bash') return raw
  throw new HarnessError(`Invalid shell: ${String(raw)}`, 'INVALID_ARGS', {
    hint: "Shell must be 'powershell', 'cmd', or 'bash'.",
  })
}

function parseOptionalNumber(
  raw: unknown,
  name: string,
  min: number,
  max: number,
  integer = false,
): number | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < min || raw > max) {
    throw new HarnessError(`Invalid ${name}: expected number in [${min}, ${max}]`, 'INVALID_ARGS')
  }
  if (integer && !Number.isInteger(raw)) {
    throw new HarnessError(`Invalid ${name}: expected integer`, 'INVALID_ARGS')
  }
  return raw
}

/** Clamp a wait_s argument into [min, max]; non-numeric input still throws INVALID_ARGS. */
function parseWaitS(
  raw: unknown,
  min: number,
  max: number,
): { seconds: number | undefined; clamped: boolean } {
  if (raw === undefined) return { seconds: undefined, clamped: false }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new HarnessError('Invalid wait_s: expected a finite number', 'INVALID_ARGS')
  }
  const seconds = Math.min(max, Math.max(min, raw))
  return { seconds, clamped: seconds !== raw }
}

function waitClampNote(wait: { seconds: number | undefined; clamped: boolean }): string {
  return wait.clamped ? ` (wait_s clamped to ${wait.seconds})` : ''
}

/**
 * Create the `exec` tool wired to the shared `JobManager` and configured workspace roots.
 */
/**
 * PowerShell string literal for an arbitrary value. The value is base64-encoded so no
 * quote character (ASCII or typographic U+2018/2019/201A/201B) can terminate the literal.
 */
export function psStringLiteral(value: string): string {
  const b64 = Buffer.from(value, 'utf8').toString('base64')
  return `[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))`
}

/** Pure: the elevated launcher; the script path travels in env, never in the -Command text. */
export function buildElevationLauncher(ps1Path: string): {
  args: string[]
  env: Record<string, string>
} {
  return {
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',$env:MCPH_ELEV_PS1) -Verb RunAs -WindowStyle Hidden -Wait`,
    ],
    env: { MCPH_ELEV_PS1: ps1Path },
  }
}

/** POSIX single-quoted shell word. */
export function shQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * macOS elevation: runs the script file (argv[0]) in bash as root through the system administrator
 * password prompt. The exit code is appended so a failing command is still reported, not thrown.
 */
const POSIX_ELEVATE_JXA = `function run(argv) {
  const app = Application.currentApplication()
  app.includeStandardAdditions = true
  const q = "'" + argv[0].split("'").join("'\\\\''") + "'"
  return app.doShellScript('/bin/bash ' + q + ' 2>&1; echo "__MCPH_EXIT=$?"', {
    administratorPrivileges: true,
    alteringLineEndings: false,
  })
}`

/** Pure: builds the Linux PolicyKit (pkexec) invocation for an elevated bash script. */
export function buildLinuxElevateInvocation(
  shPath: string,
  pkexecPath = '/usr/bin/pkexec',
  bashPath = '/bin/bash',
): { readonly file: string; readonly args: readonly string[] } {
  return {
    file: pkexecPath,
    args: [
      bashPath,
      '-c',
      '"$1" "$2" 2>&1; printf "\\n__MCPH_EXIT=%d\\n" "$?"',
      '_',
      bashPath,
      shPath,
    ],
  }
}

/**
 * One-line hint for a failed command whose failure is a known shell pitfall, not a real error.
 * Adapted from Chat On Steroids `exec-hints.ts` (MIT). Empty when nothing applies.
 */
export function failureHint(
  shell: string,
  command: string,
  output: string,
  exitCode: number | null,
  platform: NodeJS.Platform = process.platform,
): string {
  if (exitCode === 0 || exitCode === null) return ''
  const program = /^\s*(?:&\s*)?["']?([\w.-]+)/.exec(command)?.[1]?.toLowerCase() ?? ''
  if (exitCode === 1 && /^(?:rg|rg\.exe|grep|findstr|git)$/.test(program) && output.trim() === '')
    return `Hint: exit 1 with no output from ${program} means no matches, not an error.`
  if (shell === 'bash') {
    if (
      /declare:\s*-A:\s*invalid option|mapfile:\s*command not found/i.test(output) ||
      (/bad substitution/i.test(output) && /\$\{[^}]*(?:,,|\^\^)/.test(command))
    ) {
      return 'Hint: macOS ships GNU bash 3.2 (no associative arrays, mapfile, or ${x,,}/${x^^}). Use POSIX sh constructs, awk/python/node, or install newer bash.'
    }
    if (platform === 'darwin' && /command not found/i.test(output)) {
      return 'Hint: command not found on macOS. Under LaunchAgent/non-login shells, Homebrew tools live in /opt/homebrew/bin or /usr/local/bin — check PATH or call the full path.'
    }
    return ''
  }
  if (shell !== 'powershell') return ''
  if (
    /os error 123|filename, directory name, or volume label syntax is incorrect/i.test(output) &&
    /[*?]/.test(command)
  )
    return "Hint: PowerShell does not expand * or ? for native programs. Use rg -g '*.ts' <dir>, or pass (Get-ChildItem *.ts).FullName."
  if (/is not a valid statement separator/i.test(output))
    return 'Hint: this PowerShell has no && / ||. Use `a; if ($?) { b }`, or shell="cmd".'
  if (
    /\\"/.test(command) &&
    /missing the terminator|Unexpected token|missing closing/i.test(output)
  )
    return 'Hint: PowerShell does not escape quotes with backslash. Pass the code through stdin instead: command "python -" or "node -" with stdin=<code>.'
  return ''
}

/** Status and output of one job. Shared by exec action=poll and the read-only code_query op=job. */
export async function pollJob(
  jobs: JobManager,
  dataDir: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const jobId = args.job_id
  if (typeof jobId !== 'string' || jobId.trim() === '') {
    throw new HarnessError(
      "Missing or invalid 'job_id' parameter for poll action",
      'INVALID_ARGS',
      { hint: 'Provide job_id for polling.' },
    )
  }
  const offset = parseOptionalNumber(args.offset, 'offset', 0, Number.MAX_SAFE_INTEGER, true)
  const maxBytes = clampPageBytes(parseOptionalNumber(args.max_bytes, 'max_bytes', 1, 262144, true))
  if (args.from_spill === true) {
    const visible = jobs.list(ctx.sessionId, ctx.familyId).some((j) => j.jobId === jobId)
    const spillPath = join(dataDir, 'spill', `${jobId}.log`)
    if (!visible || !existsSync(spillPath)) {
      throw new HarnessError(`No spill output for job: ${jobId}`, 'JOB_NOT_FOUND')
    }
    const page = readSpillPage(spillPath, offset ?? 0, maxBytes)
    return {
      content: [
        {
          type: 'text',
          text: `Job ${jobId} spill page: raw bytes ${Math.min(offset ?? 0, page.totalBytes)}-${page.nextOffset} of ${page.totalBytes} (next offset: ${page.nextOffset})\n\n${page.text}`,
        },
      ],
      structuredContent: {
        jobId,
        text: page.text,
        nextOffset: page.nextOffset,
        totalBytes: page.totalBytes,
        spillPath,
      },
    }
  }
  const waitArg = parseWaitS(args.wait_s, 0, 45)
  const waitS = waitArg.seconds
  if (waitS !== undefined && waitS > 0) {
    await jobs.wait(jobId, waitS * 1000, ctx.signal, ctx.sessionId, ctx.familyId)
  }
  const pollResult = jobs.poll(jobId, offset, maxBytes, ctx.sessionId, ctx.familyId)

  return {
    content: [
      {
        type: 'text',
        text: `Job ${pollResult.view.jobId} status: ${pollResult.view.status} (cursor: ${pollResult.nextOffset})${waitClampNote(waitArg)}\n\n${pollResult.text}`,
      },
    ],
    structuredContent: {
      job: pollResult.view,
      text: pollResult.text,
      nextOffset: pollResult.nextOffset,
      lossy: pollResult.lossy,
      ...(pollResult.spillPath ? { spillPath: pollResult.spillPath } : {}),
    },
  }
}

export function listJobs(jobs: JobManager, ctx: ToolContext): ToolResult {
  const list = jobs.list(ctx.sessionId, ctx.familyId)
  const summary = list
    .map((j) => `- [${j.jobId}] ${j.status} (${j.shell}) cwd=${j.cwd} cmd="${j.commandPreview}"`)
    .join('\n')

  return {
    content: [
      {
        type: 'text',
        text:
          list.length > 0
            ? `Active/recent jobs in session:\n${summary}`
            : 'No jobs found in session.',
      },
    ],
    structuredContent: { jobs: list },
  }
}

export function createExecTool(jobs: JobManager, config: McphConfig): ToolDefinition {
  return {
    name: 'exec',
    title: 'Execute Shell Command',
    description: IS_WIN
      ? 'Run shell commands (run), concurrent checks (checks), or manage background jobs (poll, stdin, kill, list). Default shell is PowerShell: inline code with nested quotes (python -c "...", node -e "...") gets mangled, so pass code through stdin instead: command "python -" or "node -" with stdin=<code>. To follow a background job, use code_query op=job (read-only).'
      : `Run shell commands (run), concurrent checks (checks), or manage background jobs (poll, stdin, kill, list). Default shell is bash (/bin/bash --noprofile --norc${IS_MAC ? '; note macOS ships GNU bash 3.2' : ''}). For multiline Python/Node code, pass it through stdin: command "python3 -" or "node -" with stdin=<code>. To follow a background job, use code_query op=job (read-only).`,
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['run', 'checks', 'poll', 'stdin', 'kill', 'list'],
          description: 'Operation to perform',
        },
        command: {
          type: 'string',
          description: 'Shell command to execute (required for action=run)',
        },
        commands: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: { type: 'string' },
          description: 'Commands to run concurrently for action=checks',
        },
        compact: {
          type: 'boolean',
          description: 'Hide passing stdout for action=checks (default true)',
        },
        shell: {
          type: 'string',
          enum: ['powershell', 'cmd', 'bash'],
          description: 'Target shell (default powershell on Windows, bash on macOS/Linux)',
        },
        cwd: {
          type: 'string',
          description: 'Working directory inside configured roots',
        },
        wait_s: {
          type: 'number',
          minimum: 0,
          description:
            'Seconds to wait in foreground before returning job_id (process stays alive in background; default 15s, or 5s when daemon=true). Per-action ceilings apply (poll waits at most 45s per call); larger values are clamped, not rejected.',
        },
        timeout_s: {
          type: 'number',
          minimum: 1,
          maximum: 3600,
          description:
            'Optional hard kill timeout in seconds (omit for long-running bots/servers; ignored when daemon=true)',
        },
        daemon: {
          type: 'boolean',
          description:
            'Set true for anything that must outlive the call: bots/servers (python main.py, dev servers) and GUI apps (a finished job ends its whole process tree, including windows it opened). Waits 5s for startup logs, then keeps running without timeout.',
        },
        keep_stdin: {
          type: 'boolean',
          description:
            'Keep stdin pipe open after spawn for interactive action=stdin writes (auto-enabled when daemon=true)',
        },
        elevated: {
          type: 'boolean',
          description:
            'Run command with administrator rights (Windows UAC prompt, macOS password prompt, Linux PolicyKit/pkexec prompt) after Plane B approval',
        },
        stdin: {
          type: 'string',
          description: 'Optional UTF-8 stdin text (for run or action=stdin)',
        },
        env: {
          type: 'string',
          description: 'Optional KEY=VALUE lines of environment overrides',
        },
        job_id: {
          type: 'string',
          description: 'Job ID for poll, stdin, or kill',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Byte offset to read from for poll',
        },
        from_spill: {
          type: 'boolean',
          description:
            'poll only: page the full raw output from the job spill file starting at offset (use when a run response named a spill path)',
        },
        max_bytes: {
          type: 'integer',
          minimum: 1,
          maximum: 262144,
          description: 'Maximum UTF-8 bytes to return (default and ceiling 23 KB)',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Execute Shell Command',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    async execute(args, ctx) {
      const action = args.action
      if (
        typeof action !== 'string' ||
        !['run', 'checks', 'poll', 'stdin', 'kill', 'list'].includes(action)
      ) {
        throw new HarnessError("Missing or invalid 'action' parameter", 'INVALID_ARGS', {
          hint: "Action must be one of 'run', 'checks', 'poll', 'stdin', 'kill', 'list'.",
        })
      }

      if (action === 'checks') {
        const rawCmds = args.commands
        if (!Array.isArray(rawCmds) || rawCmds.length === 0 || rawCmds.length > 8) {
          throw new HarnessError('checks requires 1 to 8 commands', 'INVALID_ARGS')
        }
        const commands = rawCmds.filter(
          (c): c is string => typeof c === 'string' && c.trim() !== '',
        )
        if (commands.length !== rawCmds.length) {
          throw new HarnessError('All commands in checks must be non-empty strings', 'INVALID_ARGS')
        }
        const shell = parseShellArg(args.shell)
        const compact = args.compact !== false
        const timeoutS = parseOptionalNumber(args.timeout_s, 'timeout_s', 1, 300) ?? 60
        const waitS = parseWaitS(args.wait_s, 1, 300).seconds ?? timeoutS
        const rawCwd = typeof args.cwd === 'string' && args.cwd.trim() !== '' ? args.cwd : ctx.cwd
        const realCwd = resolveInRoots(rawCwd, ctx.cwd, config.roots, true)

        const results = new Array<{
          readonly command: string
          readonly status: string
          readonly exitCode: number | null
          readonly durationMs: number
          readonly output: string
          readonly rawBytes?: number
        }>(commands.length)
        let nextIdx = 0
        const perCommandBody = Math.max(
          256,
          Math.floor((PAGE_BYTES - 512) / commands.length) - NOTICE_RESERVE_BYTES / 8,
        )
        const worker = async (): Promise<void> => {
          while (true) {
            const idx = nextIdx++
            if (idx >= commands.length) return
            const cmd = commands[idx] as string
            const t0 = Date.now()
            const jv = jobs.startJob({
              sessionId: ctx.sessionId,
              familyId: ctx.familyId,
              shell,
              command: cmd,
              cwd: realCwd,
              timeoutMs: timeoutS * 1000,
            })
            const settled = await jobs.wait(
              jv.jobId,
              waitS * 1000,
              ctx.signal,
              ctx.sessionId,
              ctx.familyId,
            )
            if (settled.status === 'running') {
              await jobs.kill(jv.jobId, ctx.sessionId, ctx.familyId)
            }
            const polled = jobs.poll(jv.jobId, 0, undefined, ctx.sessionId, ctx.familyId)
            const compacted =
              config.outputCompaction === 'on' ? compactExecOutput(polled.text) : undefined
            results[idx] = {
              command: cmd,
              status: polled.view.status,
              exitCode: polled.view.exitCode,
              durationMs: Date.now() - t0,
              output: shapeOutput(
                compacted ? compacted.text : polled.text,
                perCommandBody,
                jv.jobId,
                polled.spillPath,
                polled.lossy,
              ),
              rawBytes: Buffer.byteLength(polled.text, 'utf8'),
            }
          }
        }
        const concurrency = Math.min(4, commands.length)
        await Promise.all(Array.from({ length: concurrency }, () => worker()))

        const allPassed = results.every((r) => r.status === 'exited' && r.exitCode === 0)
        const totalRawBytes = results.reduce(
          (sum, r) => sum + (typeof r.rawBytes === 'number' ? r.rawBytes : 0),
          0,
        )
        const lines = results.map((r) => {
          const passed = r.status === 'exited' && r.exitCode === 0
          if (passed && compact) {
            return `PASS (${r.durationMs}ms): ${r.command}`
          }
          return `${passed ? 'PASS' : 'FAIL'} (exit=${r.exitCode}, ${r.durationMs}ms): ${r.command}\n${r.output}`
        })
        // A failing test is an answer, not a tool error: some clients drop the text of isError results.
        const failed = results.filter((r) => r.status !== 'exited' || r.exitCode !== 0).length
        const verdict = allPassed
          ? `All ${results.length} checks passed.`
          : `${failed} of ${results.length} checks FAILED.`
        return {
          content: [{ type: 'text', text: [verdict, ...lines].join('\n\n') }],
          structuredContent: {
            allPassed,
            results,
            ...(config.outputCompaction === 'on' ? { rawBytes: totalRawBytes } : {}),
          },
        }
      }

      if (action === 'run') {
        const command = args.command
        if (typeof command !== 'string' || command.trim() === '') {
          throw new HarnessError(
            "Missing or empty 'command' parameter for run action",
            'INVALID_ARGS',
            { hint: 'Provide a non-empty shell command string.' },
          )
        }

        const shell = parseShellArg(args.shell)
        const isDaemon = args.daemon === true
        const waitArg = parseWaitS(args.wait_s, 0, 600)
        const waitS = waitArg.seconds ?? (isDaemon ? 5 : 15)
        const timeoutS = isDaemon
          ? undefined
          : parseOptionalNumber(args.timeout_s, 'timeout_s', 1, 3600)
        const maxBytes = clampPageBytes(
          parseOptionalNumber(args.max_bytes, 'max_bytes', 1, 262144, true),
        )

        const env: Record<string, string> = {}
        if (args.env !== undefined) {
          if (typeof args.env !== 'string') {
            throw new HarnessError("'env' must be a KEY=VALUE string", 'INVALID_ARGS')
          }
          for (const line of args.env.split(/\r?\n/)) {
            const trimmedStart = line.trimStart()
            if (!trimmedStart.trim() || trimmedStart.startsWith('#')) continue
            const idx = line.indexOf('=')
            if (idx <= 0) {
              throw new HarnessError(
                `Invalid environment override line: ${line.trim()}`,
                'INVALID_ARGS',
                { hint: 'Environment overrides must be KEY=VALUE lines.' },
              )
            }
            const k = line.slice(0, idx).trim()
            const v = line.slice(idx + 1)
            if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(k)) {
              throw new HarnessError(`Invalid environment key: ${k}`, 'INVALID_ARGS')
            }
            if (isBlockedCallerEnvKey(k)) {
              throw new HarnessError(`Blocked environment variable key: ${k}`, 'INVALID_ARGS', {
                hint: 'Loader and shell hook variables (NODE_OPTIONS, LD_PRELOAD, BASH_ENV, etc.) are not allowed.',
              })
            }
            if (k.includes('\0') || v.includes('\0')) {
              throw new HarnessError(
                'Environment key or value cannot contain null bytes',
                'INVALID_ARGS',
              )
            }
            env[k] = v
          }
        }

        const stdin = typeof args.stdin === 'string' ? args.stdin : undefined

        const rawCwd = typeof args.cwd === 'string' && args.cwd.trim() !== '' ? args.cwd : ctx.cwd
        const realCwd = resolveInRoots(rawCwd, ctx.cwd, config.roots, true)
        if (!existsSync(realCwd) || !statSync(realCwd).isDirectory()) {
          throw new HarnessError(`Working directory not found: ${realCwd}`, 'FS_NOT_FOUND', {
            hint: 'Ensure cwd points to an existing directory.',
          })
        }

        if (args.elevated === true && process.platform !== 'win32') {
          const isMac = process.platform === 'darwin'
          const isLinux = process.platform === 'linux'
          if (!isMac && !isLinux) {
            throw new HarnessError(
              'Elevated command prompts are supported on Windows, macOS, and Linux only.',
              'INVALID_ARGS',
            )
          }
          const pkexecPath = isLinux ? firstExisting(['/usr/bin/pkexec', '/bin/pkexec']) : undefined
          if (isLinux && !pkexecPath) {
            throw new HarnessError(
              'Elevated command execution on Linux requires PolicyKit (pkexec).',
              'DESK_UNAVAILABLE',
              { hint: 'Install polkit / pkexec, or run without elevated=true.' },
            )
          }
          const spillDir = join(config.dataDir, 'spill')
          mkdirSync(spillDir, { recursive: true, mode: 0o700 })
          const shPath = join(spillDir, `elev-${randomUUID().replaceAll('-', '').slice(0, 12)}.sh`)
          const envExports = Object.entries(env)
            .map(([k, v]) => `export ${k}=${shQuote(v)}`)
            .join('\n')
          const scriptText = [
            ...(envExports ? [envExports] : []),
            `cd -- ${shQuote(realCwd)} || exit 1`,
            command,
            '',
          ].join('\n')
          const fd = openSync(shPath, 'wx', 0o600)
          try {
            writeSync(fd, Buffer.from(scriptText, 'utf8'))
          } finally {
            closeSync(fd)
          }
          try {
            const bashPath = firstExisting(['/bin/bash', '/usr/bin/bash']) ?? '/bin/bash'
            const inv = isLinux
              ? buildLinuxElevateInvocation(shPath, pkexecPath, bashPath)
              : {
                  file: '/usr/bin/osascript',
                  args: ['-l', 'JavaScript', '-e', POSIX_ELEVATE_JXA, shPath] as readonly string[],
                }
            const { stdout } = await execFileAsync(inv.file, [...inv.args], {
              timeout: (timeoutS ?? 120) * 1000,
              maxBuffer: 16 * 1024 * 1024,
            })
            const m = /\n?__MCPH_EXIT=(\d+)\s*$/.exec(stdout)
            const exitCode = m ? Number(m[1]) : 0
            const rawOutput = m ? stdout.slice(0, m.index) : stdout
            const cleaned = collapseCarriageReturns(stripDangerousAnsi(rawOutput))
            const output = shapeOutput(
              cleaned,
              Math.max(1024, maxBytes - NOTICE_RESERVE_BYTES),
              'elevated',
            )
            return {
              content: [
                {
                  type: 'text',
                  text: `Elevated command settled (exit code ${exitCode})\n\n${output}`,
                },
              ],
              structuredContent: { status: 'exited', exitCode, elevated: true, output },
            }
          } catch (err) {
            throw new HarnessError(
              `Elevated command was not run: ${err instanceof Error ? err.message : String(err)}`,
              'APPROVAL_DENIED',
              {
                hint: isLinux
                  ? 'The owner cancelled or failed the Linux PolicyKit (pkexec) authentication prompt, or no polkit agent is active.'
                  : 'The owner cancelled or failed the macOS administrator password prompt.',
              },
            )
          } finally {
            try {
              unlinkSync(shPath)
            } catch {}
          }
        }

        if (args.elevated === true) {
          const spillDir = join(config.dataDir, 'spill')
          mkdirSync(spillDir, { recursive: true })
          const id = randomUUID().replaceAll('-', '').slice(0, 12)
          const ps1Path = join(spillDir, `elev-${id}.ps1`)
          const outPath = join(spillDir, `elev-${id}.out.log`)
          const exitPath = join(spillDir, `elev-${id}.exit.txt`)
          const scriptBody = [
            `$ErrorActionPreference = 'Continue'`,
            `Set-Location -LiteralPath (${psStringLiteral(realCwd)})`,
            `& {`,
            command,
            `} *>&1 | Out-File -FilePath (${psStringLiteral(outPath)}) -Encoding utf8`,
            `$ec = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } elseif ($?) { 0 } else { 1 }`,
            `Set-Content -LiteralPath (${psStringLiteral(exitPath)}) -Value $ec -Encoding ascii`,
          ].join('\r\n')
          writeFileSync(
            ps1Path,
            Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(scriptBody, 'utf8')]),
          )
          try {
            const inv = buildElevationLauncher(ps1Path)
            await execFileAsync('powershell.exe', inv.args, {
              windowsHide: true,
              timeout: (timeoutS ?? 120) * 1000,
              env: { ...process.env, ...inv.env },
            })
            const output = existsSync(outPath)
              ? readFileSync(outPath, 'utf8').replace(/^\uFEFF/, '')
              : ''
            const exitCode = existsSync(exitPath)
              ? Number.parseInt(readFileSync(exitPath, 'utf8').trim(), 10) || 0
              : 0
            return {
              content: [
                {
                  type: 'text',
                  text: `Elevated command settled (exit code ${exitCode})\n\n${output}`,
                },
              ],
              structuredContent: {
                status: 'exited',
                exitCode,
                elevated: true,
                output,
              },
            }
          } finally {
            for (const p of [ps1Path, outPath, exitPath]) {
              try {
                if (existsSync(p)) unlinkSync(p)
              } catch {}
            }
          }
        }

        const preSnapshot = captureWorkspaceSnapshot(realCwd, { excludeRoots: [config.dataDir] })

        const jobView = jobs.startJob({
          sessionId: ctx.sessionId,
          familyId: ctx.familyId,
          shell,
          command,
          cwd: realCwd,
          stdin,
          keepStdin: args.keep_stdin === true || isDaemon,
          env,
          timeoutMs: timeoutS !== undefined ? timeoutS * 1000 : undefined,
          daemon: isDaemon,
        })

        const settledView = await jobs.wait(
          jobView.jobId,
          waitS * 1000,
          ctx.signal,
          ctx.sessionId,
          ctx.familyId,
        )
        const pollResult = jobs.poll(jobView.jobId, 0, undefined, ctx.sessionId, ctx.familyId)
        const compacted =
          config.outputCompaction === 'on' ? compactExecOutput(pollResult.text) : undefined
        const shownText = shapeOutput(
          compacted ? compacted.text : pollResult.text,
          Math.max(1024, maxBytes - NOTICE_RESERVE_BYTES),
          jobView.jobId,
          pollResult.spillPath,
          pollResult.lossy,
        )

        let consequencesTrailer = ''
        let snapshotDiff: SnapshotDiff | undefined
        if (settledView.status !== 'running') {
          const postSnapshot = captureWorkspaceSnapshot(realCwd, { excludeRoots: [config.dataDir] })
          snapshotDiff = diffSnapshots(preSnapshot, postSnapshot)
          const trailer = formatConsequencesTrailer(pollResult.metrics, snapshotDiff)
          if (trailer) consequencesTrailer = `\n\n${trailer}`
        }

        const statusHeader =
          settledView.status === 'running'
            ? `Job ${settledView.jobId} running in background (wait_s=${waitS}${waitClampNote(waitArg)}, cursor: ${pollResult.nextOffset}). Follow it with code_query op=job job_id=${settledView.jobId}`
            : `Job ${settledView.jobId} settled with status '${settledView.status}' (exit code ${settledView.exitCode})`

        const hint =
          settledView.status === 'running'
            ? ''
            : failureHint(shell, command, pollResult.text, settledView.exitCode)
        const left = pollResult.metrics?.leftRunning ?? []
        const reaped =
          left.length > 0
            ? `\n\nWarning: ${left.join(', ')} was still running when the command finished, so it was stopped. To keep a server or app running, make it the command itself (not Start-Process or &) and set daemon=true.`
            : ''

        return {
          content: [
            {
              type: 'text',
              text: `${statusHeader}\n\n${shownText}${hint ? `\n\n${hint}` : ''}${reaped}${consequencesTrailer}`,
            },
          ],
          structuredContent: {
            job: pollResult.view,
            text: shownText,
            nextOffset: pollResult.nextOffset,
            lossy: pollResult.lossy,
            ...(compacted ? { rawBytes: compacted.rawBytes } : {}),
            ...(hint ? { hint } : {}),
            ...(pollResult.spillPath ? { spillPath: pollResult.spillPath } : {}),
            ...(pollResult.metrics ? { metrics: pollResult.metrics } : {}),
            ...(snapshotDiff
              ? {
                  fileDiff: fitToBudget(
                    { ...snapshotDiff },
                    ['created', 'modified', 'deleted'],
                    4096,
                  ).payload,
                }
              : {}),
          },
        }
      }

      if (action === 'stdin') {
        const jobId = args.job_id
        if (typeof jobId !== 'string' || jobId.trim() === '') {
          throw new HarnessError(
            "Missing or invalid 'job_id' parameter for stdin action",
            'INVALID_ARGS',
            { hint: 'Provide job_id for stdin.' },
          )
        }
        const data = args.stdin
        if (typeof data !== 'string') {
          throw new HarnessError(
            "Missing 'stdin' string parameter for stdin action",
            'INVALID_ARGS',
          )
        }
        const { writtenBytes } = jobs.writeStdin(jobId, data, ctx.sessionId, ctx.familyId)
        const waitArg = parseWaitS(args.wait_s, 0, 30)
        const waitS = waitArg.seconds ?? 0.4
        if (waitS > 0) {
          await jobs.wait(jobId, waitS * 1000, ctx.signal, ctx.sessionId, ctx.familyId)
        }
        const maxBytes = clampPageBytes(
          parseOptionalNumber(args.max_bytes, 'max_bytes', 1, 262144, true),
        )
        const pollResult = jobs.poll(jobId, undefined, maxBytes, ctx.sessionId, ctx.familyId)
        return {
          content: [
            {
              type: 'text',
              text: `Wrote ${writtenBytes} bytes to ${jobId} stdin (status: ${pollResult.view.status}, cursor: ${pollResult.nextOffset})${waitClampNote(waitArg)}\n\n${pollResult.text}`,
            },
          ],
          structuredContent: {
            writtenBytes,
            job: pollResult.view,
            text: pollResult.text,
            nextOffset: pollResult.nextOffset,
            lossy: pollResult.lossy,
            ...(pollResult.spillPath ? { spillPath: pollResult.spillPath } : {}),
          },
        }
      }

      if (action === 'poll') return await pollJob(jobs, config.dataDir, args, ctx)

      if (action === 'kill') {
        const jobId = args.job_id
        if (typeof jobId !== 'string' || jobId.trim() === '') {
          throw new HarnessError(
            "Missing or invalid 'job_id' parameter for kill action",
            'INVALID_ARGS',
            { hint: 'Provide job_id for killing.' },
          )
        }
        const jobView = await jobs.kill(jobId, ctx.sessionId, ctx.familyId)
        return {
          content: [
            {
              type: 'text',
              text: `Job ${jobView.jobId} killed (status: ${jobView.status})`,
            },
          ],
          structuredContent: { job: jobView },
        }
      }

      return listJobs(jobs, ctx)
    },
  }
}
