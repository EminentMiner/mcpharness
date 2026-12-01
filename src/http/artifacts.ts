/**
 * Capability-signed zero-token artifact transfer bridge for remote Gemini Task computers.
 * Issues short-lived, single/bounded-use HTTPS capability URLs over Plane A.
 */

import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  type WriteStream,
} from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, dirname, extname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { ensureNativeBinary } from '../../native/build.ts'
import type { HarnessDb } from '../db/db.ts'
import { HarnessError } from '../errors.ts'
import { resolveInRoots } from '../fs/paths.ts'
import type { McphConfig } from '../types.ts'

const execFileAsync = promisify(execFile)

export const DEFAULT_ARTIFACT_TTL_S = 600
export const MAX_ARTIFACT_TTL_S = 900
export const MAX_ARTIFACT_BYTES = 256 * 1024 * 1024

interface ArtifactTicket {
  readonly mode: 'download' | 'upload'
  readonly absPath: string
  readonly sessionId: string
  readonly familyId?: string
  readonly maxBytes: number
  readonly maxUses: number
  uses: number
  readonly expiresAt: number
}

export interface MintedArtifact {
  readonly ticket: string
  readonly url: string
  readonly mode: 'download' | 'upload'
  readonly path: string
  readonly maxBytes: number
  readonly maxUses: number
  readonly expiresAt: number
}

/**
 * The longest (most specific) configured root that contains absPath, or undefined. Picking the
 * most specific root means handle verification checks the file against the narrowest allowed
 * folder, not a broad ancestor such as C:\ that happens to be listed first.
 */
export function selectMatchingRoot(absPath: string, roots: readonly string[]): string | undefined {
  const target = absPath.toLowerCase()
  let best: string | undefined
  for (const root of roots) {
    const norm = root.toLowerCase()
    const withSep = norm.endsWith('\\') || norm.endsWith('/') ? norm : `${norm}\\`
    const contains = target === norm || target.startsWith(withSep)
    if (contains && (best === undefined || root.length > best.length)) best = root
  }
  return best
}

function hashTicket(ticket: string): string {
  return createHash('sha256').update(ticket, 'utf8').digest('hex')
}

/** GETs one download link may serve: fetchers (ChatGPT's especially) hit a link several times. */
const DOWNLOAD_USES = 10
const MAX_FILE_REDIRECTS = 3

/** Inert types only (served as attachments, nosniff); anything that could run in a page stays opaque. */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
}
function contentTypeFor(path: string): string {
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream'
}

/** Keeps the file name, so whoever downloads it gets `report.pdf`, not the ticket id. */
function contentDisposition(path: string): string {
  const name = basename(path)
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

/** ChatGPT file URLs (`openai/fileParams`): https on an OpenAI host. Nothing else is fetched. */
export function isOpenAiFileUrl(url: URL): boolean {
  if (url.protocol !== 'https:' || url.username || url.password) return false
  const host = url.hostname.toLowerCase()
  return ['oaiusercontent.com', 'openai.com', 'chatgpt.com'].some(
    (d) => host === d || host.endsWith(`.${d}`),
  )
}

function closeWriteStream(ws: WriteStream): Promise<void> {
  if (ws.closed) return Promise.resolve()
  return new Promise<void>((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ws.off('close', done)
      ws.off('error', done)
      resolve()
    }
    const timer = setTimeout(done, 1000)
    ws.once('close', done)
    ws.once('error', done)
    if (!ws.destroyed) {
      ws.destroy()
    }
  })
}

/**
 * Manages capability-signed artifact tickets and serves GET/PUT /artifacts/<ticket>.
 */
export class ArtifactStore {
  private readonly db: HarnessDb
  private readonly config: McphConfig
  private readonly tickets = new Map<string, ArtifactTicket>()
  private jobwrapExeCache: string | undefined
  private publicBaseUrl: string
  private readonly fileUrlAllowed: (url: URL) => boolean

  constructor(options: {
    readonly db: HarnessDb
    readonly config: McphConfig
    readonly publicBaseUrl?: string
    /** Test seam: which file URLs saveFromUrl may fetch (default: isOpenAiFileUrl). */
    readonly fileUrlAllowed?: (url: URL) => boolean
  }) {
    this.fileUrlAllowed = options.fileUrlAllowed ?? isOpenAiFileUrl
    this.db = options.db
    this.config = options.config
    this.publicBaseUrl =
      options.publicBaseUrl ??
      (options.config.tailscaleHostname
        ? `https://${options.config.tailscaleHostname}`
        : options.config.devHost
          ? `http://${options.config.devHost}`
          : `http://127.0.0.1:${options.config.publicPort}`)
  }

