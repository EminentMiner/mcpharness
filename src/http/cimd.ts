/**
 * Client ID Metadata Document (CIMD) fetcher with SSRF prevention and IP blocking.
 */

import * as dns from 'node:dns'
import https from 'node:https'
import * as net from 'node:net'
import { HarnessError } from '../errors.ts'

export interface CimdMetadata {
  readonly clientId: string
  readonly clientName: string
  readonly redirectUris: readonly string[]
  readonly authMethod: 'none' | 'client_secret_post' | 'client_secret_basic'
}

/**
 * Returns true iff client_id is a valid https: URL with no username/password.
 */
export function isCimdClientId(clientId: string): boolean {
  try {
    const url = new URL(clientId)
    if (url.protocol !== 'https:') return false
    if (url.username !== '' || url.password !== '') return false
    if (!url.hostname) return false
    return true
  } catch {
    return false
  }
}

/**
 * Check whether an IP address (IPv4 or IPv6) is blocked (loopback, private, link-local, CGNAT, multicast, etc.).
 */
export function isBlockedIp(ip: string): boolean {
  const family = net.isIP(ip)
  if (family === 0) return true

  if (family === 4) {
    const parts = ip.split('.').map((p) => Number.parseInt(p, 10))
    if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) return true
    const [a = 0, b = 0, c = 0, d = 0] = parts

    if (a === 0) return true
    if (a === 127) return true
    if (a === 10) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    if (a >= 224) return true

    return false
  }

  if (family === 6) {
    const lower = ip.toLowerCase()
    if (lower === '::1' || lower === '0:0:0:0:0:0:0:1') return true
    if (lower === '::' || lower === '0:0:0:0:0:0:0:0') return true
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true
    if (/^fe[89ab][0-9a-f]:/i.test(lower)) return true
    if (lower.startsWith('ff')) return true

    if (lower.startsWith('::ffff:')) {
      const tail = lower.slice(7)
      if (tail.includes('.')) {
        return isBlockedIp(tail)
      }
      const parts = tail.split(':')
      if (parts.length === 2) {
        const p1 = Number.parseInt(parts[0] ?? '0', 16)
        const p2 = Number.parseInt(parts[1] ?? '0', 16)
        const v4 = `${(p1 >> 8) & 255}.${p1 & 255}.${(p2 >> 8) & 255}.${p2 & 255}`
        return isBlockedIp(v4)
      }
    }

    return false
  }

  return true
}

/** Max simultaneous CIMD fetches; further callers fail fast instead of queueing DNS + sockets. */
const MAX_CONCURRENT_CIMD = 4
/** Wall-clock cap for one CIMD fetch, covering DNS, connect, TLS and body. */
const CIMD_DEADLINE_MS = 5000
let cimdInFlight = 0

/** Fetches and validates a Client ID Metadata Document (CIMD). */
export async function fetchCimdMetadata(
  clientIdUrl: string,
  options?: {
    readonly deadlineMs?: number
    readonly timeoutMs?: number
    readonly maxBytes?: number
    readonly lookupFn?: (
      hostname: string,
    ) => Promise<readonly { readonly address: string; readonly family: number }[]>
  },
): Promise<CimdMetadata> {
  if (!isCimdClientId(clientIdUrl)) {
    throw new HarnessError('Invalid CIMD client_id URL', 'INVALID_ARGS')
  }
  if (cimdInFlight >= MAX_CONCURRENT_CIMD) {
    throw new HarnessError('CIMD fetch busy: too many concurrent fetches', 'INVALID_ARGS')
  }
  cimdInFlight++
  const signal = AbortSignal.timeout(options?.deadlineMs ?? CIMD_DEADLINE_MS)
  const deadline = new Promise<never>((_, reject) => {
    signal.addEventListener(
      'abort',
      () => reject(new HarnessError('CIMD fetch timed out (deadline)', 'INVALID_ARGS')),
      { once: true },
    )
  })
  deadline.catch(() => undefined)
  try {
    return await Promise.race([fetchCimdInner(clientIdUrl, options, signal), deadline])
  } finally {
    cimdInFlight--
  }
}

