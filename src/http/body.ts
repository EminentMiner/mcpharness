/**
 * Shared request-body reader: collects raw Buffers (byte limit) and decodes UTF-8 once, so a
 * multibyte character split across two chunks is never turned into U+FFFD.
 */

import type { IncomingMessage } from 'node:http'
import { HarnessError } from '../errors.ts'

export function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let failed = false
    req.on('data', (chunk: Buffer | string) => {
      if (failed) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      total += buf.length
      if (total > maxBytes) {
        failed = true
        req.destroy()
        reject(new HarnessError('Request body too large', 'INVALID_ARGS'))
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (err) => reject(err))
  })
}
