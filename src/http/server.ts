/**
 * Dual-plane HTTP Harness Server implementing strict pre-parse security guards, OAuth, MCP, and Admin planes.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { HarnessDb } from '../db/db.ts'
import type { Logger } from '../log.ts'
import type { McphConfig } from '../types.ts'
import type { AdminHandler } from './admin.ts'
import type { ArtifactStore } from './artifacts.ts'
import { MAX_ARTIFACT_BYTES } from './artifacts.ts'
import type { McpHandler } from './mcp.ts'
import type { OAuthService } from './oauth.ts'

/**
 * Parses the request target against a fixed base (the Host header is validated separately), so a
 * malformed target can never throw out of the request callback. Only origin-form paths are accepted.
 */
function parseRequestUrl(req: IncomingMessage): URL | null {
  const target = req.url ?? '/'
  if (!target.startsWith('/') || target.startsWith('//')) return null
  try {
    return new URL(target, 'http://127.0.0.1')
  } catch {
    return null
  }
}

export class HttpHarnessServer {
  private config: McphConfig
  private oauth: OAuthService
  private mcpHandler: McpHandler
  private adminHandler: AdminHandler
  private artifactStore?: ArtifactStore
  private logger?: Logger
  private refreshTailscaleHostname?: () => Promise<string | undefined>
  private tsRefreshCooldownMs: number
  private tsRefreshInFlight: Promise<string | undefined> | null = null
  private lastTsRefreshAt = 0
  private publicServer: Server | null = null
  private adminServer: Server | null = null
  private boundPublicPort = 0
  private boundAdminPort = 0

  constructor(options: {
    readonly config: McphConfig
    readonly oauth: OAuthService
    readonly mcpHandler: McpHandler
    readonly adminHandler: AdminHandler
    readonly artifactStore?: ArtifactStore
    readonly logger?: Logger
    readonly refreshTailscaleHostname?: () => Promise<string | undefined>
    readonly tsRefreshCooldownMs?: number
  }) {
    this.config = options.config
    this.oauth = options.oauth
    this.mcpHandler = options.mcpHandler
    this.adminHandler = options.adminHandler
    this.artifactStore = options.artifactStore
    this.logger = options.logger
    this.refreshTailscaleHostname = options.refreshTailscaleHostname
    this.tsRefreshCooldownMs = options.tsRefreshCooldownMs ?? 10_000
  }

  /**
   * Lazily re-detect the local Tailscale DNS name if startup happened before Tailscale came online.
   * Deduplicates concurrent callers and enforces a cooldown so rejected hosts cannot spam subprocesses.
   */
  public refreshTailscaleHost(): Promise<string | undefined> {
    if (this.config.tailscaleHostname) return Promise.resolve(this.config.tailscaleHostname)
    const refresh = this.refreshTailscaleHostname
    if (!refresh) return Promise.resolve(undefined)
    if (this.tsRefreshInFlight) return this.tsRefreshInFlight
    if (this.lastTsRefreshAt > 0 && Date.now() - this.lastTsRefreshAt < this.tsRefreshCooldownMs) {
      return Promise.resolve(undefined)
    }
    this.lastTsRefreshAt = Date.now()
    const pending = (async (): Promise<string | undefined> => {
      try {
        const raw = await refresh()
        const host = raw?.trim().replace(/\.+$/, '').toLowerCase() || undefined
        if (host) {
          this.config.tailscaleHostname = host
          this.artifactStore?.setPublicBaseUrl(`https://${host}`)
          this.logger?.info('tailscale_hostname_detected', { tailscaleHostname: host })
        }
        return host
      } catch {
        return undefined
      } finally {
        this.tsRefreshInFlight = null
      }
    })()
    this.tsRefreshInFlight = pending
    return pending
  }

