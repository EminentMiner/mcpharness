/**
 * Tool registry and dispatcher for mcph harness.
 */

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
  private readonly keepAwake: KeepAwake | undefined

  constructor(options: ToolRegistryOptions) {
    this.gate = options.gate
    this.db = options.db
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
   * List all registered tools with cleaned Gemini schemas.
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

  /**
   * Call a registered tool by name with raw arguments, validating schema and dispatching through policy gate.
   */
  async callTool(name: string, rawArgs: unknown, ctx: ToolContext): Promise<ToolResult> {
    this.keepAwake?.touch()
    const tool = this.tools.get(name)
    if (!tool) {
      const registeredNames = Array.from(this.tools.keys()).sort().join(', ')
      throw new HarnessError(`Unknown tool: ${name}`, 'INVALID_ARGS', {
        hint: `Registered tools: [${registeredNames}]. Verify the tool name.`,
      })
    }

    const validatedArgs = validateArgs(tool.inputSchema, rawArgs, tool.name)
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