  setPublicBaseUrl(url: string): void {
    if (url && (url.startsWith('https://') || url.startsWith('http://'))) {
      this.publicBaseUrl = url.replace(/\/+$/, '')
    }
  }

  getPublicBaseUrl(): string {
    return this.publicBaseUrl
  }

  private getJobwrapPath(): string {
    if (this.jobwrapExeCache && existsSync(this.jobwrapExeCache)) {
      return this.jobwrapExeCache
    }
    const exe = ensureNativeBinary('jobwrap', [join(process.cwd(), 'native', 'jobwrap.cs')], {
      dataDir: this.config.dataDir,
    })
    this.jobwrapExeCache = exe
    return exe
  }

  /**
   * Download tickets may also read the dataDir/shots folder that image links are minted from
   * (once it exists). Upload tickets never reach shots, so a PUT cannot plant files there.
   */
  private allowedRoots(mode: 'download' | 'upload'): string[] {
    if (mode === 'upload') return [...this.config.roots]
    const shots = join(this.config.dataDir, 'shots')
    return existsSync(shots)
      ? [...this.config.roots, realpathSync.native(shots)]
      : [...this.config.roots]
  }

  private async verifyHandle(absPath: string, mode: 'download' | 'upload'): Promise<void> {
    const matchedRoot = selectMatchingRoot(absPath, this.allowedRoots(mode))
    if (!matchedRoot) {
      throw new HarnessError('Artifact path is outside configured roots', 'FS_OUTSIDE_ROOT')
    }
    const exe = this.getJobwrapPath()
    try {
      await execFileAsync(exe, ['--verify-handle', matchedRoot, absPath], {
        windowsHide: true,
        timeout: 5000,
      })
    } catch (err) {
      throw new HarnessError(
        `Artifact handle verification failed: ${err instanceof Error ? err.message : String(err)}`,
        'CONTAINMENT_FAILED',
      )
    }
  }

  private pruneExpired(now: number): void {
    for (const [key, rec] of this.tickets) {
      if (rec.expiresAt <= now || rec.uses >= rec.maxUses) {
        this.tickets.delete(key)
      }
    }
  }

  mintTicket(options: {
    readonly mode: 'download' | 'upload'
    readonly absPath: string
    readonly sessionId: string
    readonly familyId?: string
    readonly ttlSeconds?: number
    readonly maxBytes?: number
    readonly baseUrl?: string
  }): MintedArtifact {
    const now = Date.now()
    this.pruneExpired(now)

    const ttlS = Math.min(
      MAX_ARTIFACT_TTL_S,
      Math.max(10, Math.floor(options.ttlSeconds ?? DEFAULT_ARTIFACT_TTL_S)),
    )
    const maxBytes = Math.min(
      MAX_ARTIFACT_BYTES,
      Math.max(1024, Math.floor(options.maxBytes ?? MAX_ARTIFACT_BYTES)),
    )
    const maxUses = options.mode === 'download' ? DOWNLOAD_USES : 1
    const ticket = randomBytes(32).toString('base64url')
    const expiresAt = now + ttlS * 1000

    this.tickets.set(hashTicket(ticket), {
      mode: options.mode,
      absPath: options.absPath,
      sessionId: options.sessionId,
      familyId: options.familyId,
      maxBytes,
      maxUses,
      uses: 0,
      expiresAt,
    })

    const base = (options.baseUrl ?? this.publicBaseUrl).replace(/\/+$/, '')
    return {
      ticket,
      url: `${base}/artifacts/${ticket}`,
      mode: options.mode,
      path: options.absPath,
      maxBytes,
      maxUses,
      expiresAt,
    }
  }

