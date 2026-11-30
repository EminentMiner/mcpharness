/**
 * CodeModeManager coordinates sandboxed code mode script execution, RPC dispatch,
 * tool mappings, and hold windows.
 */

import { randomUUID } from 'node:crypto'
import { formatHarnessError, HarnessError } from '../errors.ts'
import type { ToolContext, ToolResult } from '../types.ts'
import { CODEMODE_EXCLUDED_TOOLS } from './decls.ts'
import { SandboxRunner, type SandboxRunResult } from './sandbox-runner.ts'
import { transpileCodeModeScript } from './transpile.ts'

export const MAX_CALLS_PER_SCRIPT = 64
export const MAX_RESULT_CHARS = 32_000
export const MAX_LOG_CHARS = 8_000
export const DEFAULT_HOLD_MS = 45_000
export const MAX_TIMEOUT_MS = 120_000

export type ToolDispatchFn = (
  toolName: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
) => Promise<ToolResult>

export interface CodeModeRunOptions {
  readonly timeoutMs?: number
  readonly holdMs?: number
}

export interface CodeModeExecutionResponse {
  readonly executionId: string
  readonly status: 'completed' | 'running' | 'failed' | 'cancelled' | 'timed_out'
  readonly value?: unknown
  readonly logs: readonly string[]
  readonly callCount: number
  readonly durationMs: number
  readonly truncated?: boolean
  readonly error?: string
  /** Inner tool calls that failed and were not handled by the script (at most 5). */
  readonly failedCalls?: readonly FailedCall[]
}

export interface FailedCall {
  readonly tool: string
  readonly args: string
  readonly code: string
  readonly message: string
}

/** Thrown into the script when an inner tool call fails (policy denial, bad args, ...). */
class RpcFailure extends Error {
  readonly code: string
  readonly hint?: string
  constructor(message: string, code: string, hint?: string) {
    super(message)
    this.code = code
    if (hint) this.hint = hint
  }
}

function summarizeArgs(args: Record<string, unknown>): string {
  try {
    const s = JSON.stringify(args, (_k, v) =>
      typeof v === 'string' && v.length > 60 ? `${v.slice(0, 60)}...` : v,
    )
    return s.length > 160 ? `${s.slice(0, 160)}...` : s
  } catch {
    return '{...}'
  }
}

function shapeLogs(logs: readonly string[]): string[] {
  let total = 0
  let keepFrom = logs.length
  while (keepFrom > 0 && total + (logs[keepFrom - 1]?.length ?? 0) <= MAX_LOG_CHARS) {
    keepFrom--
    total += logs[keepFrom]?.length ?? 0
  }
  return keepFrom === 0
    ? [...logs]
    : [`[${keepFrom} earlier log lines dropped]`, ...logs.slice(keepFrom)]
}

interface ExecutionRecord {
  readonly executionId: string
  readonly sessionId: string
  readonly familyId: string
  readonly abortController: AbortController
  status: 'completed' | 'running' | 'failed' | 'cancelled' | 'timed_out'
  logs: string[]
  callCount: number
  readonly startedAt: number
  readonly promise: Promise<SandboxRunResult>
  value?: unknown
  error?: string
  truncated?: boolean
  failedCalls?: FailedCall[]
  /** Failed inner calls by RPC id; thrown ones are matched against a script failure message. */
  readonly failures: Map<number, FailedCall & { readonly thrown: boolean }>
}

export class CodeModeManager {
  private readonly defaultHoldMs: number
  private readonly runner: SandboxRunner
  private readonly executions = new Map<string, ExecutionRecord>()
  private externalRunner = false

  constructor(options?: { readonly holdMs?: number; readonly runner?: SandboxRunner }) {
    this.defaultHoldMs = options?.holdMs ?? DEFAULT_HOLD_MS
    if (options?.runner) {
      this.runner = options.runner
      this.externalRunner = true
    } else {
      this.runner = new SandboxRunner()
    }
  }

