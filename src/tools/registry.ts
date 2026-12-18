/**
 * Tool registry and dispatcher for mcph harness.
 */

import { TOOL_PROFILE_EXCLUDED } from '../config.ts'
import type { HarnessDb } from '../db/db.ts'
import { HarnessError } from '../errors.ts'
import type { JobManager } from '../jobs/jobs.ts'
import { KeepAwake } from '../keep-awake.ts'
import type { PolicyGate } from '../policy/gate.ts'
import type { McphConfig, ToolContext, ToolDefinition, ToolResult } from '../types.ts'
import { createCodePatchTool } from './code_patch.ts'
import { createCodeQueryTool } from './code_query.ts'
import { createExecTool } from './exec.ts'
import { recordActivity, summarizeActivity, touchHandoff } from './handoff.ts'
import { cleanGeminiToolSchema } from './schema-clean.ts'
import { validateArgs } from './validate.ts'

const UNKNOWN_TOOL_ALIASES: Readonly<Record<string, string>> = {
  edit_file: 'code_patch',
  write_file: 'code_patch',
  apply_patch: 'code_patch',
  str_replace: 'code_patch',
  run_shell: 'exec',
  shell: 'exec',
  bash: 'exec',
  run_command: 'exec',
  read_file: 'code_query',
  list_dir: 'code_query',
  grep: 'code_query',
  search: 'code_query',
  glob: 'code_query',
}

export interface ToolRegistryOptions {
  readonly db: HarnessDb
  readonly config: McphConfig
  readonly jobs: JobManager
  readonly gate: PolicyGate
  readonly extraTools?: readonly ToolDefinition[]
}