  /**
   * Saves a ChatGPT sandbox file (`openai/fileParams` download_url) at absPath: the server fetches
   * it, so no upload command runs in the client's sandbox. Same root/handle checks and atomic
   * write as a PUT upload. Only OpenAI file hosts are fetched, redirects included.
   */
  async saveFromUrl(options: {
    readonly absPath: string
    readonly url: string
    readonly sessionId: string
    readonly maxBytes?: number
    readonly signal?: AbortSignal
  }): Promise<{ path: string; bytes: number; sha256: string }> {
    const maxBytes = Math.min(MAX_ARTIFACT_BYTES, options.maxBytes ?? MAX_ARTIFACT_BYTES)
    const checkedPath = resolveInRoots(
      options.absPath,
      options.absPath,
      this.allowedRoots('upload'),
      false,
    )
    let url = options.url
    let res: Response | undefined
    for (let hop = 0; hop <= MAX_FILE_REDIRECTS; hop++) {
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        parsed = new URL('invalid:')
      }
      if (!this.fileUrlAllowed(parsed)) {
        throw new HarnessError(
          `${parsed.protocol}//${parsed.host} is not a ChatGPT file URL`,
          'INVALID_ARGS',
          {
            hint: 'Pass the file object ChatGPT provides for a /mnt/data file; other URLs are not fetched.',
          },
        )
      }
      res = await fetch(parsed, {
        redirect: 'manual',
        signal: options.signal ?? AbortSignal.timeout(120_000),
      })
      const next = res.headers.get('location')
      if (res.status < 300 || res.status >= 400 || !next) break
      await res.body?.cancel()
      url = new URL(next, parsed).toString()
      res = undefined
    }
    if (!res) throw new HarnessError('Too many redirects fetching the file', 'INVALID_ARGS')
    if (!res.ok || !res.body) {
      throw new HarnessError(`Fetching the file failed: HTTP ${res.status}`, 'INVALID_ARGS', {
        hint: 'ChatGPT file links expire quickly; pass the file again.',
      })
    }
    if (Number(res.headers.get('content-length') ?? '0') > maxBytes) {
      await res.body.cancel()
      throw new HarnessError('File exceeds max_bytes', 'INVALID_ARGS')
    }

