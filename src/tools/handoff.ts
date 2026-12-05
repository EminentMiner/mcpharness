/**
 * Workspace handoff: the owner's PC is shared by several Google accounts (one OAuth grant and one
 * work session each). The latest plan/steps/note per workspace live here so a new chat or account
 * can resume. Writers swallow nothing: callers decide how to treat failures (never fail a tool call).
 */

import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { HarnessDb } from '../db/db.ts'
import { foldPath } from '../platform.ts'
import type { ToolResult } from '../types.ts'
import { redactProcessCommand } from './host.ts'

export interface HandoffRow {
  readonly workspace: string
  readonly family_id: string | null
  readonly client_id: string | null
  readonly focus: string | null
  readonly plan_markdown: string | null
  readonly steps_json: string | null
  readonly note: string | null
  readonly activity_json?: string | null
  readonly updated_at: number
}

export const HANDOFF_NOTE_MAX = 2000
const RECENT_MS = 72 * 3600_000
export const ACTIVITY_RING = 40
const ACTIVITY_BRIEF = 25
const ACTIVITY_SUMMARY_MAX = 160

/** One model-independent record of a mutating or verifying call in a workspace. */
export interface ActivityEntry {
  readonly t: number
  readonly tool: string
  readonly summary: string
}

/** Canonical key for a workspace directory (real path when it exists, else resolved). */
export function canonWorkspace(dir: string): string {
  try {
    return realpathSync.native(dir)
  } catch {
    return resolve(dir)
  }
}

export function formatAge(ms: number, now = Date.now()): string {
  const m = Math.floor(Math.max(0, now - ms) / 60_000)
  if (m < 1) return '<1m'
  if (m < 60) return `${m}m`
  if (m < 48 * 60) return `${Math.floor(m / 60)}h`
  return `${Math.floor(m / 1440)}d`
}

interface WriterCtx {
  readonly cwd: string
  readonly familyId: string
  readonly clientId?: string
}

export const TASK_MAX = 40

/** Normalizes a task lane label ('' = the workspace's default lane). */
export function cleanTask(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, TASK_MAX) : ''
}

/**
 * Copies the session's current workflow state (and optional note) into the workspace handoff.
 * A non-empty `task` writes that lane (workspace_tasks); the default lane lives in workspace_handoff.
 */
export function saveHandoff(
  db: HarnessDb,
  ctx: WriterCtx,
  state: { focus?: string | null; plan?: string | null; steps?: string | null; note?: string },
  task = '',
): void {
  const note = state.note?.trim().slice(0, HANDOFF_NOTE_MAX) || null
  if (task) {
    db.prepare(
      `INSERT INTO workspace_tasks (workspace, task, family_id, client_id, focus, plan_markdown, steps_json, note, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace, task) DO UPDATE SET
         family_id = excluded.family_id,
         client_id = excluded.client_id,
         focus = COALESCE(excluded.focus, workspace_tasks.focus),
         plan_markdown = COALESCE(excluded.plan_markdown, workspace_tasks.plan_markdown),
         steps_json = COALESCE(excluded.steps_json, workspace_tasks.steps_json),
         note = COALESCE(excluded.note, workspace_tasks.note),
         updated_at = excluded.updated_at`,
    ).run(
      canonWorkspace(ctx.cwd),
      task,
      ctx.familyId,
      ctx.clientId ?? null,
      state.focus ?? null,
      state.plan ?? null,
      state.steps ?? null,
      note,
      Date.now(),
    )
    saveHandoff(db, ctx, {}) // keep the workspace row (activity ring, recency) alive
    return
  }
  db.prepare(
    `INSERT INTO workspace_handoff (workspace, family_id, client_id, focus, plan_markdown, steps_json, note, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace) DO UPDATE SET
       family_id = excluded.family_id,
       client_id = excluded.client_id,
       focus = COALESCE(excluded.focus, workspace_handoff.focus),
       plan_markdown = COALESCE(excluded.plan_markdown, workspace_handoff.plan_markdown),
       steps_json = COALESCE(excluded.steps_json, workspace_handoff.steps_json),
       note = COALESCE(excluded.note, workspace_handoff.note),
       updated_at = excluded.updated_at`,
  ).run(
    canonWorkspace(ctx.cwd),
    ctx.familyId,
    ctx.clientId ?? null,
    state.focus ?? null,
    state.plan ?? null,
    state.steps ?? null,
    note,
    Date.now(),
  )
}

/** Records activity in a workspace after a successful mutating tool call. */
export function touchHandoff(db: HarnessDb, ctx: WriterCtx, activity?: ActivityEntry): void {
  saveHandoff(db, ctx, {})
  if (activity) recordActivity(db, ctx.cwd, activity)
}

/** Appends one entry to the workspace's ring (newest last). No-op when no handoff row exists yet. */
export function recordActivity(db: HarnessDb, workspace: string, entry: ActivityEntry): void {
  const key = canonWorkspace(workspace)
  const row = db
    .prepare('SELECT activity_json FROM workspace_handoff WHERE workspace = ?')
    .get(key) as { activity_json: string | null } | undefined
  if (!row) return
  const list = parseActivity(row.activity_json)
  db.prepare('UPDATE workspace_handoff SET activity_json = ? WHERE workspace = ?').run(
    JSON.stringify([...list, entry].slice(-ACTIVITY_RING)),
    key,
  )
}

function parseActivity(json: string | null | undefined): ActivityEntry[] {
  try {
    const parsed: unknown = JSON.parse(json ?? '[]')
    return Array.isArray(parsed) ? (parsed as ActivityEntry[]) : []
  } catch {
    return []
  }
}

