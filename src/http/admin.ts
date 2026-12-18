/**
 * Admin handler providing secure cookie auth, bootstrap token links, OAuth consent approval, and dashboard APIs.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { type LiveConfigPatch, updateConfigValues } from '../config.ts'
import type { HarnessDb } from '../db/db.ts'
import { HarnessError } from '../errors.ts'
import type { JobManager } from '../jobs/jobs.ts'
import type { PolicyGate } from '../policy/gate.ts'
import {
  discoverSkills,
  loadGlobalRules,
  loadWorkspaceInstructions,
  MCPH_RULES_MAX_BYTES,
  mcphRulesPath,
  saveMcphRules,
} from '../skills/skills.ts'
import type { ToolRegistry } from '../tools/registry.ts'
import type { McphConfig } from '../types.ts'
import { readBody } from './body.ts'
import type { OAuthService } from './oauth.ts'
import { renderDashboardPage, renderLoginPage } from './pages.ts'

/**
 * Applied to every admin HTML page: no framing (clickjacking), no caching of dashboard state, and a
 * strict CSP. Only the page's own nonce-tagged script/style may run; nothing external can load.
 */
function htmlHeaders(nonce: string): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': [
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      `style-src 'nonce-${nonce}'`,
      "connect-src 'self'",
      "img-src 'self' data:",
      "form-action 'self'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
  }
}

const newNonce = (): string => randomBytes(16).toString('base64')

/** Server-side admin sessions last this long from login (fixed, not sliding). */
const SESSION_TTL_MS = 12 * 3600_000
const ADMIN_BODY_MAX = 2 * 1024 * 1024

/** Steps are model-written JSON: keep only short string titles/statuses so the payload stays bounded. */
function parseSteps(json: unknown): Array<{ title: string; status: string }> {
  if (typeof json !== 'string') return []
  try {
    const arr: unknown = JSON.parse(json)
    if (!Array.isArray(arr)) return []
    return arr.slice(0, 50).map((s: any) => ({
      title: String(s?.title ?? '').slice(0, 200),
      status: String(s?.status ?? '').slice(0, 30),
    }))
  } catch {
    return []
  }
}

export class AdminHandler {
  /** In-memory only: sessions die with the process, so a restart signs everyone out. */
  private readonly sessions = new Map<string, number>()
  private readonly sessionTtlMs: number
  private db: HarnessDb
  private adminPort: number
  private gate: PolicyGate
  private oauth: OAuthService
  private jobs: JobManager
  private config?: McphConfig
  private registry?: ToolRegistry
  private onToolsChanged?: () => void

  constructor(options: {
    readonly db: HarnessDb
    readonly adminPort: number
    readonly gate: PolicyGate
    readonly oauth: OAuthService
    readonly jobs: JobManager
    readonly sessionTtlMs?: number
    readonly config?: McphConfig
    readonly registry?: ToolRegistry
    readonly onToolsChanged?: () => void
  }) {
    this.sessionTtlMs = options.sessionTtlMs ?? SESSION_TTL_MS
    this.db = options.db
    this.adminPort = options.adminPort
    this.gate = options.gate
    this.oauth = options.oauth
    this.jobs = options.jobs
    this.config = options.config
    this.registry = options.registry
    this.onToolsChanged = options.onToolsChanged
    this.ensureMetaSecrets()
  }

  private ensureMetaSecrets(): void {
    const existingSecret = this.db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get('admin_cookie_secret') as { value?: string } | undefined
    if (!existingSecret) {
      const secret = randomBytes(32).toString('hex')
      this.db
        .prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
        .run('admin_cookie_secret', secret)
    }
  }

  private getCookieSecret(): string {
    const row = this.db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get('admin_cookie_secret') as { value?: string } | undefined
    return row?.value ?? randomBytes(32).toString('hex')
  }

  private signCookie(val: string): string {
    const secret = this.getCookieSecret()
    const sig = createHash('sha256').update(`${val}.${secret}`).digest('hex')
    return `${val}.${sig}`
  }

