/**
 * OAuth 2.0 Authorization Server and Protected Resource implementation for mcph.
 */

import { createHash, randomBytes, randomInt } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { HarnessDb } from '../db/db.ts'
import type { Logger } from '../log.ts'
import { escapeHtml } from '../retention/ansi.ts'
import type { McphConfig } from '../types.ts'
import { readBody } from './body.ts'
import { type CimdMetadata, fetchCimdMetadata, isCimdClientId } from './cimd.ts'
import type { ConsentDialogInfo, ConsentDialogResult } from './toast.ts'

export interface BearerInfo {
  readonly familyId: string
  readonly clientId: string
  readonly scope: string
  readonly subject: string
  readonly expiresAt: number
}

/** Out-of-band owner prompt (native popup). Resolving 'approve'/'deny' decides the consent. */
export type ConsentPrompt = (
  info: ConsentDialogInfo,
  opts: { readonly timeoutMs: number; readonly signal?: AbortSignal },
) => Promise<ConsentDialogResult>

export interface PendingConsentView {
  readonly txId: string
  readonly clientName: string
  readonly clientId: string
  readonly redirectHost: string
  /** Full redirect URI (not just the host) so the owner sees exactly where the code is sent. */
  readonly redirectUri: string
  /** True for DCR/CIMD clients: anyone could have registered them, so treat the name as unverified. */
  readonly selfRegistered: boolean
  readonly scope: string
  readonly matchCode: string
  readonly createdAt: number
  readonly expiresAt: number
  readonly popup: boolean
}

interface PendingMeta {
  readonly clientName: string
  readonly clientId: string
  readonly redirectHost: string
  readonly redirectUri: string
  readonly selfRegistered: boolean
  readonly scope: string
  readonly matchCode: string
  readonly createdAt: number
  readonly expiresAt: number
  /** True while a native popup is open for this tx. */
  popup: boolean
  abort?: AbortController
}

interface TxRow {
  readonly tx_id: string
  readonly client_id: string
  readonly redirect_uri: string
  readonly state: string | null
  readonly scope: string
  readonly code_challenge: string
  readonly status: string
  readonly expires_at: number
}

const TX_TTL_MS = 600_000
const TX_ID_RE = /^tx_[0-9a-f]{32}$/
/** No 0/O/1/I/L: the code is read off one screen and compared with another. */
const MATCH_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const RATE_WINDOW_MS = 600_000
const AUTHORIZE_MAX_PER_WINDOW = 10
const REGISTER_MAX_PER_WINDOW = 20
/** A stuck owner popup frees its slot after this, even if the prompt ignores its timeout. */
const POPUP_MAX_MS = 120_000
const SCOPES_SUPPORTED = ['mcph'] as const
const SCOPE_MAX_LEN = 256
/** PKCE S256 challenge: base64url of a SHA-256 digest, always 43 chars (RFC 7636 section 4.2). */
const CODE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/
/** RFC 7636 section 4.1 code_verifier: 43-128 unreserved chars. */
const CODE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/
const NO_STORE_JSON = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
} as const

/** https anywhere; plain http only to loopback. Shared by DCR, CIMD and the consent redirect. */
export function isAllowedRedirectUri(uri: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(uri)
  } catch {
    return false
  }
  if (parsed.hash !== '' || uri.includes('#') || parsed.username !== '' || parsed.password !== '') {
    return false
  }
  if (parsed.protocol === 'https:') return true
  return (
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
  )
}

/** Space-separated, de-duplicated, drawn only from SCOPES_SUPPORTED. Missing or empty means the default. */
function parseScope(raw: string | null): string | null {
  const text = (raw ?? '').trim()
  if (!text) return SCOPES_SUPPORTED.join(' ')
  if (text.length > SCOPE_MAX_LEN) return null
  const tokens = [...new Set(text.split(/\s+/))]
  const supported = SCOPES_SUPPORTED as readonly string[]
  return tokens.every((t) => supported.includes(t)) ? tokens.join(' ') : null
}