/** Newest-first brief lines for the last 25 entries, e.g. "- 3m ago, exec: npm test → exit 0". */
export function activityLines(json: string | null | undefined, now = Date.now()): string[] {
  return parseActivity(json)
    .slice(-ACTIVITY_BRIEF)
    .reverse()
    .map((e) => `- ${formatAge(e.t, now)} ago, ${String(e.tool)}: ${String(e.summary)}`)
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 3)}...` : s
}

function resultText(result: ToolResult): string {
  return (result.content ?? []).map((c) => ('text' in c ? c.text : '')).join('\n')
}

/** Workspace-relative path with forward slashes (absolute paths outside ws are kept). */
function relPath(p: string, ws: string): string {
  const norm = p.replace(/\\/g, '/')
  const base = ws.replace(/\\/g, '/').replace(/\/+$/, '')
  return base && foldPath(norm).startsWith(`${foldPath(base)}/`)
    ? norm.slice(base.length + 1)
    : norm
}

function urlWithoutQuery(raw: string): string {
  try {
    const u = new URL(raw)
    return `${u.origin}${u.pathname}`
  } catch {
    return clip(raw.split(/[?#]/)[0] ?? '', 120)
  }
}

/**
 * Derives a compact activity entry from a tool call without the model. Returns undefined for
 * calls that are not logged. Never throws.
 */
export function summarizeActivity(
  tool: string,
  args: Record<string, unknown>,
  result: ToolResult,
  ws: string,
): ActivityEntry | undefined {
  try {
    const base = canonWorkspace(ws)
    const text = resultText(result)
    const act = args.action
    let summary: string | undefined
    if (tool === 'code_patch') {
      const files: string[] = []
      for (const line of text.split('\n')) {
        const m = /^([AMD]) (.+?) \((?:new file|\+\d|-\d)/.exec(line)
        if (m) files.push(`${m[1]} ${relPath(m[2] ?? '', base)}`)
      }
      if (files.length === 0 && Array.isArray(args.files)) {
        for (const f of args.files) {
          const p = (f as { path?: unknown } | null)?.path
          if (typeof p === 'string') files.push(`edit ${relPath(p, base)}`)
        }
      }
      summary =
        files.length === 0
          ? 'patch'
          : files.length > 3
            ? `${files.slice(0, 3).join(', ')} (+${files.length - 3} more)`
            : files.join(', ')
    } else if (tool === 'exec' && act === 'run') {
      const cmd = redactProcessCommand(String(args.command ?? '')).slice(0, 100)
      const code = /exit code (-?\d+)/.exec(text)
      const status = /running in background/.test(text)
        ? 'running'
        : code
          ? `exit ${code[1]}`
          : 'done'
      summary = `${cmd} → ${status}`
    } else if (tool === 'exec' && act === 'checks') {
      const verdicts: string[] = []
      for (const line of text.split('\n')) {
        const m = /^(PASS|FAIL) \(.*?\): (.+)$/.exec(line)
        if (m) verdicts.push(`${redactProcessCommand(m[2] ?? '').slice(0, 40)} ${m[1]}`)
      }
      summary = verdicts.join(', ') || 'checks'
    } else if (tool === 'artifact' && act === 'upload_url') {
      summary = `upload ${relPath(String(args.path ?? '?'), base)}`
    } else if (tool === 'browser' && act === 'goto') {
      summary = `goto ${urlWithoutQuery(String(args.url ?? ''))}`
    }
    if (summary === undefined) return undefined
    return { t: Date.now(), tool, summary: clip(summary, ACTIVITY_SUMMARY_MAX) }
  } catch {
    return undefined
  }
}

export function getHandoff(db: HarnessDb, workspace: string, task = ''): HandoffRow | undefined {
  if (task) {
    return db
      .prepare('SELECT * FROM workspace_tasks WHERE workspace = ? AND task = ?')
      .get(canonWorkspace(workspace), task) as HandoffRow | undefined
  }
  return db
    .prepare('SELECT * FROM workspace_handoff WHERE workspace = ?')
    .get(canonWorkspace(workspace)) as HandoffRow | undefined
}

/** Named task lanes of a workspace, newest first. */
export function listTasks(
  db: HarnessDb,
  workspace: string,
): ReadonlyArray<HandoffRow & { readonly task: string }> {
  return db
    .prepare('SELECT * FROM workspace_tasks WHERE workspace = ? ORDER BY updated_at DESC')
    .all(canonWorkspace(workspace)) as unknown as ReadonlyArray<HandoffRow & { task: string }>
}

export function latestHandoff(db: HarnessDb, withinMs?: number): HandoffRow | undefined {
  const since = withinMs === undefined ? 0 : Date.now() - withinMs
  return db
    .prepare(
      'SELECT * FROM workspace_handoff WHERE updated_at >= ? ORDER BY updated_at DESC LIMIT 1',
    )
    .get(since) as HandoffRow | undefined
}

/** One-line pointer for initialize instructions, or '' when nothing recent. */
export function recentWorkLine(db: HarnessDb): string {
  let row: HandoffRow | undefined
  try {
    row = latestHandoff(db, RECENT_MS)
  } catch {
    return ''
  }
  if (!row) return ''
  const focus = (row.focus ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) || 'no focus set'
  return `Recent work: ${row.workspace} — ${focus} (${formatAge(row.updated_at)} ago). If the user asks to continue/resume earlier work, call workflow(action="resume").`
}
