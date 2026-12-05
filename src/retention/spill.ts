/**
 * Local spill storage mechanics and path encoding.
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readdirSync, rmdirSync, statSync, unlinkSync } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { mkdir, open } from 'node:fs/promises'
import { join } from 'node:path'
import { HarnessError } from '../errors.ts'

export function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code
}

export function encodeSegment(raw: string): string {
  if (raw.length === 0) return '~'
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    out +=
      ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)
        ? ch
        : `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

export function sessionDir(root: string, sessionId: string): string {
  if (!sessionId || sessionId.trim() === '') {
    throw new HarnessError('sessionId must be a non-empty string', 'INVALID_ARGS')
  }
  if (!root || root.trim() === '') {
    throw new HarnessError('root must be a non-empty string', 'INVALID_ARGS')
  }
  const hash = createHash('sha256').update(sessionId).digest('hex').slice(0, 12)
  return join(root, `session-${hash}`)
}

export interface SaveTextOptions {
  root: string
  sessionId: string
  suggestedName: string
  content: string
}

export interface SavedText {
  path: string
  bytes: number
}

export function spillRoot(dataDir: string): string {
  if (!dataDir || dataDir.trim() === '') {
    throw new HarnessError('dataDir must be a non-empty string', 'INVALID_ARGS')
  }
  return join(dataDir, 'spill')
}

export async function saveTextFile(options: SaveTextOptions): Promise<SavedText> {
  const dir = sessionDir(options.root, options.sessionId)
  const path = join(
    dir,
    `${randomBytes(6).toString('hex')}-${encodeSegment(options.suggestedName)}`,
  )
  let handle: FileHandle | undefined
  for (;;) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    try {
      handle = await open(path, 'wx', 0o600)
      break
    } catch (error: unknown) {
      if (isErrno(error, 'ENOENT')) continue
      throw error
    }
  }
  try {
    await handle.writeFile(options.content)
  } finally {
    await handle.close()
  }
  return { path, bytes: Buffer.byteLength(options.content, 'utf8') }
}

export async function saveSessionSpill(
  dataDir: string,
  sessionId: string,
  suggestedName: string,
  content: string,
): Promise<SavedText> {
  return saveTextFile({
    root: spillRoot(dataDir),
    sessionId,
    suggestedName,
    content,
  })
}

/** Delete spill files older than `maxAgeMs` and prune empty session-* subdirs. */
export function cleanOldSpills(dataDir: string, maxAgeMs = 24 * 60 * 60 * 1000): number {
  const root = spillRoot(dataDir)
  if (!existsSync(root)) return 0
  const cutoff = Date.now() - maxAgeMs
  let removed = 0
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const full = join(root, entry.name)
      if (entry.isDirectory()) {
        try {
          const children = readdirSync(full, { withFileTypes: true })
          for (const child of children) {
            if (!child.isFile()) continue
            const cPath = join(full, child.name)
            try {
              if (statSync(cPath).mtimeMs < cutoff) {
                unlinkSync(cPath)
                removed++
              }
            } catch {}
          }
          if (readdirSync(full).length === 0) {
            rmdirSync(full)
          }
        } catch {}
      } else if (entry.isFile()) {
        try {
          if (statSync(full).mtimeMs < cutoff) {
            unlinkSync(full)
            removed++
          }
        } catch {}
      }
    }
  } catch {}
  return removed
}