/**
 * Manages tool registration, input validation, cleaning, and dispatching.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>()
  private readonly gate: PolicyGate
  private readonly db: HarnessDb
  private readonly config: McphConfig
  private readonly keepAwake: KeepAwake | undefined

  constructor(options: ToolRegistryOptions) {
    this.gate = options.gate
    this.db = options.db
    this.config = options.config
    if (options.config.keepAwake) {
      this.keepAwake = new KeepAwake({
        jobwrapPath: () => options.jobs.getJobwrapPath(),
        isWorking: () => options.jobs.hasUnfinishedCommand(),
      })
    }

    const queryTool = createCodeQueryTool({
      roots: options.config.roots,
      rgPath: options.config.rgPath,
      dataDir: options.config.dataDir,
      db: options.db,
      policyBypass: options.config.policyBypass,
      jobs: options.jobs,
    })
    const patchTool = createCodePatchTool({
      roots: options.config.roots,
      dataDir: options.config.dataDir,
      db: options.db,
    })
    const execTool = createExecTool(options.jobs, options.config)

    this.register(queryTool)
    this.register(patchTool)
    this.register(execTool)

    if (options.extraTools) {
      for (const t of options.extraTools) {
        this.register(t)
      }
    }
  }

  /**
   * Register a tool definition.
   */
  register(tool: ToolDefinition): void {
    this.tools.set(tool.name, tool)
  }

  /**
   * Get a registered tool definition by name.
   */
  getTool(name: string): ToolDefinition | undefined {
    return this.tools.get(name)
  }

  /**
   * Returns whether a tool is currently enabled under config profile and enable/disable lists.
   */
  isToolEnabled(name: string): boolean {
    if (name === 'execute_code' && this.config.enableCodeMode === false) return false
    if (this.config.disabledTools?.includes(name)) return false
    if (this.config.enabledTools && this.config.enabledTools.length > 0) {
      return this.config.enabledTools.includes(name)
    }
    const profile = this.config.toolProfile ?? 'full'
    return !TOOL_PROFILE_EXCLUDED[profile].has(name)
  }

  /**
   * List all registered tools with their current enabled status (for admin dashboard).
   */
  listAllTools(): Array<{
    readonly name: string
    readonly title: string
    readonly enabled: boolean
  }> {
    return Array.from(this.tools.values()).map((t) => ({
      name: t.name,
      title: t.title,
      enabled: this.isToolEnabled(t.name),
    }))
  }

  /**
   * List all enabled registered tools with cleaned Gemini schemas.
   */
  listTools() {
    const list: Array<{
      readonly name: string
      readonly title: string
      readonly description: string
      readonly inputSchema: Record<string, unknown>
      readonly annotations: ToolDefinition['annotations']
      readonly _meta?: ToolDefinition['_meta']
    }> = []

    for (const tool of this.tools.values()) {
      if (!this.isToolEnabled(tool.name)) continue
      list.push({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: cleanGeminiToolSchema(tool.inputSchema as unknown as Record<string, unknown>),
        annotations: tool.annotations,
        ...(tool._meta ? { _meta: tool._meta } : {}),
      })
    }
    return list
  }

  private auditRejection(name: string, ctx: ToolContext, code: string, message: string): void {
    try {
      this.db
        .prepare(
          'INSERT INTO audit (ts, session_id, actor, action, target, outcome, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          Date.now(),
          ctx.sessionId,
          'agent',
          'tool:rejected',
          name,
          'error',
          JSON.stringify({ code, message: message.slice(0, 500) }),
        )
    } catch {}
  }

  /**
   * Call a registered tool by name with raw arguments, validating schema and dispatching through policy gate.
   */
  async callTool(name: string, rawArgs: unknown, ctx: ToolContext): Promise<ToolResult> {
    this.keepAwake?.touch()
    const tool = this.tools.get(name)
    if (!tool) {
      const enabledNames = Array.from(this.tools.keys())
        .filter((n) => this.isToolEnabled(n))
        .sort()
      const aliasTarget = UNKNOWN_TOOL_ALIASES[name]
      const aliasHint =
        aliasTarget && this.tools.has(aliasTarget) && this.isToolEnabled(aliasTarget)
          ? `Use '${aliasTarget}' instead of '${name}'. Retry with the right tool; don't stop. `
          : ''
      const msg = `Unknown tool: ${name}`
      this.auditRejection(name, ctx, 'INVALID_ARGS', msg)
      throw new HarnessError(msg, 'INVALID_ARGS', {
        hint: `${aliasHint}Registered tools: [${enabledNames.join(', ')}]. Verify the tool name.`,
      })
    }

    if (!this.isToolEnabled(name)) {
      const msg = `Tool '${name}' is currently disabled by configuration/profile`
      this.auditRejection(name, ctx, 'TOOL_DISABLED', msg)
      throw new HarnessError(msg, 'TOOL_DISABLED', {
        hint: 'Enable the tool in the mcph admin dashboard or mcph.config.json.',
      })
    }

    let validatedArgs: Record<string, unknown>
    try {
      validatedArgs = validateArgs(tool.inputSchema, rawArgs, tool.name)
    } catch (err) {
      const code = err instanceof HarnessError ? err.code : 'INVALID_ARGS'
      const message = err instanceof Error ? err.message : String(err)
      this.auditRejection(name, ctx, code, message)
      throw err
    }
    const result = await this.gate.dispatchToolCall(tool, validatedArgs, ctx)
    this.recordWorkspaceActivity(name, validatedArgs, result, ctx)
    return result
  }

  private recordWorkspaceActivity(
    toolName: string,
    args: Record<string, unknown>,
    result: ToolResult,
    ctx: ToolContext,
  ): void {
    if (result.isError) return
    const cwd = ctx.workspace ?? ctx.cwd
    if (!cwd || !ctx.familyId) return
    const act = args.action
    const mutating =
      toolName === 'code_patch' ||
      (toolName === 'exec' && (act === 'run' || act === 'checks')) ||
      (toolName === 'artifact' && act === 'upload_url')
    const goto = toolName === 'browser' && act === 'goto'
    if (!mutating && !goto) return
    try {
      const entry = summarizeActivity(toolName, args, result, cwd)
      if (mutating) {
        touchHandoff(
          this.db,
          { cwd, familyId: ctx.familyId, clientId: ctx.clientId ?? 'local' },
          entry,
        )
      } else if (entry) {
        recordActivity(this.db, cwd, entry)
      }
    } catch {}
  }
}
