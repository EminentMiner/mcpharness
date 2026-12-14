/**
 * Per-(family, workspace) work sessions. Gemini Web gives no chat id and spreads one chat over
 * many pooled transports, so several chats of one Google account can only be told apart by WHERE
 * they work. Each tool call is resolved to a project folder from its explicit absolute locations;
 * state keyed by ToolContext.sessionId (Plan Mode, workflow, observations, code mode) follows.
 */

import { createHash } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { HarnessDb } from '../db/db.ts'
import { HarnessError } from '../errors.ts'
import { gitTopLevel } from '../fs/git.ts'
import { resolveInRoots } from '../fs/paths.ts'
import { foldPath } from '../platform.ts'
import { parsePatchCached } from '../policy/targets.ts'
import { canonWorkspace, formatAge, getHandoff } from '../tools/handoff.ts'
import { findFuzzyWorkspaceDir } from '../tools/host.ts'
import type { ActiveWorkspaceInfo, McphConfig, ToolScope } from '../types.ts'

export const FAMILY_SESSION_PREFIX = 'sess_family_'
export const WORKSPACE_SESSION_PREFIX = 'sess_ws_'
/** A workspace that no call touched for this long stops counting as active. */
export const WORKSPACE_IDLE_MS = 30 * 60_000

const MARKERS = [
  'package.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'requirements.txt',
  'index.html',
]

export const workspaceSessionId = (familyId: string, canon: string): string =>
  `${WORKSPACE_SESSION_PREFIX}${familyId}_${createHash('sha256').update(canon).digest('hex').slice(0, 16)}`

/** True when a client-supplied session id names a work session of a different family. */
export function isForeignWorkSession(sessionId: string, familyId: string): boolean {
  return (
    (sessionId.startsWith(FAMILY_SESSION_PREFIX) &&
      sessionId !== `${FAMILY_SESSION_PREFIX}${familyId}`) ||
    (sessionId.startsWith(WORKSPACE_SESSION_PREFIX) &&
      !sessionId.startsWith(`${WORKSPACE_SESSION_PREFIX}${familyId}_`))
  )
}

