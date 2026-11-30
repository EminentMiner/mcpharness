/**
 * Antigravity-inspired workflow tool: harness-enforced Plan Mode, live steps checklist,
 * focus tracking, and progressive SKILL.md loading.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { HarnessDb } from '../db/db.ts'
import { HarnessError } from '../errors.ts'
import { discoverSkills, searchSkills } from '../skills/skills.ts'
import type { McphConfig, ToolContext, ToolDefinition, ToolResult } from '../types.ts'

const WORKFLOW_ACTIONS = [
  'enter_plan_mode',
  'exit_plan_mode',
  'update_steps',
  'status',
  'load_skill',
  'find_skills',
] as const

const STEP_STATUSES = ['pending', 'in_progress', 'done', 'skipped', 'failed'] as const

interface WorkflowRow {
  readonly plan_mode: number
  readonly focus: string | null
  readonly plan_markdown: string | null
  readonly steps_json: string | null
  readonly updated_at: number
}

function listSkillResources(skillDir: string): readonly string[] {
  const out: string[] = []
  for (const sub of ['scripts', 'references', 'resources', 'examples']) {
    const dir = join(skillDir, sub)
    if (!existsSync(dir)) continue
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile()) {
          out.push(`${sub}/${entry.name}`)
        }
      }
    } catch {}
  }
  return out.slice(0, 40)
}

function parseSteps(stepsJson: string | null): unknown[] {
  if (!stepsJson) return []
  try {
    const parsed = JSON.parse(stepsJson)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/**
 * Create the `workflow` MCP tool backed by SQLite `session_workflow`.
 */