    mkdirSync(dirname(checkedPath), { recursive: true })
    await this.verifyHandle(checkedPath, 'upload')
    const tmpPath = `${checkedPath}.mcph-upload-${randomUUID()}.tmp`
    const hash = createHash('sha256')
    let bytes = 0
    try {
      await pipeline(
        Readable.fromWeb(res.body as import('node:stream/web').ReadableStream<Uint8Array>),
        async function* (src: AsyncIterable<Buffer>) {
          for await (const chunk of src) {
            bytes += chunk.byteLength
            if (bytes > maxBytes) throw new HarnessError('File exceeds max_bytes', 'INVALID_ARGS')
            hash.update(chunk)
            yield chunk
          }
        },
        createWriteStream(tmpPath),
      )
      renameSync(tmpPath, checkedPath)
    } catch (err) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath)
      } catch {}
      throw err
    }
    const sha256 = hash.digest('hex')
    this.db
      .prepare(
        'INSERT INTO audit (ts, session_id, actor, action, target, outcome, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        Date.now(),
        options.sessionId,
        'artifact',
        'artifact:put',
        checkedPath,
        'ok',
        JSON.stringify({ bytes, sha256, via: 'chatgpt_file' }),
      )
    return { path: checkedPath, bytes, sha256 }
  }

  async handleRequest(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const match = pathname.match(/^\/artifacts\/([A-Za-z0-9_-]{20,128})$/)
    if (!match || !match[1]) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'ARTIFACT_NOT_FOUND' }))
      return
    }

    const now = Date.now()
    this.pruneExpired(now)

    const key = hashTicket(match[1])
    const record = this.tickets.get(key)
    if (!record || record.expiresAt <= now || record.uses >= record.maxUses) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'ARTIFACT_NOT_FOUND' }))
      return
    }
    if (record.familyId) {
      const fam = this.db
        .prepare('SELECT revoked_at FROM oauth_families WHERE family_id = ?')
        .get(record.familyId) as { revoked_at?: number | null } | undefined
      if (!fam || fam.revoked_at !== null) {
        this.tickets.delete(key)
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'FAMILY_REVOKED' }))
        return
      }
    }

    const method = req.method ?? 'GET'
    const head = record.mode === 'download' && method === 'HEAD'
    if (record.mode === 'download' && method !== 'GET' && !head) {
      res.writeHead(405, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }))
      return
    }
    if (record.mode === 'upload' && method !== 'PUT') {
      res.writeHead(405, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }))
      return
    }

    if (!head) {
      record.uses += 1
      if (record.uses >= record.maxUses) this.tickets.delete(key)
    }

    try {
      const checkedPath = resolveInRoots(
        record.absPath,
        record.absPath,
        this.allowedRoots(record.mode),
        record.mode === 'download',
      )
      await this.verifyHandle(checkedPath, record.mode)

      if (record.mode === 'download') {
        const st = statSync(checkedPath)
        if (!st.isFile()) {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'NOT_A_FILE' }))
          return
        }
        if (st.size > record.maxBytes) {
          res.writeHead(413, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'ARTIFACT_TOO_LARGE' }))
          return
        }
        const headers = {
          'Content-Type': contentTypeFor(checkedPath),
          'Content-Length': String(st.size),
          'Content-Disposition': contentDisposition(checkedPath),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        }
        if (head) {
          res.writeHead(200, headers)
          res.end()
          return
        }
        this.db
          .prepare(
            'INSERT INTO audit (ts, session_id, actor, action, target, outcome, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            Date.now(),
            record.sessionId,
            'artifact',
            'artifact:get',
            checkedPath,
            'ok',
            JSON.stringify({ bytes: st.size }),
          )

        res.writeHead(200, headers)
        await new Promise<void>((resolve, reject) => {
          const stream = createReadStream(checkedPath)
          stream.on('error', (err) => reject(err))
          res.on('finish', () => resolve())
          res.on('close', () => resolve())
          stream.pipe(res)
        })
        return
      }

      if (req.destroyed || req.closed) {
        throw new HarnessError('Upload stream closed before transfer started', 'INVALID_ARGS')
      }

      mkdirSync(dirname(checkedPath), { recursive: true })
      const tmpPath = `${checkedPath}.mcph-upload-${randomUUID()}.tmp`
      const hash = createHash('sha256')
      let totalBytes = 0
      let tooLarge = false
      const ws = createWriteStream(tmpPath)

      try {
        await new Promise<void>((resolve, reject) => {
          let settled = false
          let reqEnded = false

          const finishResolve = (): void => {
            if (settled) return
            settled = true
            cleanupListeners()
            resolve()
          }
          const finishReject = (err: Error): void => {
            if (settled) return
            settled = true
            cleanupListeners()
            reject(err)
          }

          const onWsError = (err: Error): void => finishReject(err)
          const onWsFinish = (): void => {
            if (!tooLarge) finishResolve()
          }
          const onReqData = (chunk: Buffer): void => {
            if (tooLarge || settled) return
            totalBytes += chunk.byteLength
            if (totalBytes > record.maxBytes) {
              tooLarge = true
              ws.destroy()
              if (!res.headersSent && !res.destroyed) {
                res.writeHead(413, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ error: 'ARTIFACT_TOO_LARGE' }))
              }
              req.destroy()
              finishResolve()
              return
            }
            hash.update(chunk)
            if (!ws.write(chunk)) {
              req.pause()
              ws.once('drain', () => req.resume())
            }
          }
          const onReqEnd = (): void => {
            reqEnded = true
            if (tooLarge || settled) return
            ws.end()
          }
          const onReqError = (err: Error): void => {
            ws.destroy()
            finishReject(err)
          }
          const onReqAborted = (): void => {
            ws.destroy()
            finishReject(new HarnessError('Upload stream aborted by client', 'INVALID_ARGS'))
          }
          const onReqClose = (): void => {
            if (!reqEnded && !tooLarge && !settled) {
              ws.destroy()
              finishReject(new HarnessError('Upload connection closed prematurely', 'INVALID_ARGS'))
            }
          }

          const cleanupListeners = (): void => {
            ws.off('error', onWsError)
            ws.off('finish', onWsFinish)
            req.off('data', onReqData)
            req.off('end', onReqEnd)
            req.off('error', onReqError)
            req.off('aborted', onReqAborted)
            req.off('close', onReqClose)
          }

          if (req.destroyed || req.closed) {
            ws.destroy()
            finishReject(new HarnessError('Upload connection closed prematurely', 'INVALID_ARGS'))
            return
          }

          ws.on('error', onWsError)
          ws.on('finish', onWsFinish)
          req.on('data', onReqData)
          req.on('end', onReqEnd)
          req.on('error', onReqError)
          req.on('aborted', onReqAborted)
          req.on('close', onReqClose)
        })

        if (tooLarge) {
          await closeWriteStream(ws)
          try {
            if (existsSync(tmpPath)) unlinkSync(tmpPath)
          } catch {}
          return
        }

        renameSync(tmpPath, checkedPath)
      } catch (err) {
        await closeWriteStream(ws)
        try {
          if (existsSync(tmpPath)) unlinkSync(tmpPath)
        } catch {}
        throw err
      }

      const sha256 = hash.digest('hex')

      this.db
        .prepare(
          'INSERT INTO audit (ts, session_id, actor, action, target, outcome, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          Date.now(),
          record.sessionId,
          'artifact',
          'artifact:put',
          checkedPath,
          'ok',
          JSON.stringify({ bytes: totalBytes, sha256 }),
        )

      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      })
      res.end(JSON.stringify({ ok: true, path: checkedPath, bytes: totalBytes, sha256 }))
    } catch (err) {
      if (!res.headersSent && !res.destroyed && !res.writableEnded) {
        const status =
          err instanceof HarnessError &&
          (err.code === 'FS_OUTSIDE_ROOT' || err.code === 'CONTAINMENT_FAILED')
            ? 403
            : 400
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          }),
        )
      }
    }
  }
}