  /** Exact host:port (no prefix matching) for the ports this process actually bound. */
  private isAllowedHost(hostHeader: string): boolean {
    const normalized = hostHeader.toLowerCase()
    const port = String(this.boundPublicPort || this.config.publicPort)
    if (normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`) return true
    const dev = this.config.devHost?.toLowerCase()
    if (dev && normalized === dev) return true
    const ts = this.config.tailscaleHostname?.toLowerCase()
    if (ts) return normalized === ts || normalized === `${ts}:443`
    return (
      this.config.allowNoTailscale === true && /^[a-z0-9.-]+\.ts\.net(:443)?$/i.test(normalized)
    )
  }

  /** Exact configured origins only; no substring matching. */
  private isAllowedOrigin(origin: string): boolean {
    const normalized = origin.toLowerCase()
    const port = String(this.boundPublicPort || this.config.publicPort)
    const exact = new Set([
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      'https://gemini.google.com',
      'https://claude.ai',
    ])
    const dev = this.config.devHost?.toLowerCase()
    if (dev) {
      exact.add(`http://${dev}`)
      exact.add(`https://${dev}`)
    }
    const ts = this.config.tailscaleHostname?.toLowerCase()
    if (ts) exact.add(`https://${ts}`)
    if (exact.has(normalized)) return true
    return (
      !ts &&
      this.config.allowNoTailscale === true &&
      /^https:\/\/[a-z0-9.-]+\.ts\.net$/i.test(normalized)
    )
  }

  private validatePublicRequestGuard(req: IncomingMessage): {
    readonly status?: number
    readonly message?: string
    readonly url?: URL
  } {
    const method = req.method ?? 'GET'

    if (['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS'].indexOf(method) === -1) {
      return { status: 405, message: 'Method Not Allowed' }
    }

    const hostHeader = req.headers['host'] ?? ''
    if (!this.isAllowedHost(hostHeader)) {
      return { status: 403, message: 'Forbidden Host' }
    }

    const urlObj = parseRequestUrl(req)
    if (!urlObj) return { status: 400, message: 'Bad Request' }
    const pathname = urlObj.pathname

    const allowedPaths = [
      '/mcp',
      '/artifacts',
      '/oauth/register',
      '/oauth/authorize',
      '/oauth/token',
      '/oauth/revoke',
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-authorization-server',
      '/healthz',
    ]

    const isAllowedPath = allowedPaths.some((p) => pathname === p || pathname.startsWith(`${p}/`))
    if (!isAllowedPath) {
      return { status: 404, message: 'Not Found' }
    }

    if ((method === 'PUT' || method === 'HEAD') && !pathname.startsWith('/artifacts/')) {
      return { status: 405, message: 'Method Not Allowed' }
    }

    const origin = req.headers['origin']
    if (origin && (pathname === '/mcp' || pathname === '/oauth/authorize')) {
      const validOrigin = this.isAllowedOrigin(origin)

      if (!validOrigin) {
        return { status: 403, message: 'Forbidden Origin' }
      }
    }

    const contentLength = req.headers['content-length']
    const maxBodyBytes = pathname.startsWith('/artifacts/') ? MAX_ARTIFACT_BYTES : 2 * 1024 * 1024
    if (contentLength) {
      const len = parseInt(contentLength, 10)
      if (Number.isInteger(len) && len > maxBodyBytes) {
        return { status: 413, message: 'Payload Too Large' }
      }
    }

    if (method === 'POST') {
      const contentType = req.headers['content-type'] ?? ''
      if (pathname === '/mcp' || pathname === '/oauth/register') {
        if (!contentType.includes('application/json')) {
          return { status: 415, message: 'Unsupported Media Type: expected application/json' }
        }
      } else if (pathname === '/oauth/token' || pathname === '/oauth/revoke') {
        if (
          !contentType.includes('application/x-www-form-urlencoded') &&
          !contentType.includes('application/json')
        ) {
          return { status: 415, message: 'Unsupported Media Type' }
        }
      }
    }

    return { url: urlObj }
  }

  private handlePublic(req: IncomingMessage, res: ServerResponse): void {
    const guard = this.validatePublicRequestGuard(req)
    const hostHeader = req.headers.host ?? ''
    if (
      guard.status === 403 &&
      guard.message === 'Forbidden Host' &&
      !this.config.tailscaleHostname &&
      !this.config.allowNoTailscale &&
      this.refreshTailscaleHostname &&
      /^[a-z0-9.-]+\.ts\.net(:443)?$/i.test(hostHeader)
    ) {
      const finish = () => {
        try {
          this.dispatchPublic(req, res)
        } catch {
          if (!res.headersSent) {
            res.writeHead(400, { 'Content-Type': 'text/plain' })
            res.end('Bad Request')
          } else {
            res.end()
          }
        }
      }
      void this.refreshTailscaleHost().then(finish, finish)
      return
    }
    this.dispatchPublic(req, res, guard)
  }

