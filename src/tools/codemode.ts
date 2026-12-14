/**
 * Tool definition for executing Code Mode scripts via CodeModeManager.
 */

import type {
  CodeModeExecutionResponse,
  CodeModeManager,
  ToolDispatchFn,
} from '../codemode/codemode.ts'
import { buildToolDeclarations, type DeclTool } from '../codemode/decls.ts'
import { HarnessError } from '../errors.ts'
import type { ToolContext, ToolDefinition, ToolResult } from '../types.ts'

const CODE_MODE_DESCRIPTION = `Run a TypeScript script that calls many mcph tools in ONE turn (fewer round-trips, intermediate output stays out of context). Use for 3+ tool calls: read/grep many files, run checks then parse output, browser click/wait/eval loops, multi-step edits. Not for a single call.
Body is async (top-level await); finish with \`return <small JSON>\` (>32KB is truncated: filter in code). tools.NAME(args) takes the same args as direct tool NAME and resolves {ok,text,data,error}; data = structured result. Desktop apps, by visible name: const a=ui('Window title'); await a.set('Name','x'); await a.click('Save'); await a.wait('Saved'); a.find('text') -> controls with value/state. Aliases: read_file{path}, search{pattern}, write_file{path,content}, edit_file{patch}, run_command{command}, run_checks{commands}. Failures (policy, bad args) throw: try/catch them; a failed call you never check makes the run isError. Same policy gate as direct calls. Max 64 calls; Promise.all for independent ones. action=types returns exact signatures; poll/cancel for running ids.
e.g. const r=await tools.run_checks({commands:['npm test']}); if(!r.ok) return r.text.slice(-1500); return (await tools.search({pattern:'TODO'})).data`

export function createCodeModeTool(
  manager: CodeModeManager,
  dispatch: ToolDispatchFn,
  /** Source of real tool schemas for action=types (e.g. `() => registry.listTools()`). */
  listTools?: () => Iterable<DeclTool>,
): ToolDefinition {
  return {
    name: 'execute_code',
    title: 'Execute Code',
    description: CODE_MODE_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['run', 'poll', 'cancel', 'types'] },
        code: { type: 'string', description: 'Script source (run).' },
        execution_id: { type: 'string', description: 'For poll/cancel.' },
        timeout_ms: {
          type: 'integer',
          minimum: 50,
          maximum: 120_000,
          description: 'Default 30000.',
        },
        wait_ms: {
          type: 'integer',
          minimum: 0,
          maximum: 55_000,
          description: 'Hold before returning running.',
        },
        names: {
          type: 'array',
          items: { type: 'string' },
          description: 'types: only these tools.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Execute Code',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
      const action = args.action
      if (action === 'types') {
        const names = Array.isArray(args.names) ? args.names.map(String) : undefined
        const text = buildToolDeclarations(listTools?.() ?? [], names)
        return { content: [{ type: 'text', text }], structuredContent: { declarations: text } }
      }
      if (action !== 'run' && action !== 'poll' && action !== 'cancel') {
        throw new HarnessError(
          `Invalid or missing action '${String(action)}'. Must be 'run', 'poll', 'cancel' or 'types'`,
          'INVALID_ARGS',
          { hint: 'Provide action: "run", "poll", "cancel" or "types".' },
        )
      }

      let response: CodeModeExecutionResponse
      if (action === 'run') {
        const code = args.code
        if (typeof code !== 'string' || code.trim() === '') {
          throw new HarnessError(
            "Missing or non-string 'code' argument for 'run' action",
            'INVALID_ARGS',
            { hint: 'Provide valid TypeScript/JavaScript source code string in ' + "'code'." },
          )
        }
        const timeoutMs = typeof args.timeout_ms === 'number' ? args.timeout_ms : undefined
        const holdMs = typeof args.wait_ms === 'number' ? args.wait_ms : undefined
        response = await manager.run(code, ctx, dispatch, {
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(holdMs !== undefined ? { holdMs } : {}),
        })
      } else if (action === 'poll') {
        const executionId = args.execution_id
        if (typeof executionId !== 'string' || executionId.trim() === '') {
          throw new HarnessError(
            "Missing or non-string 'execution_id' argument for 'poll' action",
            'INVALID_ARGS',
            { hint: 'Provide the active execution_id string when polling.' },
          )
        }
        const waitMs = typeof args.wait_ms === 'number' ? args.wait_ms : undefined
        response = await manager.poll(executionId, ctx.sessionId, waitMs, ctx.familyId)
      } else {
        const executionId = args.execution_id
        if (typeof executionId !== 'string' || executionId.trim() === '') {
          throw new HarnessError(
            "Missing or non-string 'execution_id' argument for 'cancel' action",
            'INVALID_ARGS',
            { hint: 'Provide the active execution_id string when canceling.' },
          )
        }
        response = manager.cancel(executionId, ctx.sessionId, ctx.familyId)
      }

      const text = JSON.stringify(response)
      const isError = response.status === 'failed' || response.status === 'timed_out'

      return {
        content: [{ type: 'text', text }],
        structuredContent: { ...response },
        isError,
      }
    },
  }
}