  /** Valid only if the HMAC checks out AND the session id is live and unexpired server-side. */
  private verifyCookie(signed: string | undefined): boolean {
    if (!signed) return false
    const idx = signed.lastIndexOf('.')
    if (idx === -1) return false
    const val = signed.slice(0, idx)
    const sig = signed.slice(idx + 1)
    const expectedSig = createHash('sha256')
      .update(`${val}.${this.getCookieSecret()}`)
      .digest('hex')
    if (sig.length !== expectedSig.length) return false
    try {
      if (!timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expectedSig, 'hex'))) return false
    } catch {
      return false
    }
    const expiresAt = this.sessions.get(val)
    if (expiresAt === undefined) return false
    if (expiresAt <= Date.now()) {
      this.sessions.delete(val)
      return false
    }
    return true
  }

  /** True while an authenticated admin dashboard session or live approval stream is active. */
  public hasActiveOwner(): boolean {
    const now = Date.now()
    for (const [id, exp] of this.sessions) if (exp <= now) this.sessions.delete(id)
    return this.sessions.size > 0 || this.gate.hasApprovalListeners()
  }

  /** Mint a random 32-byte session id, remember it server-side, and return the signed cookie value. */
  private createSession(): string {
    const now = Date.now()
    for (const [id, exp] of this.sessions) if (exp <= now) this.sessions.delete(id)
    const id = randomBytes(32).toString('hex')
    this.sessions.set(id, now + this.sessionTtlMs)
    return this.signCookie(id)
  }

  private sessionCookieHeader(signed: string, req: IncomingMessage): string {
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''
    return `mcph_admin=${signed}; HttpOnly; SameSite=Strict; Path=/${secure}`
  }

  private parseCookies(req: IncomingMessage): Record<string, string> {
    const list: Record<string, string> = {}
    const cookieHeader = req.headers.cookie
    if (!cookieHeader) return list
    for (const cookie of cookieHeader.split(';')) {
      const parts = cookie.split('=')
      const name = parts[0]?.trim()
      const val = parts[1]?.trim()
      if (name && val) {
        list[name] = decodeURIComponent(val)
      }
    }
    return list
  }

  public static createBootstrapLink(
    db: HarnessDb,
    adminPort: number,
    ttlMs = 600_000,
  ): { readonly url: string; readonly token: string; readonly expiresAt: number } {
    const token = randomBytes(32).toString('hex')
    const hash = createHash('sha256').update(token).digest('hex')
    const expiresAt = Date.now() + ttlMs

    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
      'admin_bootstrap_hash',
      hash,
    )
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
      'admin_bootstrap_expires_at',
      String(expiresAt),
    )

    return {
      url: `http://127.0.0.1:${adminPort}/login?token=${token}`,
      token,
      expiresAt,
    }
  }

  private async parseBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const body = await readBody(req, ADMIN_BODY_MAX)
    const contentType = req.headers['content-type'] ?? ''
    if (contentType.includes('application/json')) {
      try {
        const parsed = JSON.parse(body || '{}')
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {}
      } catch {
        return {}
      }
    }
    const result: Record<string, unknown> = {}
    for (const [k, v] of new URLSearchParams(body).entries()) result[k] = v
    return result
  }

  /**
   * CSRF token bound to the signed session cookie. Unauthenticated pages get none, so a token
   * scraped from the login page cannot authorize state-changing calls.
   */
  private csrfForSession(signedCookie: string): string {
    return createHmac('sha256', this.getCookieSecret()).update(`csrf:${signedCookie}`).digest('hex')
  }

  private verifyCsrfToken(token: string | undefined, signedCookie: string | undefined): boolean {
    if (!token || !signedCookie) return false
    const expected = Buffer.from(this.csrfForSession(signedCookie), 'utf8')
    const given = Buffer.from(token, 'utf8')
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  /** JSON for the dashboard's fetch() calls (Accept: application/json), a redirect for plain form posts. */
  private respondAction(
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    error?: string,
  ): void {
    if (req.headers['accept']?.includes('application/json')) {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(error ? { error } : { success: true }))
    } else {
      res.writeHead(302, { Location: '/' })
      res.end()
    }
  }

  private currentSettings(): Record<string, unknown> | null {
    if (!this.config) return null
    return {
      policyMode: this.config.policyMode,
      enableCodeMode: this.config.enableCodeMode,
      toolProfile: this.config.toolProfile ?? 'full',
      disabledTools: [...(this.config.disabledTools ?? [])],
      outputCompaction: this.config.outputCompaction ?? 'off',
      driftNudges: this.config.driftNudges === true,
      paused: this.config.paused === true,
      policyBypass: [...(this.config.policyBypass ?? [])],
      tools: this.registry?.listAllTools() ?? [],
    }
  }

  private currentRulesSnapshot(): Record<string, unknown> | null {
    if (!this.config) return null
    const rulesPath = mcphRulesPath(this.config.dataDir)
    let customRules = ''
    try {
      if (existsSync(rulesPath)) customRules = readFileSync(rulesPath, 'utf8')
    } catch {}
    const globalRules = loadGlobalRules()
    const workspaceRules = loadWorkspaceInstructions(
      [this.config.defaultCwd ?? process.cwd()],
      2500,
    )
    const skills = discoverSkills(this.config.skillDirs, this.config.defaultCwd).map((s) => ({
      name: s.name,
      description: s.description,
      sourcePath: s.sourcePath,
    }))
    return { customRules, rulesPath, globalRules, workspaceRules, skills }
  }

  private buildMetrics(): Record<string, unknown> {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS totalCalls,
           COALESCE(SUM(raw_bytes), 0) AS totalRawBytes,
           COALESCE(SUM(result_bytes), 0) AS totalResultBytes,
           COALESCE(SUM(CASE WHEN raw_bytes IS NOT NULL AND result_bytes IS NOT NULL AND raw_bytes > result_bytes THEN raw_bytes - result_bytes ELSE 0 END), 0) AS bytesSaved,
           SUM(CASE WHEN tool_name = 'execute_code' THEN 1 ELSE 0 END) AS codeModeRuns,
           SUM(CASE WHEN call_id LIKE '%:cm_%' THEN 1 ELSE 0 END) AS codeModeInnerCalls
         FROM calls`,
      )
      .get() as {
      totalCalls?: number
      totalRawBytes?: number
      totalResultBytes?: number
      bytesSaved?: number
      codeModeRuns?: number
      codeModeInnerCalls?: number
    }
    let spillFiles = 0
    let spillBytes = 0
    if (this.config) {
      const spillDir = join(this.config.dataDir, 'spill')
      try {
        if (existsSync(spillDir)) {
          for (const name of readdirSync(spillDir)) {
            try {
              const st = statSync(join(spillDir, name))
              if (st.isFile()) {
                spillFiles++
                spillBytes += st.size
              }
            } catch {}
          }
        }
      } catch {}
    }
    const cmRuns = Number(row?.codeModeRuns ?? 0)
    const cmInner = Number(row?.codeModeInnerCalls ?? 0)
    return {
      totalCalls: Number(row?.totalCalls ?? 0),
      totalRawBytes: Number(row?.totalRawBytes ?? 0),
      totalResultBytes: Number(row?.totalResultBytes ?? 0),
      bytesSaved: Number(row?.bytesSaved ?? 0),
      spillFiles,
      spillBytes,
      codeModeRuns: cmRuns,
      codeModeInnerCalls: cmInner,
      avgInnerCallsPerCodeMode: cmRuns > 0 ? Number((cmInner / cmRuns).toFixed(2)) : 0,
    }
  }

  /** Everything the dashboard shows. Large columns (call results, plan markdown) are deliberately left out. */
  private buildState(): Record<string, unknown> {
    const all = (sql: string): unknown[] => this.db.prepare(sql).all()
    const handoffs = (
      all(
        `SELECT h.workspace, h.family_id, h.client_id, h.focus, h.steps_json, h.note, h.updated_at,
                c.client_name, f.subject
           FROM workspace_handoff h
           LEFT JOIN oauth_clients c ON c.client_id = h.client_id
           LEFT JOIN oauth_families f ON f.family_id = h.family_id
          ORDER BY h.updated_at DESC LIMIT 30`,
      ) as Array<Record<string, unknown>>
    ).map(({ steps_json, ...rest }) => ({ ...rest, steps: parseSteps(steps_json) }))
    return {
      serverTime: Date.now(),
      pendingConsents: this.oauth.listPendingConsents(),
      pendingApprovals: all(
        `SELECT approval_id, session_id, tool_name, tier, summary, consequences_json, created_at, expires_at
           FROM approvals WHERE status = 'pending' ORDER BY created_at DESC`,
      ),
      families: all(
        `SELECT f.family_id, f.client_id, f.subject, f.scope, f.created_at, c.client_name,
                (SELECT MAX(s.last_seen_at) FROM mcp_sessions s WHERE s.family_id = f.family_id) AS last_seen_at,
                (SELECT COUNT(*) FROM mcp_sessions s WHERE s.family_id = f.family_id AND s.closed_at IS NULL) AS open_sessions
           FROM oauth_families f LEFT JOIN oauth_clients c ON c.client_id = f.client_id
          WHERE f.revoked_at IS NULL ORDER BY f.created_at DESC`,
      ),
      sessions: all(
        `SELECT session_id, family_id, cwd, created_at, last_seen_at FROM mcp_sessions
          WHERE closed_at IS NULL ORDER BY last_seen_at DESC`,
      ),
      recentCalls: all(
        `SELECT call_id, session_id, tool_name, outcome, error_code, result_bytes, raw_bytes, started_at, ended_at
           FROM calls ORDER BY started_at DESC LIMIT 30`,
      ),
      recentAudit: all('SELECT * FROM audit ORDER BY ts DESC LIMIT 30'),
      jobs: this.jobs.list(),
      handoffs,
      settings: this.currentSettings(),
      metrics: this.buildMetrics(),
      rules: this.currentRulesSnapshot(),
    }
  }

  private consumeBootstrapToken(token: string | undefined | null): boolean {
    if (!token) return false
    const hash = createHash('sha256').update(token).digest('hex')
    const storedHashRow = this.db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get('admin_bootstrap_hash') as { value?: string } | undefined
    const expiresRow = this.db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get('admin_bootstrap_expires_at') as { value?: string } | undefined
    const expiresAt = expiresRow ? Number(expiresRow.value) : 0
    if (storedHashRow?.value !== hash || Date.now() >= expiresAt) return false
    this.db
      .prepare('DELETE FROM meta WHERE key IN (?, ?)')
      .run('admin_bootstrap_hash', 'admin_bootstrap_expires_at')
    return true
  }

  /**
   * Checks the local admin host and accepts POSTs only from the dashboard origin.
   * HTTPS is accepted for tailnet access. The initial login uses a single-use bootstrap token before a CSRF token exists.
   */
  public async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET'

    const host = req.headers.host ?? ''
    if (!/^(127\.0\.0\.1|localhost):\d{1,5}$/.test(host)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' })
      res.end('Forbidden Host')
      return
    }

    let urlObj: URL
    try {
      const target = req.url ?? '/'
      if (!target.startsWith('/') || target.startsWith('//')) throw new Error('bad target')
      urlObj = new URL(target, `http://${host}`)
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain' })
      res.end('Bad Request')
      return
    }
    const pathname = urlObj.pathname

    if (method === 'POST') {
      const origin = req.headers.origin
      const fetchSite = req.headers['sec-fetch-site']
      const crossOrigin =
        origin !== undefined && origin !== `http://${host}` && origin !== `https://${host}`
      const crossSite = fetchSite !== undefined && fetchSite !== 'same-origin'
      if (crossOrigin || crossSite) {
        res.writeHead(403, { 'Content-Type': 'text/plain' })
        res.end('Forbidden Origin')
        return
      }
    }

    const cookies = this.parseCookies(req)
    const sessionCookie = cookies['mcph_admin']
    const isAuthenticated = this.verifyCookie(sessionCookie)

    if (pathname === '/login' && method === 'GET') {
      if (this.consumeBootstrapToken(urlObj.searchParams.get('token'))) {
        const signed = this.createSession()
        res.writeHead(302, {
          'Set-Cookie': this.sessionCookieHeader(signed, req),
          Location: '/',
        })
        res.end()
        return
      }

      const nonce = newNonce()
      const html = renderLoginPage({ csrfToken: '', nonce })
      res.writeHead(200, htmlHeaders(nonce))
      res.end(html)
      return
    }

    if (pathname === '/login' && method === 'POST') {
      const body = await this.parseBody(req)
      if (this.consumeBootstrapToken(typeof body.token === 'string' ? body.token : undefined)) {
        const signed = this.createSession()
        res.writeHead(302, {
          'Set-Cookie': this.sessionCookieHeader(signed, req),
          Location: '/',
        })
        res.end()
      } else {
        const nonce = newNonce()
        const html = renderLoginPage({
          csrfToken: '',
          nonce,
          error: 'That sign-in link is invalid, expired or already used.',
        })
        res.writeHead(401, htmlHeaders(nonce))
        res.end(html)
      }
      return
    }

    if (pathname === '/logout' && method === 'POST') {
      const sid = sessionCookie?.slice(0, sessionCookie.lastIndexOf('.'))
      if (isAuthenticated && sid) this.sessions.delete(sid)
      res.writeHead(302, {
        'Set-Cookie': `mcph_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${
          req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''
        }`,
        Location: '/login',
      })
      res.end()
      return
    }

    if (!isAuthenticated) {
      res.writeHead(302, { Location: '/login' })
      res.end()
      return
    }

    if (pathname === '/' && method === 'GET') {
      const nonce = newNonce()
      const html = renderDashboardPage({
        csrfToken: this.csrfForSession(sessionCookie ?? ''),
        nonce,
        state: this.buildState(),
      })
      res.writeHead(200, htmlHeaders(nonce))
      res.end(html)
      return
    }

    if (pathname === '/api/state' && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(this.buildState()))
      return
    }

    if (pathname === '/api/events' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      res.write(': connected\n\n')

      const unsubscribe = this.gate.subscribeApprovals((event) => {
        res.write(`data: ${JSON.stringify(event)}\n\n`)
      })

      const timer = setInterval(() => {
        res.write(': keepalive\n\n')
      }, 15000)

      req.on('close', () => {
        clearInterval(timer)
        unsubscribe()
      })
      return
    }

    if (pathname === '/api/rules' && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(this.currentRulesSnapshot() ?? {}))
      return
    }

    if (pathname === '/api/audit/export' && method === 'GET') {
      const format = urlObj.searchParams.get('format') === 'csv' ? 'csv' : 'json'
      const rows = this.db
        .prepare(
          'SELECT audit_id, ts, session_id, actor, action, target, outcome, detail_json FROM audit ORDER BY ts DESC LIMIT 5000',
        )
        .all() as Array<Record<string, unknown>>
      if (format === 'csv') {
        const csvCell = (val: unknown): string => {
          const s = val === null || val === undefined ? '' : String(val)
          const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s
          return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
        }
        const headers = [
          'audit_id',
          'ts',
          'session_id',
          'actor',
          'action',
          'target',
          'outcome',
          'detail_json',
        ]
        const lines = [
          headers.join(','),
          ...rows.map((r) => headers.map((h) => csvCell(r[h])).join(',')),
        ]
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="mcph-audit.csv"',
          'Cache-Control': 'no-store',
        })
        res.end(lines.join('\r\n'))
        return
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="mcph-audit.json"',
        'Cache-Control': 'no-store',
      })
      res.end(JSON.stringify(rows, null, 2))
      return
    }

    let postBody: Record<string, unknown> = {}
    if (method === 'POST') {
      postBody = await this.parseBody(req)
      const csrfHeader =
        typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : undefined
      const csrfBody = typeof postBody['_csrf'] === 'string' ? postBody['_csrf'] : undefined
      if (!this.verifyCsrfToken(csrfHeader ?? csrfBody, sessionCookie)) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'INVALID_CSRF' }))
        return
      }
    }

    if (pathname === '/api/oauth/consent' && method === 'POST') {
      const txId = typeof postBody['tx_id'] === 'string' ? postBody['tx_id'] : ''
      const decision = postBody['decision']
      if (decision !== 'approve' && decision !== 'deny') {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'INVALID_DECISION' }))
        return
      }
      const result = this.oauth.decideConsent(txId, decision, 'admin')
      if (req.headers['accept']?.includes('application/json')) {
        const status = result === 'ok' ? 200 : result === 'not_found' ? 404 : 409
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify(result === 'ok' ? { success: true } : { error: result.toUpperCase() }),
        )
      } else {
        res.writeHead(302, { Location: '/' })
        res.end()
      }
      return
    }

    const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/(approve|deny)$/)
    if (approvalMatch && method === 'POST') {
      const approvalId = approvalMatch[1]
      const action = approvalMatch[2] === 'approve' ? 'approved' : 'denied'
      if (approvalId) {
        this.gate.resolveApproval(approvalId, action, 'admin')
        if (req.headers['accept']?.includes('application/json')) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true }))
        } else {
          res.writeHead(302, { Location: '/' })
          res.end()
        }
        return
      }
    }

    const familyRevokeMatch = pathname.match(/^\/api\/families\/([^/]+)\/revoke$/)
    if (familyRevokeMatch && method === 'POST') {
      const familyId = familyRevokeMatch[1]
      if (familyId) {
        const ok = this.oauth.revokeFamily(familyId, 'admin')
        this.respondAction(req, res, ok ? 200 : 404, ok ? undefined : 'NOT_FOUND')
        return
      }
    }

    if (pathname === '/api/jobs/kill-all' && method === 'POST') {
      await this.jobs.dispose()
      this.respondAction(req, res, 200)
      return
    }

    const jobKillMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/kill$/)
    if (jobKillMatch && method === 'POST') {
      try {
        await this.jobs.kill(jobKillMatch[1] ?? '')
        this.respondAction(req, res, 200)
      } catch (err) {
        if (!(err instanceof HarnessError)) throw err
        this.respondAction(req, res, 404, 'NOT_FOUND')
      }
      return
    }

    if (pathname === '/api/settings' && method === 'POST') {
      if (!this.config) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'SETTINGS_UNAVAILABLE' }))
        return
      }
      const patch: LiveConfigPatch = {}
      let toolsChanged = false
      if (postBody.policyMode !== undefined) {
        if (postBody.policyMode !== 'turbo' && postBody.policyMode !== 'strict') {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'INVALID_POLICY_MODE' }))
          return
        }
        patch.policyMode = postBody.policyMode
      }
      if (postBody.enableCodeMode !== undefined) {
        if (typeof postBody.enableCodeMode !== 'boolean') {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'INVALID_ENABLE_CODE_MODE' }))
          return
        }
        if (postBody.enableCodeMode !== this.config.enableCodeMode) toolsChanged = true
        patch.enableCodeMode = postBody.enableCodeMode
      }
      if (postBody.toolProfile !== undefined) {
        if (
          postBody.toolProfile !== 'full' &&
          postBody.toolProfile !== 'coding' &&
          postBody.toolProfile !== 'web'
        ) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'INVALID_TOOL_PROFILE' }))
          return
        }
        if (postBody.toolProfile !== (this.config.toolProfile ?? 'full')) toolsChanged = true
        patch.toolProfile = postBody.toolProfile
      }
      if (postBody.disabledTools !== undefined) {
        if (
          !Array.isArray(postBody.disabledTools) ||
          postBody.disabledTools.some((x) => typeof x !== 'string' || x.trim() === '')
        ) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'INVALID_DISABLED_TOOLS' }))
          return
        }
        toolsChanged = true
        patch.disabledTools = [...postBody.disabledTools]
      }
      if (postBody.outputCompaction !== undefined) {
        if (postBody.outputCompaction !== 'off' && postBody.outputCompaction !== 'on') {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'INVALID_OUTPUT_COMPACTION' }))
          return
        }
        patch.outputCompaction = postBody.outputCompaction
      }
      if (postBody.driftNudges !== undefined) {
        if (typeof postBody.driftNudges !== 'boolean') {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'INVALID_DRIFT_NUDGES' }))
          return
        }
        patch.driftNudges = postBody.driftNudges
      }
      await updateConfigValues(this.config, patch)
      this.db
        .prepare(
          'INSERT INTO audit (ts, session_id, actor, action, target, outcome, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(Date.now(), null, 'admin', 'config:update', 'settings', 'ok', JSON.stringify(patch))
      if (toolsChanged) this.onToolsChanged?.()
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, settings: this.currentSettings() }))
      return
    }

    if (pathname === '/api/control/pause' && method === 'POST') {
      if (!this.config) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'SETTINGS_UNAVAILABLE' }))
        return
      }
      if (typeof postBody.paused !== 'boolean') {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'INVALID_PAUSED' }))
        return
      }
      const paused = postBody.paused
      await updateConfigValues(this.config, { paused })
      if (paused) await this.jobs.dispose()
      this.db
        .prepare(
          'INSERT INTO audit (ts, session_id, actor, action, target, outcome, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          Date.now(),
          null,
          'admin',
          paused ? 'control:pause' : 'control:resume',
          'all_tools',
          'ok',
          JSON.stringify({ paused }),
        )
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, paused }))
      return
    }

    if (pathname === '/api/rules' && method === 'POST') {
      if (!this.config) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'RULES_UNAVAILABLE' }))
        return
      }
      const rawContent =
        typeof postBody.content === 'string'
          ? postBody.content
          : typeof postBody.rules === 'string'
            ? postBody.rules
            : undefined
      if (rawContent === undefined) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'INVALID_RULES' }))
        return
      }
      const bytes = Buffer.byteLength(rawContent, 'utf8')
      if (bytes > MCPH_RULES_MAX_BYTES) {
        res.writeHead(413, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'RULES_TOO_LARGE', maxBytes: MCPH_RULES_MAX_BYTES }))
        return
      }
      await saveMcphRules(this.config.dataDir, rawContent)
      this.db
        .prepare(
          'INSERT INTO audit (ts, session_id, actor, action, target, outcome, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(Date.now(), null, 'admin', 'rules:update', 'rules.md', 'ok', JSON.stringify({ bytes }))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, bytes }))
      return
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('Not Found')
  }
}
