import { createHash } from 'node:crypto'
import { type BigIntStats, readFileSync, statSync } from 'node:fs'
import { HarnessError } from '../errors.ts'

export interface FileVersionInfo {
  readonly version: string
  readonly size: number
  readonly mtimeMs: number
}

/**
 * Compute a content-based CAS version token from raw file bytes.
 */
export function computeContentVersion(bytes: Uint8Array): string {
  const hex = createHash('sha256').update(bytes).digest('hex')
  return `ver=s${hex.slice(0, 11)}`
}

/**
 * Derive FileVersionInfo from an already-read file buffer and BigIntStats snapshot.
 */
export function computeFileVersionFromBytes(bytes: Uint8Array, st: BigIntStats): FileVersionInfo {
  let version: string
  if (st.ino !== 0n) {
    const input = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
    const hex = createHash('sha256').update(input).digest('hex')
    version = `ver=s${hex.slice(0, 11)}`
  } else {
    version = computeContentVersion(bytes)
  }
  return {
    version,
    size: Number(st.size),
    mtimeMs: Number(st.mtimeMs),
  }
}

export function computeFileVersion(filePath: string): FileVersionInfo {
  let st: BigIntStats
  try {
    st = statSync(filePath, { bigint: true })
  } catch (err: unknown) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
      throw new HarnessError(`Path not found: ${filePath}`, 'FS_NOT_FOUND', { cause: err })
    }
    throw err
  }

  let version: string
  if (st.ino !== 0n) {
    const input = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
    const hex = createHash('sha256').update(input).digest('hex')
    version = `ver=s${hex.slice(0, 11)}`
  } else {
    const bytes = readFileSync(filePath)
    version = computeContentVersion(bytes)
  }

  return {
    version,
    size: Number(st.size),
    mtimeMs: Number(st.mtimeMs),
  }
}