/** Creates the mcp_sessions row of a work session (same columns as the family row). */
export function ensureSessionRow(
  db: HarnessDb,
  sessionId: string,
  familyId: string,
  cwd: string,
): { family_id: string; cwd: string } {
  db.prepare(
    'INSERT OR IGNORE INTO mcp_sessions (session_id, family_id, protocol_version, cwd, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(sessionId, familyId, '2025-03-26', cwd, Date.now(), Date.now())
  return db
    .prepare('SELECT family_id, cwd FROM mcp_sessions WHERE session_id = ?')
    .get(sessionId) as { family_id: string; cwd: string }
}

const norm = (p: string): string => foldPath(resolve(p)).replace(/[\\/]+$/, '')
function contains(dir: string, p: string): boolean {
  const d = norm(dir)
  const x = norm(p)
  return x === d || x.startsWith(d + sep)
}

function nearestDir(p: string): string {
  let cur = resolve(p)
  for (;;) {
    try {
      if (statSync(cur).isDirectory()) return cur
    } catch {}
    const up = dirname(cur)
    if (up === cur) return cur
    cur = up
  }
}

interface Shape {
  /** Absolute locations named by the call (files or folders). */
  readonly locs: string[]
  /** Needs a cwd and named none: ambiguous when several projects are active. */
  readonly dependent: boolean
  /** Never mutates, so it may span projects and never activates one. */
  readonly readOnly: boolean
  /** switch_workspace target (a path or a project name). */
  readonly switchTarget?: string
}

const WORKFLOW_DEPENDENT = new Set([
  'enter_plan_mode',
  'exit_plan_mode',
  'update_steps',
  'resume',
  'finish',
])

/** Reads the explicit locations out of a tool call's arguments. Exported for tests. */
export function shapeOf(tool: string, args: Record<string, unknown>): Shape {
  const locs: string[] = []
  let relative = false
  const add = (p: unknown): void => {
    if (typeof p !== 'string' || p.trim() === '') return
    if (isAbsolute(p)) locs.push(p)
    else relative = true
  }
  const act = args.action
  if (tool === 'exec') {
    add(args.cwd)
    return {
      locs,
      readOnly: false,
      dependent: (act === 'run' || act === 'checks') && locs.length === 0,
    }
  }
  if (tool === 'code_patch') {
    if (Array.isArray(args.files)) for (const f of args.files) add((f as { path?: unknown })?.path)
    if (typeof args.patch === 'string') {
      try {
        for (const h of parsePatchCached(args.patch)) {
          add(h.path)
          if (h.kind === 'update') add(h.moveTo)
        }
      } catch {}
    }
    return { locs, readOnly: false, dependent: relative || locs.length === 0 }
  }
  if (tool === 'code_query') {
    let setsCwd = false
    const ops = Array.isArray(args.ops) ? args.ops : []
    // A job id already says which project it is, as with exec poll.
    const placed = ops.filter((op) => (op as { op?: unknown } | null)?.op !== 'job')
    if (ops.length > 0 && placed.length === 0) return { locs, readOnly: true, dependent: false }
    for (const op of placed) {
      const o = (op ?? {}) as Record<string, unknown>
      if (o.op === 'set_cwd') setsCwd = true
      const before = locs.length
      add(o.path)
      if (locs.length === before && typeof o.path !== 'string' && typeof o.glob === 'string') {
        const g = o.glob
        const base = g.split(/[*?[{]/)[0] ?? ''
        if (isAbsolute(g)) locs.push(base.replace(/[\\/][^\\/]*$/, '') || base)
        else relative = true
      } else if (locs.length === before && typeof o.path !== 'string') relative = true
    }
    return { locs, readOnly: !setsCwd, dependent: relative || locs.length === 0 }
  }
  if (tool === 'artifact') {
    add(args.path)
    return { locs, readOnly: act !== 'upload_url', dependent: relative }
  }
  if (tool === 'host') {
    if (act === 'switch_workspace' && typeof args.target === 'string') {
      return { locs, readOnly: false, dependent: false, switchTarget: args.target }
    }
    return { locs, readOnly: true, dependent: false }
  }
  if (tool === 'workflow') {
    add(args.path)
    return {
      locs,
      readOnly: !WORKFLOW_DEPENDENT.has(String(act)),
      dependent: WORKFLOW_DEPENDENT.has(String(act)) && locs.length === 0,
    }
  }
  return { locs, readOnly: true, dependent: false }
}

interface Entry {
  path: string
  lastUsed: number
}

export interface WorkspaceScopesOptions {
  readonly db: HarnessDb
  readonly config: McphConfig
  readonly now?: () => number
  readonly idleMs?: number
}

export class WorkspaceScopes {
  private readonly db: HarnessDb
  private readonly config: McphConfig
  private readonly now: () => number
  private readonly idleMs: number
  private readonly active = new Map<string, Map<string, Entry>>()
  private readonly derived = new Map<string, { ws: string; at: number }>()

  constructor(o: WorkspaceScopesOptions) {
    this.db = o.db
    this.config = o.config
    this.now = o.now ?? Date.now
    this.idleMs = o.idleMs ?? WORKSPACE_IDLE_MS
  }

  private get defaultCwd(): string {
    return this.config.defaultCwd ?? this.config.roots[0] ?? ''
  }

  /** Active projects of a family, newest first; expired ones are dropped. */
  list(familyId: string): ActiveWorkspaceInfo[] {
    const map = this.active.get(familyId)
    if (!map) return []
    const t = this.now()
    for (const [k, e] of map) if (t - e.lastUsed > this.idleMs) map.delete(k)
    return [...map.values()]
      .sort((a, b) => b.lastUsed - a.lastUsed)
      .map((e) => {
        let focus: string | undefined
        try {
          focus = getHandoff(this.db, e.path)?.focus?.slice(0, 60) || undefined
        } catch {}
        return { path: e.path, lastUsedAt: e.lastUsed, ...(focus ? { focus } : {}) }
      })
  }

  activate(familyId: string, ws: string): void {
    const map = this.active.get(familyId) ?? new Map<string, Entry>()
    this.active.set(familyId, map)
    map.set(norm(ws), { path: ws, lastUsed: this.now() })
  }

  private touch(familyId: string, ws: string): void {
    const e = this.active.get(familyId)?.get(norm(ws))
    if (e) e.lastUsed = this.now()
  }

  private isActive(familyId: string, ws: string): boolean {
    return this.list(familyId).some((a) => norm(a.path) === norm(ws))
  }

  private roots(): string[] {
    return this.config.roots.flatMap((r) => {
      try {
        return [realpathSync.native(resolve(r))]
      } catch {
        return []
      }
    })
  }

  /** Canonical absolute path inside the roots, or undefined. */
  private canonLoc(p: string, cwd: string): string | undefined {
    try {
      return resolveInRoots(p, cwd, this.config.roots, false)
    } catch {
      return undefined
    }
  }

  /** The project folder an absolute location belongs to (an active one, else derived). */
  private async workspaceOf(familyId: string, abs: string): Promise<string> {
    const act = this.list(familyId)
      .filter((a) => contains(a.path, abs))
      .sort((a, b) => b.path.length - a.path.length)[0]
    if (act) return act.path
    const start = nearestDir(abs)
    const hit = this.derived.get(norm(start))
    if (hit && this.now() - hit.at < 5 * 60_000) return hit.ws
    const roots = this.roots().map(norm)
    let ws: string | undefined
    try {
      const top = canonWorkspace(await gitTopLevel(start))
      // A repo that is a root (or above one) says nothing about which project this is.
      if (contains(top, abs) && !roots.some((r) => contains(top, r))) ws = top
    } catch {}
    if (!ws) {
      for (let d = start; ; d = dirname(d)) {
        if (roots.includes(norm(d)) || contains(d, this.defaultCwd)) break
        if (MARKERS.some((m) => existsSync(join(d, m)))) {
          ws = d
          break
        }
        if (dirname(d) === d) break
      }
    }
    ws = canonWorkspace(ws ?? start)
    this.derived.set(norm(start), { ws, at: this.now() })
    if (this.derived.size > 256) {
      const oldest = this.derived.keys().next().value
      if (oldest !== undefined) this.derived.delete(oldest)
    }
    return ws
  }

  private familyRow(familyId: string): { cwd: string } {
    const id = `${FAMILY_SESSION_PREFIX}${familyId}`
    return ensureSessionRow(this.db, id, familyId, this.defaultCwd)
  }

  private describe(list: ActiveWorkspaceInfo[]): string {
    return list
      .map(
        (a) => `${a.path} (${a.focus ?? 'no focus'}, ${formatAge(a.lastUsedAt, this.now())} ago)`,
      )
      .join('; ')
  }

  private scope(familyId: string, ws: string | undefined, cwdOverride?: string): ToolScope {
    const famId = `${FAMILY_SESSION_PREFIX}${familyId}`
    const fam = this.familyRow(familyId)
    let sessionId = famId
    let cwd = fam.cwd
    if (ws) {
      sessionId = workspaceSessionId(familyId, ws)
      const row = ensureSessionRow(this.db, sessionId, familyId, ws)
      cwd = contains(ws, row.cwd) && existsSync(row.cwd) ? row.cwd : ws
    }
    const setCwd = (next: string): void => {
      this.db.prepare('UPDATE mcp_sessions SET cwd = ? WHERE session_id = ?').run(next, famId)
      if (ws && contains(ws, next)) {
        this.db.prepare('UPDATE mcp_sessions SET cwd = ? WHERE session_id = ?').run(next, sessionId)
      } else {
        this.activate(familyId, canonWorkspace(next))
      }
    }
    return {
      sessionId,
      cwd: cwdOverride ?? cwd,
      ...(ws ? { workspace: ws } : {}),
      setCwd,
    }
  }

  /** Resolves one tool call to its work session, or throws AMBIGUOUS_WORKSPACE. */
  async resolve(
    familyId: string,
    tool: string,
    args: Record<string, unknown>,
    prefer?: string,
  ): Promise<ToolScope> {
    const shape = shapeOf(tool, args)
    const fam = this.familyRow(familyId)
    const base = fam.cwd
    const found = new Set<string>()
    const abs: string[] = [...shape.locs]
    if (shape.switchTarget !== undefined) {
      const cand = findFuzzyWorkspaceDir(shape.switchTarget, base)
      if (cand) abs.push(cand)
    }
    for (const p of abs) {
      const c = this.canonLoc(p, base)
      if (c) found.add(await this.workspaceOf(familyId, c))
    }
    let ws: string | undefined
    if (found.size > 1 && !shape.readOnly) {
      throw new HarnessError(
        `This call touches several projects: ${[...found].join(', ')}. Split it into one call per project.`,
        'AMBIGUOUS_WORKSPACE',
      )
    }
    if (found.size >= 1) {
      ws = [...found][0]
    } else if (abs.length === 0) {
      let list = this.list(familyId)
      if (list.length === 0) {
        // Rebuild after restart/expiry: the family row remembers the last project switched to.
        const last = fam.cwd
        const c = last && this.canonLoc(last, last)
        if (c && norm(c) !== norm(this.defaultCwd) && existsSync(c) && statSync(c).isDirectory()) {
          this.activate(familyId, canonWorkspace(c))
          list = this.list(familyId)
        }
      }
      if (list.length === 1) ws = list[0]?.path
      else if (list.length >= 2) {
        const pref = prefer && list.find((a) => norm(a.path) === norm(prefer))
        if (pref) ws = pref.path
        else if (shape.dependent) {
          throw new HarnessError(
            `Several projects are active on this account: ${this.describe(list)}. Pass an absolute path or \`cwd\` (exec) / \`path\` (workflow).`,
            'AMBIGUOUS_WORKSPACE',
            { data: { workspaces: list.map((a) => a.path) } },
          )
        }
      }
    }
    if (ws) {
      if (this.isActive(familyId, ws)) this.touch(familyId, ws)
      else if (!shape.readOnly) this.activate(familyId, ws)
    }
    // switch_workspace searches by name relative to where the chat was, not the new project.
    return this.scope(familyId, ws, shape.switchTarget !== undefined ? base : undefined)
  }

  /** Scope for calls that belong to no project (and for session bookkeeping). */
  familyScope(familyId: string): ToolScope {
    return this.scope(familyId, undefined)
  }
}
