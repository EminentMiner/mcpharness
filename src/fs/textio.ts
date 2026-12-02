import { randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  type Stats,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { dirname } from 'node:path'
import { HarnessError } from '../errors.ts'
import { IS_WIN } from '../platform.ts'

export type TextEncodingKind = 'utf8' | 'utf8-bom' | 'utf16le-bom'

export type LineEndingKind = 'lf' | 'crlf'

export interface DecodedTextFile {
  readonly text: string
  readonly encoding: TextEncodingKind
  readonly lineEnding: LineEndingKind
  readonly hadTrailingNewline: boolean
  readonly byteLength: number
}

export function detectAndDecodeText(bytes: Buffer, filePathForError?: string): DecodedTextFile {
  let encoding: TextEncodingKind = 'utf8'
  let contentBytes: Uint8Array = bytes

  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    encoding = 'utf8-bom'
    contentBytes = bytes.subarray(3)
  } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    encoding = 'utf16le-bom'
    contentBytes = bytes.subarray(2)
    if (contentBytes.length % 2 !== 0) {
      throw new HarnessError(
        `Invalid UTF-16LE byte length in ${filePathForError || 'file'}`,
        'FS_NOT_TEXT',
      )
    }
  }

  let decoded: string
  try {
    const decoder = new TextDecoder(encoding === 'utf16le-bom' ? 'utf-16le' : 'utf-8', {
      fatal: true,
      ignoreBOM: true,
    })
    decoded = decoder.decode(contentBytes)
  } catch (err: unknown) {
    throw new HarnessError(`Failed to decode text file ${filePathForError || ''}`, 'FS_NOT_TEXT', {
      cause: err,
    })
  }

  if (decoded.includes('\0') || decoded.includes('\u0000')) {
    throw new HarnessError(`File contains null bytes: ${filePathForError || ''}`, 'FS_NOT_TEXT')
  }

  const lineEnding: LineEndingKind = decoded.includes('\r\n') ? 'crlf' : 'lf'
  const text = decoded.replaceAll('\r\n', '\n')
  const hadTrailingNewline = text.endsWith('\n')

  return {
    text,
    encoding,
    lineEnding,
    hadTrailingNewline,
    byteLength: bytes.length,
  }
}

export function encodeTextWithMeta(
  lfText: string,
  encoding: TextEncodingKind,
  lineEnding: LineEndingKind,
): Buffer {
  const normalized = lfText.replaceAll('\r\n', '\n')
  const withEnding = lineEnding === 'crlf' ? normalized.replaceAll('\n', '\r\n') : normalized

  if (encoding === 'utf8-bom') {
    const body = Buffer.from(withEnding, 'utf-8')
    return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body])
  }

  if (encoding === 'utf16le-bom') {
    const body = Buffer.from(withEnding, 'utf16le')
    return Buffer.concat([Buffer.from([0xff, 0xfe]), body])
  }

  return Buffer.from(withEnding, 'utf-8')
}

export function readTextFile(filePath: string, maxBytes?: number): DecodedTextFile {
  let st: Stats
  try {
    st = statSync(filePath)
  } catch (err: unknown) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
      throw new HarnessError(`Path not found: ${filePath}`, 'FS_NOT_FOUND', { cause: err })
    }
    throw err
  }

  if (maxBytes !== undefined && st.size > maxBytes) {
    throw new HarnessError(`File size ${st.size} exceeds maxBytes ${maxBytes}`, 'FS_TOO_LARGE')
  }

  const bytes = readFileSync(filePath)
  return detectAndDecodeText(bytes, filePath)
}

const lockQueues = new Map<string, Promise<void>>()

export async function withTargetLocks<T>(
  targetKeys: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  const sortedKeys = [...new Set(targetKeys)].sort()
  const acquired: Array<{ key: string; promise: Promise<void>; release: () => void }> = []

  try {
    for (const key of sortedKeys) {
      let release!: () => void
      const nextPromise = new Promise<void>((res) => {
        release = res
      })
      const prevPromise = lockQueues.get(key) ?? Promise.resolve()
      lockQueues.set(key, nextPromise)

      await prevPromise
      acquired.push({ key, promise: nextPromise, release })
    }

    return await fn()
  } finally {
    for (const entry of acquired.reverse()) {
      if (lockQueues.get(entry.key) === entry.promise) {
        lockQueues.delete(entry.key)
      }
      entry.release()
    }
  }
}

const BACKOFF_DELAYS = [10, 20, 40, 80, 160, 320]

export async function atomicWriteFile(filePath: string, bytes: Uint8Array): Promise<void> {
  mkdirSync(dirname(filePath), { recursive: true })

  let existingMode: number | undefined
  if (!IS_WIN) {
    try {
      existingMode = statSync(filePath).mode & 0o7777
    } catch {}
  }

  const tmpPath = `${filePath}.mcph-tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  let renamed = false

  try {
    let fd: number
    try {
      fd = openSync(tmpPath, 'wx', IS_WIN ? 0o600 : 0o666)
    } catch (err: unknown) {
      throw new HarnessError(`Failed to open temp file for writing: ${tmpPath}`, 'FS_BUSY', {
        cause: err,
      })
    }

    try {
      let offset = 0
      while (offset < bytes.byteLength) {
        offset += writeSync(fd, bytes, offset, bytes.byteLength - offset)
      }
      if (!IS_WIN && existingMode !== undefined) {
        try {
          fchmodSync(fd, existingMode)
        } catch {}
      }
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }

    let lastErr: unknown
    for (let attempt = 0; attempt <= BACKOFF_DELAYS.length; attempt++) {
      try {
        renameSync(tmpPath, filePath)
        renamed = true
        return
      } catch (err: unknown) {
        lastErr = err
        const errObj = err as NodeJS.ErrnoException
        const code = errObj.code
        if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
          if (attempt < BACKOFF_DELAYS.length) {
            await new Promise((res) => setTimeout(res, BACKOFF_DELAYS[attempt]))
            continue
          }
        }
        break
      }
    }

    throw new HarnessError(`Failed to atomically write file ${filePath}`, 'FS_BUSY', {
      cause: lastErr,
    })
  } finally {
    if (!renamed) {
      try {
        if (existsSync(tmpPath)) {
          unlinkSync(tmpPath)
        }
      } catch {}
    }
  }
}