async function fetchCimdInner(
  clientIdUrl: string,
  options: Parameters<typeof fetchCimdMetadata>[1],
  signal: AbortSignal,
): Promise<CimdMetadata> {
  const parsedUrl = new URL(clientIdUrl)
  const hostname = parsedUrl.hostname

  const lookupFn =
    options?.lookupFn ??
    (async (host: string) => {
      const records = await dns.promises.lookup(host, { all: true })
      return records.map((r) => ({ address: r.address, family: r.family }))
    })

  const addrs = await lookupFn(hostname)
  if (!addrs || addrs.length === 0) {
    throw new HarnessError(`No IP addresses resolved for hostname: ${hostname}`, 'INVALID_ARGS')
  }

  for (const addr of addrs) {
    if (isBlockedIp(addr.address)) {
      throw new HarnessError(`Resolved blocked IP address: ${addr.address}`, 'INVALID_ARGS')
    }
  }

  const pinAddr = addrs[0]
  if (!pinAddr) {
    throw new HarnessError(`No address available for hostname: ${hostname}`, 'INVALID_ARGS')
  }

  const timeoutMs = options?.timeoutMs ?? 3000
  const maxBytes = options?.maxBytes ?? 16384

  return new Promise<CimdMetadata>((resolve, reject) => {
    let timeoutTriggered = false
    const req = https.request(
      clientIdUrl,
      {
        agent: false,
        family: pinAddr.family,
        method: 'GET',
        servername: hostname,
        lookup: (_host, _opts, callback) => {
          callback(null, pinAddr.address, pinAddr.family)
        },
        timeout: timeoutMs,
        signal,
      },
      (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400) {
          req.destroy()
          reject(new HarnessError('Redirects not allowed in CIMD fetch', 'INVALID_ARGS'))
          return
        }

        if (res.statusCode !== 200) {
          req.destroy()
          reject(
            new HarnessError(`CIMD fetch failed with status ${res.statusCode}`, 'INVALID_ARGS'),
          )
          return
        }

        let body = ''
        let totalBytes = 0

        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length
          if (totalBytes > maxBytes) {
            req.destroy()
            reject(new HarnessError('CIMD response exceeded maxBytes limit', 'INVALID_ARGS'))
            return
          }
          body += chunk.toString('utf8')
        })

        res.on('end', () => {
          if (timeoutTriggered) return
          try {
            const json = JSON.parse(body) as Record<string, unknown>
            const fetchedClientId = typeof json['client_id'] === 'string' ? json['client_id'] : ''
            if (fetchedClientId !== clientIdUrl) {
              reject(
                new HarnessError(
                  'client_id in document does not match requested URL',
                  'INVALID_ARGS',
                ),
              )
              return
            }

            const clientName =
              typeof json['client_name'] === 'string' ? json['client_name'] : hostname
            const rawUris = json['redirect_uris']
            const redirectUris: string[] = []
            if (Array.isArray(rawUris)) {
              for (const u of rawUris) {
                if (typeof u === 'string') redirectUris.push(u)
              }
            }

            if (redirectUris.length === 0) {
              reject(new HarnessError('CIMD missing non-empty redirect_uris', 'INVALID_ARGS'))
              return
            }

            const preferredMethod = json.token_endpoint_auth_method
            const advertisedMethods = json.token_endpoint_auth_methods_supported
            let authMethod: CimdMetadata['authMethod']
            if (
              (preferredMethod === 'client_secret_post' ||
                preferredMethod === 'client_secret_basic' ||
                preferredMethod === 'none') &&
              (!Array.isArray(advertisedMethods) || advertisedMethods.includes(preferredMethod))
            ) {
              authMethod = preferredMethod
            } else if (
              Array.isArray(advertisedMethods)
                ? advertisedMethods.includes('none')
                : preferredMethod === undefined
            ) {
              authMethod = 'none'
            } else {
              reject(
                new HarnessError('Unsupported CIMD token endpoint auth method', 'INVALID_ARGS'),
              )
              return
            }
            resolve({
              clientId: clientIdUrl,
              clientName,
              redirectUris,
              authMethod,
            })
          } catch (err: unknown) {
            reject(
              new HarnessError(`Failed to parse CIMD JSON: ${String(err)}`, 'INVALID_ARGS', {
                cause: err,
              }),
            )
          }
        })
      },
    )

    req.on('timeout', () => {
      timeoutTriggered = true
      req.destroy()
      reject(new HarnessError('CIMD request timed out', 'INVALID_ARGS'))
    })

    req.on('error', (err: unknown) => {
      if (timeoutTriggered) return
      reject(new HarnessError(`CIMD network error: ${String(err)}`, 'INVALID_ARGS', { cause: err }))
    })

    req.end()
  })
}