export function createWorkflowTool(db: HarnessDb, config: McphConfig): ToolDefinition {
  const getRow = (sessionId: string): WorkflowRow | undefined =>
    db
      .prepare(
        'SELECT plan_mode, focus, plan_markdown, steps_json, updated_at FROM session_workflow WHERE session_id = ?',
      )
      .get(sessionId) as WorkflowRow | undefined

  return {
    name: 'workflow',
    title: 'Workflow, Plan Mode & Skills',
    description:
      'Manage session workflow: lock mutating tools in Plan Mode (enter_plan_mode), submit a plan and unlock execution (exit_plan_mode, optional require_approval), persist live step checklists (update_steps), inspect status, load skill (load_skill), or find skills for a task (find_skills).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...WORKFLOW_ACTIONS],
          description: 'Workflow operation to perform',
        },
        reason: {
          type: 'string',
          description: 'Why entering plan mode (for enter_plan_mode)',
        },
        focus: {
          type: 'string',
          description: 'Concise 3-8 word summary of current work phase',
        },
        plan: {
          type: 'string',
          description: 'Approved implementation plan markdown (required for exit_plan_mode)',
        },
        require_approval: {
          type: 'boolean',
          description:
            'If true on exit_plan_mode, require Plane B approval before unlocking execution',
        },
        skill: {
          type: 'string',
          description: 'Skill name to load (required for load_skill)',
        },
        query: {
          type: 'string',
          description:
            'What you are about to build or do, in plain words (required for find_skills)',
        },
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 16,
          description: 'Ordered checklist of task steps',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Short imperative step title' },
              status: { type: 'string', enum: [...STEP_STATUSES] },
            },
            required: ['title', 'status'],
            additionalProperties: false,
          },
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Workflow, Plan Mode & Skills',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
      const action = args.action
      if (
        typeof action !== 'string' ||
        !WORKFLOW_ACTIONS.includes(action as (typeof WORKFLOW_ACTIONS)[number])
      ) {
        throw new HarnessError(`Invalid workflow action: ${String(action)}`, 'INVALID_ARGS')
      }

      const now = Date.now()

      if (action === 'enter_plan_mode') {
        const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
        const focus = typeof args.focus === 'string' ? args.focus.trim() : null
        db.prepare(
          `INSERT INTO session_workflow (session_id, plan_mode, focus, updated_at)
           VALUES (?, 1, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET plan_mode = 1, focus = COALESCE(excluded.focus, session_workflow.focus), updated_at = excluded.updated_at`,
        ).run(ctx.sessionId, focus, now)
        const row = getRow(ctx.sessionId)
        const payload = {
          planMode: Boolean(row?.plan_mode),
          reason: reason || 'Planning phase active',
          focus: row?.focus ?? null,
          plan: row?.plan_markdown ?? null,
          steps: parseSteps(row?.steps_json ?? null),
        }
        return {
          content: [
            {
              type: 'text',
              text: `Plan Mode ENABLED. Mutating tools are locked until workflow(action="exit_plan_mode", plan=...) is called.${reason ? ` Reason: ${reason}` : ''}`,
            },
          ],
          structuredContent: payload,
        }
      }

      if (action === 'exit_plan_mode') {
        const plan = typeof args.plan === 'string' ? args.plan.trim() : ''
        if (!plan) {
          throw new HarnessError('exit_plan_mode requires a non-empty plan string', 'INVALID_ARGS')
        }
        const focus = typeof args.focus === 'string' ? args.focus.trim() : null
        const stepsJson = Array.isArray(args.steps) ? JSON.stringify(args.steps) : null
        db.prepare(
          `INSERT INTO session_workflow (session_id, plan_mode, focus, plan_markdown, steps_json, updated_at)
           VALUES (?, 0, ?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             plan_mode = 0,
             focus = COALESCE(excluded.focus, session_workflow.focus),
             plan_markdown = excluded.plan_markdown,
             steps_json = COALESCE(excluded.steps_json, session_workflow.steps_json),
             updated_at = excluded.updated_at`,
        ).run(ctx.sessionId, focus, plan, stepsJson, now)
        const row = getRow(ctx.sessionId)
        const payload = {
          planMode: Boolean(row?.plan_mode),
          plan: row?.plan_markdown ?? plan,
          focus: row?.focus ?? null,
          steps: parseSteps(row?.steps_json ?? null),
        }
        return {
          content: [
            {
              type: 'text',
              text: 'Plan Mode EXITED. Mutating tools are now unlocked.',
            },
          ],
          structuredContent: payload,
        }
      }

      if (action === 'update_steps') {
        if (!Array.isArray(args.steps) || args.steps.length === 0) {
          throw new HarnessError('update_steps requires a non-empty steps array', 'INVALID_ARGS')
        }
        const focus = typeof args.focus === 'string' ? args.focus.trim() : null
        const stepsJson = JSON.stringify(args.steps)
        db.prepare(
          `INSERT INTO session_workflow (session_id, plan_mode, focus, steps_json, updated_at)
           VALUES (?, 0, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             focus = COALESCE(excluded.focus, session_workflow.focus),
             steps_json = excluded.steps_json,
             updated_at = excluded.updated_at`,
        ).run(ctx.sessionId, focus, stepsJson, now)
        const row = getRow(ctx.sessionId)
        const payload = {
          planMode: Boolean(row?.plan_mode),
          focus: row?.focus ?? null,
          plan: row?.plan_markdown ?? null,
          steps: parseSteps(row?.steps_json ?? null),
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        }
      }

      if (action === 'load_skill') {
        const skillName = typeof args.skill === 'string' ? args.skill.trim() : ''
        if (!skillName) {
          throw new HarnessError('load_skill requires a skill name', 'INVALID_ARGS')
        }
        const skills = discoverSkills(config.skillDirs, ctx.cwd)
        const found = skills.find((s) => s.name.toLowerCase() === skillName.toLowerCase())
        if (!found) {
          throw new HarnessError(`Skill not found: ${skillName}`, 'FS_NOT_FOUND', {
            hint: `Available skills: ${skills
              .slice(0, 20)
              .map((s) => s.name)
              .join(', ')}`,
          })
        }
        const content = readFileSync(found.sourcePath, 'utf8')
        const dir = dirname(found.sourcePath)
        const resources = listSkillResources(dir)
        const payload = {
          name: found.name,
          description: found.description,
          sourcePath: found.sourcePath,
          dir,
          resources,
          content,
        }
        return {
          content: [{ type: 'text', text: content }],
          structuredContent: payload,
        }
      }

      if (action === 'find_skills') {
        const query = typeof args.query === 'string' ? args.query.trim() : ''
        if (!query) {
          throw new HarnessError('find_skills requires a query string', 'INVALID_ARGS')
        }
        const matches = searchSkills(discoverSkills(config.skillDirs, ctx.cwd), query)
        const hint =
          matches.length > 0
            ? `Load the top match with workflow(action="load_skill", skill="${matches[0]?.name}").`
            : 'No matching skills; try other keywords or workflow(action="status") for the full list.'
        const payload = { query, matches, hint }
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        }
      }

      const row = getRow(ctx.sessionId)
      const skills = discoverSkills(config.skillDirs, ctx.cwd)
      const steps = parseSteps(row?.steps_json ?? null)
      const payload = {
        cwd: ctx.cwd,
        planMode: Boolean(row?.plan_mode),
        focus: row?.focus ?? null,
        plan: row?.plan_markdown ?? null,
        steps,
        availableSkills: skills.map((s) => s.name),
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      }
    },
  }
}