  private dispatchPublic(
    req: IncomingMessage,
    res: ServerResponse,
    precomputedGuard?: {
      readonly status?: number
      readonly message?: string
      readonly url?: URL
    },
  ): void {
    const guard = precomputedGuard ?? this.validatePublicRequestGuard(req)
    if (guard.status) {
      res.writeHead(guard.status, { 'Content-Type': 'text/plain' })
      res.end(guard.message ?? 'Error')
      return
    }

    const urlObj = guard.url
    if (!urlObj) {
      res.writeHead(400, { 'Content-Type': 'text/plain' })
      res.end('Bad Request')
      return
    }
    const pathname = urlObj.pathname

    if (pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok', uptime: process.uptime() }))
      return
    }

    if (pathname.startsWith('/oauth') || pathname.startsWith('/.well-known')) {
      this.oauth
        .handleRequest(req, res, urlObj)
        .then((handled) => {
          if (!handled && !res.headersSent) {
            res.writeHead(404, { 'Content-Type': 'text/plain' })
            res.end('Not Found')
          }
        })
        .catch(() => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/plain' })
            res.end('Internal Server Error')
          }
        })
      return
    }

    if (pathname === '/mcp') {
      this.mcpHandler.handleRequest(req, res).catch(() => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain' })
          res.end('Internal Server Error')
        } else {
          res.end()
        }
      })
      return
    }

    if (pathname.startsWith('/artifacts/') && this.artifactStore) {
      this.artifactStore.handleRequest(req, res, pathname).catch(() => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain' })
          res.end('Internal Server Error')
        }
      })
      return
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('Not Found')
  }

  private isAdminHost(hostHeader: string): boolean {
    const port = String(this.boundAdminPort || this.config.adminPort)
    return hostHeader === `127.0.0.1:${port}` || hostHeader === `localhost:${port}`
  }

  public start(): Promise<{ readonly publicPort: number; readonly adminPort: number }> {
    return new Promise((resolve, reject) => {
      this.publicServer = createServer((req, res) => {
        try {
          this.handlePublic(req, res)
        } catch {
          if (!res.headersSent) {
            res.writeHead(400, { 'Content-Type': 'text/plain' })
            res.end('Bad Request')
          } else {
            res.end()
          }
        }
      })

      this.adminServer = createServer((req, res) => {
        try {
          if (!this.isAdminHost(req.headers.host ?? '')) {
            res.writeHead(403, { 'Content-Type': 'text/plain' })
            res.end('Forbidden Host')
            return
          }
          this.adminHandler.handleRequest(req, res).catch(() => {
            if (!res.headersSent) {
              res.writeHead(500, { 'Content-Type': 'text/plain' })
              res.end('Internal Server Error')
            }
          })
        } catch {
          if (!res.headersSent) {
            res.writeHead(400, { 'Content-Type': 'text/plain' })
            res.end('Bad Request')
          }
        }
      })

      let pubListening = false
      let adminListening = false
      let actualPubPort = this.config.publicPort
      let actualAdminPort = this.config.adminPort

      this.publicServer.listen(this.config.publicPort, '127.0.0.1', () => {
        const addr = this.publicServer?.address()
        if (addr && typeof addr === 'object') {
          actualPubPort = addr.port
          this.boundPublicPort = addr.port
        }
        pubListening = true
        if (adminListening) {
          resolve({ publicPort: actualPubPort, adminPort: actualAdminPort })
        }
      })

      this.adminServer.listen(this.config.adminPort, '127.0.0.1', () => {
        const addr = this.adminServer?.address()
        if (addr && typeof addr === 'object') {
          actualAdminPort = addr.port
          this.boundAdminPort = addr.port
        }
        adminListening = true
        if (pubListening) {
          resolve({ publicPort: actualPubPort, adminPort: actualAdminPort })
        }
      })

      this.publicServer.on('error', (err) => reject(err))
      this.adminServer.on('error', (err) => reject(err))
    })
  }

  public close(): Promise<void> {
    return new Promise((resolve) => {
      let closedCount = 0
      const checkDone = () => {
        closedCount++
        if (closedCount >= 2) resolve()
      }

      if (this.publicServer) {
        this.publicServer.close(() => checkDone())
      } else {
        checkDone()
      }

      if (this.adminServer) {
        this.adminServer.close(() => checkDone())
      } else {
        checkDone()
      }
    })
  }
}