function parseBasicClientAuth(header: string | undefined) {
  const encoded = header?.match(/^Basic ([A-Za-z0-9+/]+={0,2})$/i)?.[1]
  if (!encoded) return null
  const decoded = Buffer.from(encoded, 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  if (colon < 1) return null
  try {
    return {
      clientId: decodeURIComponent(decoded.slice(0, colon).replaceAll('+', ' ')),
      secret: decodeURIComponent(decoded.slice(colon + 1).replaceAll('+', ' ')),
    }
  } catch {
    return null
  }
}

/**
 * Behind Tailscale Serve/Funnel every request arrives from loopback and the proxy sets
 * X-Forwarded-For, so key the rate limits by that address when the socket is loopback.
 * Uses the final forwarded peer supplied by the trusted proxy.
 */
function clientIpOf(req: IncomingMessage): string {
  const socketIp = req.socket.remoteAddress ?? 'unknown'
  if (socketIp === '127.0.0.1' || socketIp === '::1' || socketIp === '::ffff:127.0.0.1') {
    const xff = req.headers['x-forwarded-for']
    const last = (Array.isArray(xff) ? xff.join(',') : xff)?.split(',').pop()?.trim()
    if (last) return last
  }
  return socketIp
}

function newMatchCode(): string {
  let out = ''
  for (let i = 0; i < 6; i++) out += MATCH_ALPHABET[randomInt(MATCH_ALPHABET.length)]
  return out
}

export interface OAuthFamilyView {
  readonly familyId: string
  readonly clientId: string
  readonly subject: string
  readonly scope: string
  readonly createdAt: number
  readonly revokedAt: number | null
}

const GRACE_CACHE_TTL_MS = 300_000

interface GraceCacheItem {
  readonly responseJson: string
  readonly expiresAt: number
}

export class OAuthService {
  private readonly db: HarnessDb
  private readonly config: McphConfig
  private readonly getPublicBaseUrl: (req: IncomingMessage) => string
  private readonly consentPrompt?: ConsentPrompt
  private readonly logger?: Logger
  private readonly graceCache = new Map<string, GraceCacheItem>()
  /** In-memory only: match codes and owner decisions die with the process (pending tx expire on restart). */
  private readonly pendingMeta = new Map<string, PendingMeta>()
  private readonly approvedTx = new Set<string>()
  private readonly authorizeHits = new Map<string, number[]>()
  private readonly registerHits = new Map<string, number[]>()
  private popupAc: AbortController | undefined
  private readonly cimdFetch: (clientId: string) => Promise<CimdMetadata>
  /** Clients from config (plus the built-in Gemini one); everything else is self-registered. */
  private readonly configuredClientIds: ReadonlySet<string>

  constructor(options: {
    readonly db: HarnessDb
    readonly config: McphConfig
    readonly getPublicBaseUrl: (req: IncomingMessage) => string
    readonly consentPrompt?: ConsentPrompt
    readonly logger?: Logger
    readonly cimdFetch?: (clientId: string) => Promise<CimdMetadata>
  }) {
    this.db = options.db
    this.cimdFetch = options.cimdFetch ?? ((id) => fetchCimdMetadata(id))
    this.configuredClientIds = new Set([
      'google-gemini-web',
      ...options.config.staticClients.map((c) => c.clientId),
    ])
    this.config = options.config
    this.getPublicBaseUrl = options.getPublicBaseUrl
    this.consentPrompt = options.consentPrompt
    this.logger = options.logger

    this.seedClients()
  }

  private seedClients(): void {
    const clients = [...this.config.staticClients]
    const hasGemini = clients.some((c) => c.clientId === 'google-gemini-web')
    if (!hasGemini) {
      clients.push({
        clientId: 'google-gemini-web',
        clientName: 'Google Gemini Web',
        redirectUris: [
          'https://gemini.google.com/customize/connectors/callback',
          'https://gemini.google.com/oauth/callback',
        ],
        authMethod: 'none',
      })
    }

    const stmt = this.db.prepare(`
      INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, auth_method, secret_hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(client_id) DO UPDATE SET
        client_name = excluded.client_name,
        redirect_uris_json = excluded.redirect_uris_json,
        auth_method = excluded.auth_method,
        secret_hash = COALESCE(excluded.secret_hash, oauth_clients.secret_hash)
    `)

    this.db.tx(() => {
      const now = Date.now()
      for (const client of clients) {
        stmt.run(
          client.clientId,
          client.clientName,
          JSON.stringify(client.redirectUris),
          client.authMethod,
          client.secretHashHex ?? null,
          now,
        )
      }
    })
  }

  /**
   * Validate incoming Bearer token from Authorization header.
   */
  validateBearerToken(authHeader: string | undefined): BearerInfo | null {
    if (!authHeader) return null
    const trimmed = authHeader.trim()
    let token = trimmed
    if (trimmed.includes(' ')) {
      const parts = trimmed.split(' ')
      if (parts.length !== 2 || parts[0]?.toLowerCase() !== 'bearer') return null
      token = parts[1] ?? ''
    }
    if (!token) return null

    const tokenHash = createHash('sha256').update(token).digest('hex')
    const now = Date.now()

    const row = this.db
      .prepare(
        `
      SELECT t.family_id, t.client_id, t.scope, f.subject, t.expires_at, t.revoked_at as token_revoked, f.revoked_at as family_revoked
      FROM oauth_tokens t
      JOIN oauth_families f ON f.family_id = t.family_id
      WHERE t.token_hash = ? AND t.token_type = 'access'
    `,
      )
      .get(tokenHash) as
      | {
          family_id: string
          client_id: string
          scope: string
          subject: string
          expires_at: number
          token_revoked: number | null
          family_revoked: number | null
        }
      | undefined

    if (!row) return null
    if (row.token_revoked !== null || row.family_revoked !== null) return null
    if (row.expires_at <= now) return null

    return {
      familyId: row.family_id,
      clientId: row.client_id,
      scope: row.scope,
      subject: row.subject,
      expiresAt: row.expires_at,
    }
  }

  /**
   * Revoke an entire family and its tokens.
   */
  revokeFamily(familyId: string, actor = 'admin'): boolean {
    const now = Date.now()
    this.db.tx(() => {
      this.db
        .prepare(
          `UPDATE oauth_families SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?`,
        )
        .run(now, familyId)
      this.db
        .prepare(`UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?`)
        .run(now, familyId)
    })

    this.logger?.info('oauth_family_revoked', { familyId, actor })
    return true
  }

  /**
   * List all OAuth families.
   */
  listFamilies(): readonly OAuthFamilyView[] {
    const rows = this.db
      .prepare(
        `
      SELECT family_id, client_id, subject, scope, created_at, revoked_at
      FROM oauth_families
      ORDER BY created_at DESC
    `,
      )
      .all() as unknown as readonly {
      family_id: string
      client_id: string
      subject: string
      scope: string
      created_at: number
      revoked_at: number | null
    }[]

    return rows.map((r) => ({
      familyId: r.family_id,
      clientId: r.client_id,
      subject: r.subject,
      scope: r.scope,
      createdAt: r.created_at,
      revokedAt: r.revoked_at,
    }))
  }

  /** Per-key sliding-window cap (consent creation, DCR) so a remote caller cannot flood the owner. */
  private allowRate(hitsMap: Map<string, number[]>, key: string, max: number): boolean {
    const now = Date.now()
    const cutoff = now - RATE_WINDOW_MS
    if (hitsMap.size > 1000) {
      for (const [k, v] of hitsMap) {
        if ((v[v.length - 1] ?? 0) <= cutoff) hitsMap.delete(k)
      }
    }
    const hits = (hitsMap.get(key) ?? []).filter((t) => t > cutoff)
    if (hits.length >= max) {
      hitsMap.set(key, hits)
      return false
    }
    hits.push(now)
    hitsMap.set(key, hits)
    return true
  }

  /**
   * True while a native consent popup is on the owner's desktop. Read-only: the desktop tool
   * refuses input during this window so a connected model cannot click "Yes" itself.
   */
  hasActiveConsentPrompt(): boolean {
    return this.popupAc !== undefined
  }

  /** Abort any open owner popup (call on shutdown). */
  close(): void {
    this.popupAc?.abort()
    this.popupAc = undefined
  }

  private getTx(txId: string): TxRow | undefined {
    return this.db
      .prepare(
        `SELECT tx_id, client_id, redirect_uri, state, scope, code_challenge, status, expires_at
         FROM oauth_auth_tx WHERE tx_id = ?`,
      )
      .get(txId) as TxRow | undefined
  }

  private forgetTx(txId: string): void {
    this.pendingMeta.delete(txId)
    this.approvedTx.delete(txId)
  }

  private expireTx(txId: string): void {
    this.db
      .prepare(`UPDATE oauth_auth_tx SET status = 'expired' WHERE tx_id = ? AND status = 'pending'`)
      .run(txId)
    this.pendingMeta.get(txId)?.abort?.abort()
    this.forgetTx(txId)
  }

  /** Open the native approve/deny popup unless one is already showing. */
  private launchPopup(txId: string, meta: PendingMeta): void {
    if (!this.consentPrompt || this.popupAc) return
    const ac = new AbortController()
    this.popupAc = ac
    meta.popup = true
    meta.abort = ac
    const release = (): void => {
      if (this.popupAc === ac) this.popupAc = undefined
      if (meta.abort === ac) {
        meta.popup = false
        meta.abort = undefined
      }
    }
    const cap = setTimeout(() => {
      ac.abort()
      release()
    }, POPUP_MAX_MS)
    cap.unref()
    const info: ConsentDialogInfo = {
      clientName: meta.clientName,
      clientId: meta.clientId,
      redirectHost: meta.redirectHost,
      redirectUri: meta.redirectUri,
      selfRegistered: meta.selfRegistered,
      scope: meta.scope,
      matchCode: meta.matchCode,
    }
    let pending: Promise<ConsentDialogResult>
    try {
      pending = this.consentPrompt(info, {
        timeoutMs: Math.min(POPUP_MAX_MS, Math.max(1, meta.expiresAt - Date.now())),
        signal: ac.signal,
      })
    } catch {
      pending = Promise.resolve('unavailable')
    }
    pending
      .catch((): ConsentDialogResult => 'unavailable')
      .then((result) => {
        clearTimeout(cap)
        release()
        if (result !== 'approve' && result !== 'deny') return
        try {
          this.decideConsent(txId, result, 'popup')
        } catch (err) {
          this.logger?.warn('oauth_popup_decision_failed', { txId, error: String(err) })
        }
      })
      .catch(() => {})
  }

  /** Pending, unexpired, not-yet-approved consents (for the admin dashboard). */
  listPendingConsents(): readonly PendingConsentView[] {
    const now = Date.now()
    const views: PendingConsentView[] = []
    for (const [txId, meta] of this.pendingMeta) {
      const tx = this.getTx(txId)
      if (!tx || tx.status !== 'pending' || tx.expires_at <= now) {
        if (tx?.status === 'pending') this.expireTx(txId)
        else this.forgetTx(txId)
        continue
      }
      if (this.approvedTx.has(txId)) continue
      views.push({
        txId,
        clientName: meta.clientName,
        clientId: meta.clientId,
        redirectHost: meta.redirectHost,
        redirectUri: meta.redirectUri,
        selfRegistered: meta.selfRegistered,
        scope: meta.scope,
        matchCode: meta.matchCode,
        createdAt: meta.createdAt,
        expiresAt: meta.expiresAt,
        popup: meta.popup,
      })
    }
    return views.sort((a, b) => b.createdAt - a.createdAt)
  }

  /**
   * Record the owner's decision. Deny finalizes immediately; approve only marks the tx so the
   * next status poll mints the authorization code exactly once.
   */
  decideConsent(
    txId: string,
    decision: 'approve' | 'deny',
    actor = 'admin',
  ): 'ok' | 'not_found' | 'expired' | 'decided' {
    const tx = TX_ID_RE.test(txId) ? this.getTx(txId) : undefined
    if (!tx) return 'not_found'
    if (tx.status !== 'pending' || this.approvedTx.has(txId)) return 'decided'
    if (tx.expires_at <= Date.now()) {
      this.expireTx(txId)
      return 'expired'
    }
    const abort = this.pendingMeta.get(txId)?.abort
    if (decision === 'deny') {
      this.db
        .prepare(
          `UPDATE oauth_auth_tx SET status = 'denied' WHERE tx_id = ? AND status = 'pending'`,
        )
        .run(txId)
      this.forgetTx(txId)
    } else {
      this.approvedTx.add(txId)
    }
    abort?.abort()
    this.logger?.info('oauth_consent_decided', { txId, clientId: tx.client_id, decision, actor })
    return 'ok'
  }

  private consentStatus(tx: TxRow): Record<string, unknown> {
    if (!isAllowedRedirectUri(tx.redirect_uri)) {
      return { status: 'error', error: 'invalid_redirect_uri' }
    }
    if (tx.status === 'denied') {
      const redir = new URL(tx.redirect_uri)
      redir.searchParams.set('error', 'access_denied')
      if (tx.state) redir.searchParams.set('state', tx.state)
      return { status: 'denied', redirect: redir.toString() }
    }
    if (tx.status === 'expired') return { status: 'expired' }
    if (tx.status !== 'pending') return { status: 'completed' }

    const now = Date.now()
    if (tx.expires_at <= now) {
      this.expireTx(tx.tx_id)
      return { status: 'expired' }
    }
    if (!this.approvedTx.has(tx.tx_id)) {
      return { status: 'pending', popup: this.pendingMeta.get(tx.tx_id)?.popup ?? false }
    }

    const familyId = `fam_${randomBytes(16).toString('hex')}`
    const rawCode = `mcp_code_${randomBytes(24).toString('hex')}`
    const codeHash = createHash('sha256').update(rawCode).digest('hex')
    const minted = this.db.tx(() => {
      const upd = this.db
        .prepare(
          `UPDATE oauth_auth_tx SET status = 'completed' WHERE tx_id = ? AND status = 'pending'`,
        )
        .run(tx.tx_id)
      if (Number(upd.changes) !== 1) return false
      this.db
        .prepare(
          `INSERT INTO oauth_families (family_id, client_id, subject, scope, created_at)
           VALUES (?, ?, 'owner', ?, ?)`,
        )
        .run(familyId, tx.client_id, tx.scope, now)
      this.db
        .prepare(
          `INSERT INTO oauth_codes (code_hash, tx_id, client_id, family_id, redirect_uri, code_challenge, scope, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          codeHash,
          tx.tx_id,
          tx.client_id,
          familyId,
          tx.redirect_uri,
          tx.code_challenge,
          tx.scope,
          now + 60_000,
          now,
        )
      return true
    })
    this.forgetTx(tx.tx_id)
    if (!minted) return { status: 'completed' }

    const redir = new URL(tx.redirect_uri)
    redir.searchParams.set('code', rawCode)
    if (tx.state) redir.searchParams.set('state', tx.state)
    return { status: 'approved', redirect: redir.toString() }
  }

  /**
   * Handle incoming OAuth and .well-known HTTP requests.
   */
  async handleRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const pathname = url.pathname
    const method = req.method ?? 'GET'
    const publicBase = this.getPublicBaseUrl(req)

    if (
      (pathname === '/.well-known/oauth-protected-resource' ||
        pathname === '/.well-known/oauth-protected-resource/mcp') &&
      method === 'GET'
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          resource: `${publicBase}/mcp`,
          authorization_servers: [publicBase],
          bearer_methods_supported: ['header'],
          scopes_supported: [...SCOPES_SUPPORTED],
        }),
      )
      return true
    }

    if (pathname === '/.well-known/oauth-authorization-server' && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          issuer: publicBase,
          authorization_endpoint: `${publicBase}/oauth/authorize`,
          token_endpoint: `${publicBase}/oauth/token`,
          registration_endpoint: `${publicBase}/oauth/register`,
          revocation_endpoint: `${publicBase}/oauth/revoke`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          scopes_supported: [...SCOPES_SUPPORTED],
          token_endpoint_auth_methods_supported: [
            'none',
            'client_secret_post',
            'client_secret_basic',
          ],
          client_id_metadata_document_supported: true,
        }),
      )
      return true
    }

    if (pathname === '/oauth/register' && method === 'POST') {
      try {
        const body = await parseBody(req)
        const redirectUris = body['redirect_uris']
        const clientName = body['client_name']
        const authMethod = body['token_endpoint_auth_method'] ?? 'none'

        if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
          res.writeHead(400, NO_STORE_JSON)
          res.end(JSON.stringify({ error: 'invalid_redirect_uri' }))
          return true
        }

        for (const uri of redirectUris) {
          if (typeof uri !== 'string' || !isAllowedRedirectUri(uri)) {
            res.writeHead(400, NO_STORE_JSON)
            res.end(JSON.stringify({ error: 'invalid_redirect_uri' }))
            return true
          }
        }

        if (!this.allowRate(this.registerHits, clientIpOf(req), REGISTER_MAX_PER_WINDOW)) {
          res.writeHead(429, { ...NO_STORE_JSON, 'Retry-After': '60' })
          res.end(JSON.stringify({ error: 'rate_limit_exceeded' }))
          return true
        }

        if (typeof clientName !== 'string' || !clientName.trim()) {
          res.writeHead(400, NO_STORE_JSON)
          res.end(JSON.stringify({ error: 'invalid_client_metadata' }))
          return true
        }

        if (
          authMethod !== 'none' &&
          authMethod !== 'client_secret_post' &&
          authMethod !== 'client_secret_basic'
        ) {
          res.writeHead(400, NO_STORE_JSON)
          res.end(JSON.stringify({ error: 'invalid_client_metadata' }))
          return true
        }

        const clientId = `mcp_client_${randomBytes(12).toString('hex')}`
        let secretHex: string | null = null
        let secretPlain: string | null = null

        if (authMethod !== 'none') {
          secretPlain = `mcp_sec_${randomBytes(24).toString('hex')}`
          secretHex = createHash('sha256').update(secretPlain).digest('hex')
        }

        const now = Date.now()
        this.db
          .prepare(
            `
          INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, auth_method, secret_hash, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `,
          )
          .run(clientId, clientName, JSON.stringify(redirectUris), authMethod, secretHex, now)

        const respObj: Record<string, unknown> = {
          client_id: clientId,
          client_name: clientName,
          redirect_uris: redirectUris,
          token_endpoint_auth_method: authMethod,
        }
        if (secretPlain) {
          respObj['client_secret'] = secretPlain
        }

        res.writeHead(201, NO_STORE_JSON)
        res.end(JSON.stringify(respObj))
        return true
      } catch (err: unknown) {
        res.writeHead(400, NO_STORE_JSON)
        res.end(JSON.stringify({ error: 'invalid_request', error_description: String(err) }))
        return true
      }
    }

    if (pathname === '/oauth/authorize' && method === 'GET') {
      const responseType = url.searchParams.get('response_type')
      const clientId = url.searchParams.get('client_id')
      const redirectUri = url.searchParams.get('redirect_uri')
      const scope = parseScope(url.searchParams.get('scope'))
      const codeChallenge = url.searchParams.get('code_challenge')
      const codeChallengeMethod = url.searchParams.get('code_challenge_method') ?? 'S256'
      const state = url.searchParams.get('state')

      if (
        responseType !== 'code' ||
        !clientId ||
        !redirectUri ||
        !codeChallenge ||
        !CODE_CHALLENGE_RE.test(codeChallenge) ||
        codeChallengeMethod !== 'S256' ||
        (state && state.length > 8192)
      ) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_request' }))
        return true
      }

      if (scope === null) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_scope' }))
        return true
      }

      if (!this.allowRate(this.authorizeHits, clientIpOf(req), AUTHORIZE_MAX_PER_WINDOW)) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' })
        res.end(JSON.stringify({ error: 'rate_limit_exceeded' }))
        return true
      }

      let clientRow = this.db
        .prepare(
          `SELECT client_id, client_name, redirect_uris_json FROM oauth_clients WHERE client_id = ?`,
        )
        .get(clientId) as
        | { client_id: string; client_name: string; redirect_uris_json: string }
        | undefined

      if (!clientRow && isCimdClientId(clientId)) {
        try {
          const cimd = await this.cimdFetch(clientId)
          if (!cimd.redirectUris.every((u) => isAllowedRedirectUri(u))) {
            throw new Error('CIMD redirect_uri not allowed')
          }
          const now = Date.now()
          this.db
            .prepare(
              `
            INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, auth_method, created_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(client_id) DO UPDATE SET
              client_name = excluded.client_name,
              redirect_uris_json = excluded.redirect_uris_json
          `,
            )
            .run(clientId, cimd.clientName, JSON.stringify(cimd.redirectUris), cimd.authMethod, now)

          clientRow = {
            client_id: clientId,
            client_name: cimd.clientName,
            redirect_uris_json: JSON.stringify(cimd.redirectUris),
          }
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              error: 'invalid_client',
              error_description: 'Failed to fetch or validate CIMD',
            }),
          )
          return true
        }
      }

      if (!clientRow) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_client' }))
        return true
      }

      let validUris: string[] = []
      try {
        validUris = JSON.parse(clientRow.redirect_uris_json) as string[]
      } catch {
        validUris = []
      }

      // A CIMD loopback callback can register the path before the client picks its listening port.
      const loopbackCallback =
        isCimdClientId(clientId) &&
        !this.config.staticClients.some((client) => client.clientId === clientId) &&
        isAllowedRedirectUri(redirectUri) &&
        validUris.includes(
          redirectUri.replace(/^(http:\/\/(?:127\.0\.0\.1|localhost)):\d+(?=\/)/, '$1'),
        )
      if (!validUris.includes(redirectUri) && !loopbackCallback) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'invalid_redirect_uri' }))
        return true
      }

      const txId = `tx_${randomBytes(16).toString('hex')}`
      const now = Date.now()
      const expiresAt = now + TX_TTL_MS
      const matchCode = newMatchCode()

      this.db
        .prepare(
          `
        INSERT INTO oauth_auth_tx (tx_id, client_id, redirect_uri, state, scope, code_challenge, code_challenge_method, status, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
      `,
        )
        .run(
          txId,
          clientId,
          redirectUri,
          state ?? null,
          scope,
          codeChallenge,
          codeChallengeMethod,
          now,
          expiresAt,
        )

      let redirectHost = redirectUri
      try {
        redirectHost = new URL(redirectUri).host
      } catch {}
      const meta: PendingMeta = {
        clientName: clientRow.client_name,
        clientId,
        redirectHost,
        redirectUri,
        selfRegistered: !this.configuredClientIds.has(clientId),
        scope,
        matchCode,
        createdAt: now,
        expiresAt,
        popup: false,
      }
      this.pendingMeta.set(txId, meta)
      this.launchPopup(txId, meta)

      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
      })
      res.end(renderConsentWaitingPage(txId, meta))
      return true
    }

    if (pathname === '/oauth/authorize/status' && method === 'GET') {
      const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
      const txId = url.searchParams.get('tx_id') ?? ''
      const tx = TX_ID_RE.test(txId) ? this.getTx(txId) : undefined
      if (!tx) {
        res.writeHead(404, headers)
        res.end(JSON.stringify({ status: 'unknown' }))
        return true
      }
      res.writeHead(200, headers)
      res.end(JSON.stringify(this.consentStatus(tx)))
      return true
    }

    if (pathname === '/oauth/token' && method === 'POST') {
      try {
        const body = await parseBody(req)
        const grantType = typeof body['grant_type'] === 'string' ? body['grant_type'] : ''

        if (body.client_assertion !== undefined || body.client_assertion_type !== undefined) {
          res.writeHead(401, NO_STORE_JSON)
          res.end(JSON.stringify({ error: 'invalid_client' }))
          return true
        }

        const authorization = req.headers.authorization
        const basic = parseBasicClientAuth(authorization)
        const bodyClientId = typeof body.client_id === 'string' ? body.client_id : ''
        const clientId = basic?.clientId ?? bodyClientId
        if (clientId && (grantType === 'authorization_code' || grantType === 'refresh_token')) {
          const client = this.db
            .prepare('SELECT auth_method, secret_hash FROM oauth_clients WHERE client_id = ?')
            .get(clientId) as { auth_method: string; secret_hash: string | null } | undefined
          let valid = false
          if (client?.auth_method === 'none') {
            valid = !authorization
          } else if (client?.auth_method === 'client_secret_basic') {
            valid =
              !!basic &&
              (!bodyClientId || bodyClientId === clientId) &&
              createHash('sha256').update(basic.secret).digest('hex') === client.secret_hash
          } else if (client?.auth_method === 'client_secret_post') {
            const secret = body.client_secret
            valid =
              !authorization &&
              typeof secret === 'string' &&
              createHash('sha256').update(secret).digest('hex') === client.secret_hash
          }
          if (!valid) {
            res.writeHead(client ? 401 : 400, NO_STORE_JSON)
            res.end(JSON.stringify({ error: 'invalid_client' }))
            return true
          }
        }

        if (grantType === 'authorization_code') {
          const code = typeof body['code'] === 'string' ? body['code'] : ''
          const redirectUri = typeof body['redirect_uri'] === 'string' ? body['redirect_uri'] : ''
          const codeVerifier =
            typeof body['code_verifier'] === 'string' ? body['code_verifier'] : ''
          if (
            !code ||
            !redirectUri ||
            !codeVerifier ||
            !clientId ||
            !CODE_VERIFIER_RE.test(codeVerifier)
          ) {
            res.writeHead(400, NO_STORE_JSON)
            res.end(JSON.stringify({ error: 'invalid_request' }))
            return true
          }

          const codeHash = createHash('sha256').update(code).digest('hex')
          const now = Date.now()

          const codeRow = this.db
            .prepare(
              `
            SELECT code_hash, client_id, family_id, redirect_uri, code_challenge, scope, used_at, expires_at
            FROM oauth_codes WHERE code_hash = ?
          `,
            )
            .get(codeHash) as
            | {
                code_hash: string
                client_id: string
                family_id: string
                redirect_uri: string
                code_challenge: string
                scope: string
                used_at: number | null
                expires_at: number
              }
            | undefined

          if (
            !codeRow ||
            codeRow.client_id !== clientId ||
            codeRow.used_at !== null ||
            codeRow.expires_at <= now ||
            codeRow.redirect_uri !== redirectUri
          ) {
            res.writeHead(400, NO_STORE_JSON)
            res.end(JSON.stringify({ error: 'invalid_grant' }))
            return true
          }

          const verifierHash = createHash('sha256').update(codeVerifier).digest('base64url')
          if (verifierHash !== codeRow.code_challenge) {
            res.writeHead(400, NO_STORE_JSON)
            res.end(
              JSON.stringify({
                error: 'invalid_grant',
                error_description: 'PKCE verification failed',
              }),
            )
            return true
          }

          const rawAt = `mcp_at_${randomBytes(24).toString('hex')}`
          const rawRt = `mcp_rt_${randomBytes(24).toString('hex')}`
          const atHash = createHash('sha256').update(rawAt).digest('hex')
          const rtHash = createHash('sha256').update(rawRt).digest('hex')
          const atExpires = now + 3600_000
          const rtExpires = now + 30 * 86400_000

          this.db.tx(() => {
            this.db
              .prepare(`UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?`)
              .run(now, codeHash)
            this.db
              .prepare(
                `
              INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, scope, expires_at, created_at)
              VALUES (?, 'access', ?, ?, ?, ?, ?)
            `,
              )
              .run(atHash, codeRow.family_id, clientId, codeRow.scope, atExpires, now)

            this.db
              .prepare(
                `
              INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, scope, expires_at, created_at)
              VALUES (?, 'refresh', ?, ?, ?, ?, ?)
            `,
              )
              .run(rtHash, codeRow.family_id, clientId, codeRow.scope, rtExpires, now)
          })

          res.writeHead(200, NO_STORE_JSON)
          res.end(
            JSON.stringify({
              access_token: rawAt,
              token_type: 'Bearer',
              expires_in: 3600,
              refresh_token: rawRt,
              scope: codeRow.scope,
            }),
          )
          return true
        }

        if (grantType === 'refresh_token') {
          const refreshToken =
            typeof body['refresh_token'] === 'string' ? body['refresh_token'] : ''
          if (!refreshToken || !clientId) {
            res.writeHead(400, NO_STORE_JSON)
            res.end(JSON.stringify({ error: 'invalid_request' }))
            return true
          }

          const tokenHash = createHash('sha256').update(refreshToken).digest('hex')
          const now = Date.now()

          const tokRow = this.db
            .prepare(
              `
            SELECT t.token_hash, t.family_id, t.client_id, t.scope, t.revoked_at as token_revoked, f.revoked_at as family_revoked, t.used_at, t.expires_at
            FROM oauth_tokens t
            JOIN oauth_families f ON f.family_id = t.family_id
            WHERE t.token_hash = ? AND t.token_type = 'refresh'
          `,
            )
            .get(tokenHash) as
            | {
                token_hash: string
                family_id: string
                client_id: string
                scope: string
                token_revoked: number | null
                family_revoked: number | null
                used_at: number | null
                expires_at: number
              }
            | undefined

          if (
            !tokRow ||
            tokRow.client_id !== clientId ||
            tokRow.token_revoked !== null ||
            tokRow.family_revoked !== null ||
            tokRow.expires_at <= now
          ) {
            res.writeHead(400, NO_STORE_JSON)
            res.end(JSON.stringify({ error: 'invalid_grant' }))
            return true
          }

          const cacheKey = `${tokenHash}:${clientId}`

          if (tokRow.used_at !== null) {
            const age = now - tokRow.used_at
            if (age <= GRACE_CACHE_TTL_MS) {
              const cached = this.graceCache.get(cacheKey)
              if (cached && cached.expiresAt > now) {
                res.writeHead(200, NO_STORE_JSON)
                res.end(cached.responseJson)
                return true
              }
            }

            this.revokeFamily(tokRow.family_id, 'refresh_replay_detected')
            res.writeHead(400, NO_STORE_JSON)
            res.end(
              JSON.stringify({
                error: 'invalid_grant',
                error_description: 'Token reuse detected outside grace period',
              }),
            )
            return true
          }

          const rawAt = `mcp_at_${randomBytes(24).toString('hex')}`
          const rawRt = `mcp_rt_${randomBytes(24).toString('hex')}`
          const atHash = createHash('sha256').update(rawAt).digest('hex')
          const rtHash = createHash('sha256').update(rawRt).digest('hex')
          const atExpires = now + 3600_000
          const rtExpires = now + 30 * 86400_000

          this.db.tx(() => {
            this.db
              .prepare(`UPDATE oauth_tokens SET used_at = ? WHERE token_hash = ?`)
              .run(now, tokenHash)
            this.db
              .prepare(
                `
              INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, scope, parent_hash, expires_at, created_at)
              VALUES (?, 'access', ?, ?, ?, ?, ?, ?)
            `,
              )
              .run(atHash, tokRow.family_id, clientId, tokRow.scope, tokenHash, atExpires, now)

            this.db
              .prepare(
                `
              INSERT INTO oauth_tokens (token_hash, token_type, family_id, client_id, scope, parent_hash, expires_at, created_at)
              VALUES (?, 'refresh', ?, ?, ?, ?, ?, ?)
            `,
              )
              .run(rtHash, tokRow.family_id, clientId, tokRow.scope, tokenHash, rtExpires, now)
          })

          const responseObj = {
            access_token: rawAt,
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: rawRt,
            scope: tokRow.scope,
          }
          const responseJson = JSON.stringify(responseObj)

          this.graceCache.set(cacheKey, {
            responseJson,
            expiresAt: now + GRACE_CACHE_TTL_MS,
          })

          res.writeHead(200, NO_STORE_JSON)
          res.end(responseJson)
          return true
        }

        res.writeHead(400, NO_STORE_JSON)
        res.end(JSON.stringify({ error: 'unsupported_grant_type' }))
        return true
      } catch (err: unknown) {
        res.writeHead(400, NO_STORE_JSON)
        res.end(JSON.stringify({ error: 'invalid_request', error_description: String(err) }))
        return true
      }
    }

    if (pathname === '/oauth/revoke' && method === 'POST') {
      try {
        const body = await parseBody(req)
        const token = typeof body['token'] === 'string' ? body['token'] : ''
        if (token) {
          const tokenHash = createHash('sha256').update(token).digest('hex')
          const row = this.db
            .prepare(`SELECT family_id FROM oauth_tokens WHERE token_hash = ?`)
            .get(tokenHash) as { family_id: string } | undefined

          if (row) {
            this.revokeFamily(row.family_id, 'token_revocation_endpoint')
          }
        }

        res.writeHead(200, NO_STORE_JSON)
        res.end(JSON.stringify({ success: true }))
        return true
      } catch (err: unknown) {
        res.writeHead(400, NO_STORE_JSON)
        res.end(JSON.stringify({ error: 'invalid_request', error_description: String(err) }))
        return true
      }
    }

    return false
  }
}

function renderConsentWaitingPage(txId: string, meta: PendingMeta): string {
  const hint = meta.popup
    ? "A confirmation window is open on the owner's PC. You can also approve it from the admin dashboard."
    : "Open the mcph admin dashboard on the owner's PC and approve this request there."
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Approve this on your PC - mcph</title>
  <style>
    body { font-family: -apple-system, "Segoe UI", sans-serif; background: #121212; color: #e0e0e0; padding: 40px 16px; }
    .card { background: #1e1e1e; padding: 30px; border-radius: 8px; max-width: 480px; margin: auto; box-shadow: 0 4px 12px rgba(0,0,0,0.5); }
    h2 { margin-top: 0; color: #fff; }
    p, dd { color: #b0b0b0; }
    dl { margin: 16px 0; } dt { font-size: 12px; color: #777; margin-top: 10px; } dd { margin: 2px 0 0; word-break: break-all; }
    .code { font-family: Consolas, monospace; font-size: 34px; letter-spacing: 6px; text-align: center; background: #2a2a2a; border-radius: 6px; padding: 12px; color: #fff; margin: 18px 0; }
    #state { font-weight: bold; }
    .bad { color: #f44336; }
  </style>
</head>
<body>
  <div class="card">
    <h2>Approve this on your PC</h2>
    <p>A client is asking to connect to your mcph harness. Nothing happens until the owner approves it on the PC.</p>
    <dl>
      <dt>Client</dt><dd>${escapeHtml(meta.clientName)}</dd>
      <dt>Client ID</dt><dd>${escapeHtml(meta.clientId)}</dd>
      <dt>Registration</dt><dd>${escapeHtml(meta.selfRegistered ? 'Self-registered client (not verified by the owner)' : 'Configured client')}</dd>
      <dt>Returns to</dt><dd>${escapeHtml(meta.redirectUri)}</dd>
      <dt>Scope</dt><dd>${escapeHtml(meta.scope)}</dd>
    </dl>
    <p>Match code (must be the same on your PC):</p>
    <div class="code">${escapeHtml(meta.matchCode)}</div>
    <p id="hint">${escapeHtml(hint)}</p>
    <p id="state">Waiting for approval...</p>
  </div>
  <script>
    (function () {
      var txId = ${JSON.stringify(txId)};
      var stateEl = document.getElementById('state');
      var hintEl = document.getElementById('hint');
      var popupHint = "A confirmation window is open on the owner's PC. You can also approve it from the admin dashboard.";
      var dashHint = "Open the mcph admin dashboard on the owner's PC and approve this request there.";
      function go(url) { if (/^https?:/i.test(url)) location.href = url; }
      function stop(msg, bad) { stateEl.textContent = msg; if (bad) stateEl.className = 'bad'; }
      function poll() {
        fetch('/oauth/authorize/status?tx_id=' + encodeURIComponent(txId), { cache: 'no-store' })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (d.status === 'pending') {
              hintEl.textContent = d.popup ? popupHint : dashHint;
              return setTimeout(poll, 1500);
            }
            if (d.status === 'approved') { stop('Approved. Redirecting...'); return go(d.redirect); }
            if (d.status === 'denied') { stop('Denied by the owner. Redirecting...', true); return setTimeout(function () { go(d.redirect); }, 1500); }
            if (d.status === 'expired') return stop('This request expired. Start the connection again.', true);
            return stop('This request is no longer valid. Start the connection again.', true);
          })
          .catch(function () { setTimeout(poll, 3000); });
      }
      setTimeout(poll, 1500);
    })();
  </script>
</body>
</html>`
}

async function parseBody(req: IncomingMessage): Promise<Record<string, string>> {
  const data = await readBody(req, 65536)
  if ((req.headers['content-type'] ?? '').includes('application/json')) {
    return JSON.parse(data) as Record<string, string>
  }
  const obj: Record<string, string> = {}
  for (const [k, v] of new URLSearchParams(data).entries()) obj[k] = v
  return obj
}