  async run(
    code: string,
    ctx: ToolContext,
    dispatch: ToolDispatchFn,
    options?: CodeModeRunOptions,
  ): Promise<CodeModeExecutionResponse> {
    if (!code || typeof code !== 'string') {
      throw new HarnessError('Code must be a non-empty string', 'INVALID_ARGS')
    }

    let compiled: string
    try {
      compiled = transpileCodeModeScript(code)
    } catch (err) {
      if (err instanceof HarnessError) {
        throw err
      }
      throw new HarnessError(err instanceof Error ? err.message : String(err), 'INVALID_ARGS')
    }

    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(50, options?.timeoutMs ?? 30_000))
    const holdMs = Math.min(55_000, Math.max(0, options?.holdMs ?? this.defaultHoldMs))

    const executionId = `cm_${randomUUID()}`
    const abortController = new AbortController()
    const logs: string[] = []
    let callCount = 0
    const failures = new Map<number, FailedCall & { readonly thrown: boolean }>()
    let activeCwd = ctx.cwd
    /** Project to fall back on when several are active and an inner call names none. */
    let preferWs = ctx.workspace
    const startedAt = Date.now()

    const onRpc = async (
      tool: string,
      args: Record<string, unknown>,
      rpcId: number,
    ): Promise<unknown> => {
      callCount++
      record.callCount = callCount
      if (callCount > MAX_CALLS_PER_SCRIPT) {
        throw new RpcFailure(
          `Exceeded maximum tool calls per script (${MAX_CALLS_PER_SCRIPT})`,
          'INVALID_ARGS',
          'Batch work into fewer calls (e.g. code_query ops[]) or split the script.',
        )
      }
      if (CODEMODE_EXCLUDED_TOOLS.has(tool)) {
        throw new RpcFailure(`Tool not callable from code mode: ${tool}`, 'INVALID_ARGS')
      }

      let targetTool = tool
      let mappedArgs = args

      if (tool === 'read_file') {
        targetTool = 'code_query'
        const path = args.path
        const startLine = args.start_line
        const endLine = args.end_line
        mappedArgs = {
          ops: [
            {
              op: 'read',
              path,
              ...(startLine !== undefined ? { start_line: startLine } : {}),
              ...(endLine !== undefined ? { end_line: endLine } : {}),
            },
          ],
        }
      } else if (tool === 'search') {
        targetTool = 'code_query'
        const pattern = args.pattern
        const path = args.path
        const glob = args.glob
        mappedArgs = {
          ops: [
            {
              op: 'search',
              pattern,
              ...(path !== undefined ? { path } : {}),
              ...(glob !== undefined ? { glob } : {}),
            },
          ],
        }
      } else if (tool === 'outline') {
        targetTool = 'code_query'
        const path = args.path
        mappedArgs = {
          ops: [
            {
              op: 'outline',
              path,
            },
          ],
        }
      } else if (tool === 'write_file') {
        targetTool = 'code_patch'
        const path = args.path
        const content = args.content
        if (typeof path !== 'string' || typeof content !== 'string') {
          throw new HarnessError('write_file requires string path and content', 'INVALID_ARGS')
        }
        const normalized = content.replace(/\r\n/g, '\n')
        const rawLines = normalized.endsWith('\n')
          ? normalized.slice(0, -1).split('\n')
          : normalized.split('\n')
        const addedBody = rawLines.map((l) => `+${l}`).join('\n')
        const patch = `*** Begin Patch\n*** Add File: ${path}\n${addedBody}\n*** End Patch\n`
        mappedArgs = { patch }
      } else if (tool === 'edit_file') {
        targetTool = 'code_patch'
        const patch = args.patch
        mappedArgs = { patch }
      } else if (tool === 'run_command') {
        targetTool = 'exec'
        const command = args.command
        const cwd = args.cwd
        const shell = args.shell
        const timeoutMsArg = args.timeout_ms
        const waitMsArg = args.wait_ms
        const daemonArg = args.daemon
        const keepStdin = args.keep_stdin
        const stdin = args.stdin
        const env = args.env
        const elevated = args.elevated
        mappedArgs = {
          action: 'run',
          command,
          ...(cwd !== undefined ? { cwd } : {}),
          ...(shell !== undefined ? { shell } : {}),
          ...(daemonArg === true ? { daemon: true } : {}),
          ...(keepStdin !== undefined ? { keep_stdin: keepStdin } : {}),
          ...(stdin !== undefined ? { stdin } : {}),
          ...(env !== undefined ? { env } : {}),
          ...(elevated !== undefined ? { elevated } : {}),
          ...(waitMsArg !== undefined
            ? { wait_s: Math.max(0, Math.min(600, Number(waitMsArg) / 1000)) }
            : {}),
          ...(timeoutMsArg !== undefined && daemonArg !== true
            ? {
                timeout_s: Math.max(1, Math.min(3600, Math.ceil(Number(timeoutMsArg) / 1000))),
              }
            : {}),
        }
      } else if (tool === 'run_checks') {
        targetTool = 'exec'
        const timeoutS =
          args.timeout_s !== undefined
            ? Number(args.timeout_s)
            : args.timeout_ms !== undefined
              ? Math.ceil(Number(args.timeout_ms) / 1000)
              : undefined
        const waitS =
          args.wait_s !== undefined
            ? Number(args.wait_s)
            : args.wait_ms !== undefined
              ? Number(args.wait_ms) / 1000
              : undefined
        mappedArgs = {
          action: 'checks',
          commands: args.commands,
          ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
          ...(args.shell !== undefined ? { shell: args.shell } : {}),
          ...(args.compact !== undefined ? { compact: args.compact } : {}),
          ...(timeoutS !== undefined ? { timeout_s: timeoutS } : {}),
          ...(waitS !== undefined ? { wait_s: waitS } : {}),
        }
      }

      let res: ToolResult
      try {
        // Inner calls resolve their own project from their own arguments.
        const scope = await ctx.resolveScope?.(targetTool, mappedArgs, preferWs)
        res = await dispatch(targetTool, mappedArgs, {
          ...ctx,
          ...(scope ? { sessionId: scope.sessionId, workspace: scope.workspace } : {}),
          cwd: scope?.cwd ?? activeCwd,
          setCwd: (nextCwd: string) => {
            activeCwd = nextCwd
            if (scope) {
              scope.setCwd(nextCwd)
              preferWs = scope.workspace ?? preferWs
            } else ctx.setCwd?.(nextCwd)
          },
          callId: `${ctx.callId}:cm_${callCount}`,
          signal: abortController.signal,
        })
      } catch (err) {
        const he =
          err instanceof HarnessError
            ? err
            : new HarnessError(err instanceof Error ? err.message : String(err), 'INTERNAL', {
                cause: err,
              })
        const message = formatHarnessError(he)
        failures.set(rpcId, {
          tool,
          args: summarizeArgs(args),
          code: he.code,
          message,
          thrown: true,
        })
        throw new RpcFailure(message, he.code, he.hint)
      }

      const text = (res.content ?? [])
        .filter((b): b is { readonly type: 'text'; readonly text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n')

      if (res.isError) {
        const sc = res.structuredContent
        const code = typeof sc?.code === 'string' ? sc.code : 'TOOL_FAILED'
        const message = text.length > 300 ? `${text.slice(0, 300)}...` : text
        failures.set(rpcId, {
          tool,
          args: summarizeArgs(args),
          code,
          message: `${code}: ${message}`,
          thrown: false,
        })
        return {
          ok: false,
          text,
          data: res.structuredContent ?? null,
          error: { code, message, hint: 'Check .text/.data for details.' },
        }
      }
      return { ok: true, text, data: res.structuredContent ?? null }
    }

    const runPromise = this.runner.run(compiled, {
      timeoutMs,
      signal: abortController.signal,
      onRpc,
    })

    const record: ExecutionRecord = {
      executionId,
      sessionId: ctx.sessionId,
      familyId: ctx.familyId,
      abortController,
      status: 'running',
      logs,
      callCount: 0,
      startedAt,
      promise: runPromise,
      failures,
    }
    this.executions.set(executionId, record)

    let holdTimer: ReturnType<typeof setTimeout> | undefined
    const holdPromise = new Promise<{ readonly type: 'hold' }>((resolve) => {
      holdTimer = setTimeout(() => resolve({ type: 'hold' }), holdMs)
    })
    const result = await Promise.race([
      runPromise.then((r) => ({ type: 'done' as const, result: r })),
      holdPromise,
    ]).finally(() => {
      if (holdTimer !== undefined) clearTimeout(holdTimer)
    })

    if (result.type === 'done') this.settle(record, result.result)
    return this.respond(record)
  }

  /** Fold a finished sandbox run into the record: shape value/logs, surface unhandled inner failures. */
  private settle(record: ExecutionRecord, res: SandboxRunResult): void {
    record.logs = shapeLogs(res.logs)
    if (res.timedOut) {
      record.status = 'timed_out'
      record.error = res.error ?? 'Execution timed out'
      return
    }
    if (res.cancelled) {
      record.status = 'cancelled'
      record.error = res.error ?? 'Execution cancelled'
      return
    }
    const unhandled = (res.unhandled ?? []).flatMap((id) => record.failures.get(id) ?? [])
    const fatal = res.ok
      ? undefined
      : [...record.failures.values()].reverse().find((f) => f.thrown && f.message === res.error)
    if (fatal && !unhandled.includes(fatal)) unhandled.push(fatal)
    if (unhandled.length > 0) {
      record.failedCalls = unhandled.slice(0, 5).map(({ tool, args, code, message }) => ({
        tool,
        args,
        code,
        message,
      }))
    }
    if (res.ok) {
      let val = res.value
      const serialized = JSON.stringify(val)
      if (serialized && serialized.length > MAX_RESULT_CHARS) {
        record.truncated = true
        val = `${serialized.slice(0, MAX_RESULT_CHARS)}... [truncated: ${MAX_RESULT_CHARS} of ${serialized.length} chars; return a smaller summary]`
      }
      record.value = val
    }
    if (res.ok && unhandled.length === 0) {
      record.status = 'completed'
      return
    }
    record.status = 'failed'
    const f = record.failedCalls?.[0]
    const named = f ? `tools.${f.tool}(${f.args}) -> ${f.message}` : ''
    record.error = res.ok
      ? `${record.failedCalls?.length} inner call(s) failed and were never checked (read .ok/.error or try/catch). First: ${named}`
      : fatal
        ? named
        : `${res.error ?? 'Execution failed'}${named ? ` (unchecked failed call: ${named})` : ''}`
  }

  private respond(record: ExecutionRecord): CodeModeExecutionResponse {
    return {
      executionId: record.executionId,
      status: record.status,
      value: record.value,
      logs: record.logs,
      callCount: record.callCount,
      durationMs: Date.now() - record.startedAt,
      ...(record.truncated ? { truncated: true } : {}),
      ...(record.error ? { error: record.error } : {}),
      ...(record.failedCalls ? { failedCalls: record.failedCalls } : {}),
    }
  }

  async poll(
    executionId: string,
    sessionId: string,
    waitMs?: number,
    familyId?: string,
  ): Promise<CodeModeExecutionResponse> {
    const record = this.executions.get(executionId)
    if (!record) {
      throw new HarnessError(`Execution not found: ${executionId}`, 'INVALID_ARGS')
    }
    if (record.sessionId !== sessionId && !(familyId && record.familyId === familyId)) {
      throw new HarnessError('Access denied to execution', 'APPROVAL_DENIED')
    }

    const actualWait = Math.min(55_000, Math.max(0, waitMs ?? this.defaultHoldMs))

    if (record.status === 'running') {
      let waitTimer: ReturnType<typeof setTimeout> | undefined
      const waitPromise = new Promise<{ readonly type: 'hold' }>((resolve) => {
        waitTimer = setTimeout(() => resolve({ type: 'hold' }), actualWait)
      })
      const result = await Promise.race([
        record.promise.then((r) => ({ type: 'done' as const, result: r })),
        waitPromise,
      ]).finally(() => {
        if (waitTimer !== undefined) clearTimeout(waitTimer)
      })

      if (result.type === 'done') this.settle(record, result.result)
    }

    return this.respond(record)
  }

  cancel(executionId: string, sessionId: string, familyId?: string): CodeModeExecutionResponse {
    const record = this.executions.get(executionId)
    if (!record) {
      throw new HarnessError(`Execution not found: ${executionId}`, 'INVALID_ARGS')
    }
    if (record.sessionId !== sessionId && !(familyId && record.familyId === familyId)) {
      throw new HarnessError('Access denied to execution', 'APPROVAL_DENIED')
    }

    record.abortController.abort()
    if (record.status === 'running') {
      record.status = 'cancelled'
      record.error = 'Execution cancelled by request'
    }

    return this.respond(record)
  }

  dispose(): void {
    for (const record of this.executions.values()) {
      record.abortController.abort()
    }
    this.executions.clear()
    if (!this.externalRunner) {
      this.runner.dispose()
    }
  }
}
