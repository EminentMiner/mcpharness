/**
 * Code Query tool definition and concurrent execution engine.
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  type BigIntStats,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import { DatabaseSync, constants as sqliteConstants } from 'node:sqlite'
import type { HarnessDb } from '../db/db.ts'
import { HarnessError } from '../errors.ts'
import { enclosingRepoRoot, gitDiff, gitLog, gitStatus } from '../fs/git.ts'
import { resolveInRoots, targetKey } from '../fs/paths.ts'
import { resolveRgPath, runRgFiles, runRgSearch } from '../fs/rg.ts'
import { detectAndDecodeText } from '../fs/textio.ts'
import { computeFileVersionFromBytes } from '../fs/version.ts'
import type { JobManager } from '../jobs/jobs.ts'
import { isSecretFile, isSelfProtected } from '../policy/reckless.ts'
import {
  byteLength,
  fitToBudget,
  largestFittingPrefix,
  TOOL_RESULT_BUDGET_BYTES,
  waterFill,
} from '../retention/budget.ts'
import { TextRetainer, truncateWithoutSplittingSurrogatePair } from '../retention/retain.ts'
import { saveSessionSpill } from '../retention/spill.ts'
import { loadWorkspaceInstructions } from '../skills/skills.ts'
import type { PolicyBypassFeature, ToolContext, ToolDefinition, ToolResult } from '../types.ts'
import { listJobs, pollJob } from './exec.ts'

function detectBinaryMagic(head: Buffer, ext: string): Record<string, unknown> {
  if (
    head.length >= 8 &&
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47 &&
    head[4] === 0x0d &&
    head[5] === 0x0a &&
    head[6] === 0x1a &&
    head[7] === 0x0a
  ) {
    return {
      format: 'png',
      ...(head.length >= 24 ? { width: head.readUInt32BE(16), height: head.readUInt32BE(20) } : {}),
    }
  }
  if (
    head.length >= 6 &&
    head[0] === 0x47 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x38 &&
    (head[4] === 0x37 || head[4] === 0x39) &&
    head[5] === 0x61
  ) {
    return {
      format: 'gif',
      ...(head.length >= 10 ? { width: head.readUInt16LE(6), height: head.readUInt16LE(8) } : {}),
    }
  }
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xd8) {
    return { format: 'jpeg' }
  }
  if (
    head.length >= 12 &&
    head[0] === 0x52 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x46 &&
    head[8] === 0x57 &&
    head[9] === 0x45 &&
    head[10] === 0x42 &&
    head[11] === 0x50
  ) {
    return { format: 'webp' }
  }
  if (
    head.length >= 12 &&
    head.subarray(0, 4).toString('ascii') === 'RIFF' &&
    head.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return { format: 'wav' }
  }
  if (head.length >= 4 && head.subarray(0, 4).toString('ascii') === 'fLaC') {
    return { format: 'flac' }
  }
  if (head.length >= 4 && head.subarray(0, 4).toString('ascii') === 'OggS') {
    return { format: 'ogg' }
  }
  if (head.length >= 12 && head.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = head.subarray(8, 12).toString('ascii')
    const format =
      brand.startsWith('M4A') || ext === '.m4a' ? 'm4a' : brand === 'qt  ' ? 'mov' : 'mp4'
    return { format }
  }
  if (
    (head.length >= 3 && head.subarray(0, 3).toString('ascii') === 'ID3') ||
    (ext === '.mp3' && head.length >= 2 && head[0] === 0xff && ((head[1] ?? 0) & 0xe0) === 0xe0)
  ) {
    return { format: 'mp3' }
  }
  if (
    head.length >= 5 &&
    head[0] === 0x25 &&
    head[1] === 0x50 &&
    head[2] === 0x44 &&
    head[3] === 0x46 &&
    head[4] === 0x2d
  ) {
    const headerStr = head.toString('ascii', 0, Math.min(head.length, 32))
    const m = headerStr.match(/%PDF-(\d+\.\d+)/)
    return { format: 'pdf', ...(m ? { version: m[1] } : {}) }
  }
  if (head.length >= 64 && head[0] === 0x4d && head[1] === 0x5a) {
    const peOffset = head.readUInt32LE(60)
    if (
      peOffset > 0 &&
      peOffset + 6 <= head.length &&
      head[peOffset] === 0x50 &&
      head[peOffset + 1] === 0x45 &&
      head[peOffset + 2] === 0x00 &&
      head[peOffset + 3] === 0x00
    ) {
      const machine = head.readUInt16LE(peOffset + 4)
      const arch =
        machine === 0x8664
          ? 'x64'
          : machine === 0x014c
            ? 'x86'
            : machine === 0xaa64
              ? 'arm64'
              : `0x${machine.toString(16)}`
      return { format: 'pe', arch }
    }
  }
  if (
    head.length >= 5 &&
    head[0] === 0x7f &&
    head[1] === 0x45 &&
    head[2] === 0x4c &&
    head[3] === 0x46
  ) {
    const bits = head[4] === 2 ? 64 : head[4] === 1 ? 32 : undefined
    return { format: 'elf', ...(bits !== undefined ? { bits } : {}) }
  }
  if (head.length >= 16 && head.toString('ascii', 0, 16) === 'SQLite format 3\0') {
    return { format: 'sqlite3' }
  }
  if (
    head.length >= 4 &&
    ((head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) ||
      (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x05 && head[3] === 0x06))
  ) {
    const format = ext === '.apk' ? 'apk' : ext === '.xlsx' ? 'xlsx' : 'zip'
    return { format }
  }
  return {}
}

const MAX_READ_FILE_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_BYTES = TOOL_RESULT_BUDGET_BYTES
/** Bytes a read op keeps for its path, version, cursor and note fields. */
const READ_OP_RESERVE = 600
const MAX_CONCURRENCY = 8
const BINARY_FILE_HINT =
  'Binary file detected; use host(action="file_info") for media/PE/ZIP/APK/PDF/SQLite metadata, artifact download_url, op=sql (for SQLite), or exec/python.'

export interface FsObservationRecord {
  readonly version: string
  readonly size: number
  readonly mtimeMs: number
}

export interface FsObservationStore {
  readonly get: (sessionId: string, targetKey: string) => string | undefined
  /** Transport session of the latest observation: null = recorded before transports were tracked. */
  readonly transportOf?: (sessionId: string, targetKey: string) => string | null | undefined
  readonly record: (
    sessionId: string,
    targetKey: string,
    version: string,
    meta?: {
      readonly size?: number
      readonly mtimeMs?: number
      readonly transportId?: string
    },
  ) => void
  readonly remove?: (sessionId: string, targetKey: string) => void
}

export type SpillWriter = (
  sessionId: string,
  suggestedName: string,
  content: string,
) => Promise<{ readonly path: string; readonly bytes: number }>

export interface CodeQueryDeps {
  readonly roots: readonly string[]
  readonly rgPath?: string
  readonly dataDir?: string
  readonly db?: HarnessDb
  readonly observations?: FsObservationStore
  readonly spillWriter?: SpillWriter
  readonly policyBypass?: readonly PolicyBypassFeature[]
  readonly jobs?: JobManager
}

/**
 * Create an FsObservationStore backed by HarnessDb's fs_observations table.
 */
export function createSqliteObservationStore(db: HarnessDb): FsObservationStore {
  const transportStmt = db.prepare(
    'SELECT transport_id FROM fs_observations WHERE session_id = ? AND path = ? ORDER BY observed_at DESC, rowid DESC LIMIT 1',
  )
  const selectStmt = db.prepare(
    'SELECT version FROM fs_observations WHERE session_id = ? AND path = ? ORDER BY observed_at DESC, rowid DESC LIMIT 1',
  )
  const insertStmt = db.prepare(
    'INSERT INTO fs_observations (obs_id, session_id, path, version, mtime_ms, size_bytes, observed_at, transport_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const deleteStmt = db.prepare('DELETE FROM fs_observations WHERE session_id = ? AND path = ?')

  return {
    get: (sessionId: string, key: string): string | undefined => {
      const row = selectStmt.get(sessionId, key) as { readonly version?: string } | undefined
      return row?.version
    },
    transportOf: (sessionId: string, key: string): string | null | undefined => {
      const row = transportStmt.get(sessionId, key) as
        | { readonly transport_id?: string | null }
        | undefined
      return row ? (row.transport_id ?? null) : undefined
    },
    record: (
      sessionId: string,
      key: string,
      version: string,
      meta?: {
        readonly size?: number
        readonly mtimeMs?: number
        readonly transportId?: string
      },
    ): void => {
      insertStmt.run(
        randomUUID(),
        sessionId,
        key,
        version,
        Math.trunc(meta?.mtimeMs ?? Date.now()),
        Math.trunc(meta?.size ?? 0),
        Date.now(),
        meta?.transportId ?? null,
      )
    },
    remove: (sessionId: string, key: string): void => {
      deleteStmt.run(sessionId, key)
    },
  }
}

function createInMemoryObservationStore(): FsObservationStore {
  const store = new Map<string, string>()
  return {
    get: (sessionId: string, key: string) => store.get(`${sessionId}\0${key}`),
    record: (sessionId: string, key: string, version: string) => {
      store.set(`${sessionId}\0${key}`, version)
    },
    remove: (sessionId: string, key: string) => {
      store.delete(`${sessionId}\0${key}`)
    },
  }
}

function extractOutline(text: string): Array<{ readonly line: number; readonly text: string }> {
  const lines = text.split('\n')
  const items: Array<{ readonly line: number; readonly text: string }> = []
  let inFence = false
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? ''
    const trimmed = raw.trim()
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (
      /^(export\s+(default\s+)?(async\s+)?)?(function|class|interface|type|const|let|var)\s+\w+/.test(
        trimmed,
      ) ||
      /^#{1,6}\s+\S/.test(trimmed)
    ) {
      items.push({ line: i + 1, text: trimmed })
    }
  }
  return items
}

async function boundText(
  text: string,
  budgetBytes: number,
  sessionId: string,
  suggestedName: string,
  spillWriter?: SpillWriter,
): Promise<{ readonly text: string; readonly truncated: boolean; readonly spillPath?: string }> {
  if (Buffer.byteLength(text, 'utf8') <= budgetBytes) {
    return { text, truncated: false }
  }
  let spillPath: string | undefined
  if (spillWriter) {
    const saved = await spillWriter(sessionId, suggestedName, text)
    spillPath = saved.path
  }
  const retainer = new TextRetainer({ kind: 'head', maxBytes: Math.max(128, budgetBytes) })
  retainer.push(text)
  const retained = retainer.finish()
  return {
    text: retained.text,
    truncated: true,
    ...(spillPath ? { spillPath } : {}),
  }
}

/**
 * Lines from the front of `lines` whose JSON-escaped size fits `budgetBytes`.
 * A single line longer than the budget is cut (and flagged) so a read always makes progress.
 */
function takeLinesWithinBudget(
  lines: readonly string[],
  budgetBytes: number,
): { readonly text: string; readonly count: number; readonly cutLine: boolean } {
  const kept: string[] = []
  let used = 0
  for (const line of lines) {
    const cost = byteLength(JSON.stringify(line)) + 2
    if (used + cost > budgetBytes) break
    kept.push(line)
    used += cost
  }
  if (kept.length === 0 && lines.length > 0) {
    const cut = truncateWithoutSplittingSurrogatePair(
      lines[0] as string,
      Math.max(64, Math.floor(budgetBytes / 6)),
    )
    return { text: cut, count: 1, cutLine: true }
  }
  return { text: kept.join('\n'), count: kept.length, cutLine: false }
}

/** Content budget for a read op, leaving room for its path, version and cursor fields. */
function readBudget(perOpBudget: number, pathBytes = 0): number {
  return Math.max(128, perOpBudget - READ_OP_RESERVE - pathBytes)
}

const jsonBytes = (v: string): number => Buffer.byteLength(JSON.stringify(v))

/**
 * Lines for a read op within its share. The variable-length paths are paid out of the share:
 * resolvedPath always, and a spill_path (dataDir/spill/<session>/<id>-read-...txt) only when the
 * file does not fit, so long absolute paths (macOS temp dirs, deep projects) never push the JSON
 * past its budget while files that fit stay complete.
 */
function takeReadChunk(
  lines: readonly string[],
  perOpBudget: number,
  resolved: string,
  dataDir: string | undefined,
  sessionId: string,
): ReturnType<typeof takeLinesWithinBudget> {
  const whole = takeLinesWithinBudget(lines, readBudget(perOpBudget, jsonBytes(resolved)))
  if (lines.length <= whole.count && !whole.cutLine) return whole
  const spillBytes = dataDir ? jsonBytes(join(dataDir, 'spill', sessionId)) + 64 : 0
  return takeLinesWithinBudget(lines, readBudget(perOpBudget, jsonBytes(resolved) + spillBytes))
}

/**
 * Drops recursive-listing results that point at protected or secret files.
 * Relative rg paths are resolved against `base`, the directory the op searched.
 */
function omitProtectedPaths<T>(
  items: readonly T[],
  pathOf: (item: T) => string,
  base: string,
  dataDir?: string,
  bypass?: ReadonlySet<PolicyBypassFeature>,
): { readonly kept: readonly T[]; readonly omitted: number } {
  const kept = items.filter((item) => {
    const abs = resolve(base, pathOf(item))
    return !(isSecretFile(abs, bypass) || isSelfProtected(abs, dataDir))
  })
  return { kept, omitted: items.length - kept.length }
}

/** Note suffix reporting how many results were withheld; empty when none were. */
function omittedNote(omitted: number): string {
  return omitted > 0 ? ` (${omitted} protected files omitted)` : ''
}

/** Largest prefix of `items` whose serialized op result fits `budgetBytes`. */
function fitList<T>(
  items: readonly T[],
  budgetBytes: number,
  wrap: (kept: readonly T[]) => unknown,
): { readonly kept: readonly T[]; readonly more: number } {
  const n = largestFittingPrefix(
    items.length,
    (k) => byteLength(JSON.stringify([wrap(items.slice(0, k))], null, 2)),
    budgetBytes,
  )
  return { kept: items.slice(0, n), more: items.length - n }
}

/**
 * Bytes a read op needs to return its whole requested range, including the
 * per-op reserve. Infinity for ops that are not plain reads or are too large to
 * estimate cheaply, so they take whatever share is left.
 */
interface CachedReadFile {
  readonly st: BigIntStats
  readonly bytes: Buffer
  readonly decoded: ReturnType<typeof detectAndDecodeText>
}

function readDemandBytes(
  opDef: Record<string, unknown>,
  ctx: ToolContext,
  roots: readonly string[],
  readCache: Map<string, CachedReadFile>,
  bypass?: ReadonlySet<PolicyBypassFeature>,
): number {
  if (opDef.op !== 'read' || typeof opDef.path !== 'string' || !opDef.path) {
    return Number.POSITIVE_INFINITY
  }
  try {
    const safeCwd = resolveInRoots(ctx.cwd, ctx.cwd, roots, true)
    const resolved = resolveInRoots(opDef.path, safeCwd, roots, true)
    if (isSecretFile(resolved, bypass)) return READ_OP_RESERVE
    const st = statSync(resolved, { bigint: true })
    if (!st.isFile() || Number(st.size) > MAX_READ_FILE_BYTES) {
      return st.isFile() ? Number.POSITIVE_INFINITY : READ_OP_RESERVE
    }
    const bytes = readFileSync(resolved)
    const decoded = detectAndDecodeText(bytes, resolved)
    readCache.set(resolved, { st, bytes, decoded })
    const lines = decoded.text.split('\n')
    if (lines.at(-1) === '') lines.pop()
    const startLine =
      typeof opDef.start_line === 'number' && Number.isInteger(opDef.start_line)
        ? Math.max(1, opDef.start_line)
        : 1
    const endLine =
      typeof opDef.end_line === 'number' && Number.isInteger(opDef.end_line)
        ? Math.min(lines.length, opDef.end_line)
        : lines.length
    let cost = READ_OP_RESERVE + jsonBytes(resolved)
    for (const line of lines.slice(startLine - 1, endLine)) {
      cost += byteLength(JSON.stringify(line)) + 2
    }
    return cost
  } catch {
    return READ_OP_RESERVE
  }
}

function readLargeFileLineRange(
  filePath: string,
  startLine: number,
  endLineReq: number,
): {
  readonly lines: readonly string[]
  readonly hasMoreLines: boolean
  readonly binary: boolean
  readonly sizeBytes: number
  readonly ext: string
  readonly hint?: string
  readonly magic?: Record<string, unknown>
  readonly sha256Prefix?: string
} {
  const st = statSync(filePath, { bigint: true })
  if (!st.isFile()) {
    throw new HarnessError(`Path is not a regular file: ${filePath}`, 'FS_BAD_PATH')
  }
  const sizeBytes = Number(st.size)
  const ext = extname(filePath).toLowerCase()

  const startLineClamped = Math.max(1, startLine)
  const requestedEnd =
    typeof endLineReq === 'number' && Number.isInteger(endLineReq)
      ? endLineReq
      : startLineClamped + 199
  const endLineClamped = Math.min(requestedEnd, startLineClamped + 1999)

  const fd = openSync(filePath, 'r')
  try {
    const chunkBuf = Buffer.alloc(65536)
    const bytesRead = readSync(fd, chunkBuf, 0, 65536, 0)
    let encoding: 'utf-8' | 'utf-16le' | 'utf-16be' = 'utf-8'
    let startOffset = 0
    if (bytesRead > 0) {
      const firstChunk = chunkBuf.subarray(0, bytesRead)
      if (bytesRead >= 2 && firstChunk[0] === 0xff && firstChunk[1] === 0xfe) {
        encoding = 'utf-16le'
        startOffset = 2
      } else if (bytesRead >= 2 && firstChunk[0] === 0xfe && firstChunk[1] === 0xff) {
        encoding = 'utf-16be'
        startOffset = 2
      } else if (firstChunk.includes(0)) {
        const magic = detectBinaryMagic(firstChunk, ext)
        const sha256Prefix = createHash('sha256').update(firstChunk).digest('hex').slice(0, 16)
        return {
          lines: [],
          hasMoreLines: false,
          binary: true,
          sizeBytes,
          ext,
          magic,
          sha256Prefix,
          hint: 'Binary file detected; use host(action="file_info") for PE/ZIP/APK/SQLite metadata, artifact download_url, op=sql (for SQLite), or exec/python.',
        }
      }
    }

    const lines: string[] = []
    let currentLine = 1
    let lineBuf = ''
    const readBuf = Buffer.alloc(65536)
    const decoder = new TextDecoder(encoding, { fatal: false })
    let fileOffset = startOffset
    let prevEndedWithCr = false
    let hasMoreLines = false

    const consumeText = (chunkText: string): void => {
      let idx = 0
      if (prevEndedWithCr) {
        prevEndedWithCr = false
        if (chunkText.startsWith('\n')) {
          idx = 1
        }
        if (currentLine >= startLineClamped && currentLine <= endLineClamped) {
          lines.push(lineBuf)
        }
        currentLine++
        lineBuf = ''
        if (currentLine > endLineClamped) {
          if (idx < chunkText.length) hasMoreLines = true
          return
        }
      }
      for (; idx < chunkText.length; idx++) {
        const ch = chunkText[idx]
        if (ch === '\r') {
          if (idx + 1 < chunkText.length) {
            if (chunkText[idx + 1] === '\n') idx++
            if (currentLine >= startLineClamped && currentLine <= endLineClamped) {
              lines.push(lineBuf)
            }
            currentLine++
            lineBuf = ''
            if (currentLine > endLineClamped) {
              if (idx + 1 < chunkText.length) hasMoreLines = true
              break
            }
          } else {
            prevEndedWithCr = true
          }
        } else if (ch === '\n') {
          if (currentLine >= startLineClamped && currentLine <= endLineClamped) {
            lines.push(lineBuf)
          }
          currentLine++
          lineBuf = ''
          if (currentLine > endLineClamped) {
            if (idx + 1 < chunkText.length) hasMoreLines = true
            break
          }
        } else {
          lineBuf += ch
        }
      }
    }

    while (true) {
      const n = readSync(fd, readBuf, 0, 65536, fileOffset)
      if (n <= 0) break
      let chunkStr = decoder.decode(readBuf.subarray(0, n), { stream: true })
      if (fileOffset === startOffset && startOffset === 0 && chunkStr.startsWith('\uFEFF')) {
        chunkStr = chunkStr.slice(1)
      }
      fileOffset += n
      consumeText(chunkStr)
      if (currentLine > endLineClamped) {
        if (!hasMoreLines && fileOffset < sizeBytes) hasMoreLines = true
        break
      }
    }
    const tailStr = decoder.decode()
    if (tailStr && currentLine <= endLineClamped) {
      consumeText(tailStr)
    }
    if (prevEndedWithCr && currentLine <= endLineClamped) {
      if (currentLine >= startLineClamped) lines.push(lineBuf)
      currentLine++
      lineBuf = ''
    }

    if (currentLine >= startLineClamped && currentLine <= endLineClamped && lineBuf.length > 0) {
      lines.push(lineBuf)
    }

    return { lines, hasMoreLines, binary: false, sizeBytes, ext }
  } finally {
    closeSync(fd)
  }
}

const SAFE_INTROSPECTION_PRAGMAS = new Set([
  'table_info',
  'table_xinfo',
  'table_list',
  'index_list',
  'index_info',
  'index_xinfo',
  'foreign_key_list',
  'database_list',
  'compile_options',
  'collation_list',
  'function_list',
  'pragma_list',
  'module_list',
])

const ALLOWED_SQL_STARTS = new Set(['SELECT', 'WITH', 'EXPLAIN', 'VALUES', 'PRAGMA'])

/**
 * Strips leading comments/whitespace, verifies a single statement starting with a read-only
 * keyword, and returns the trimmed SQL body. Enforcement of read-only/no-ATTACH is done by
 * SQLite itself via `readOnly: true`, `PRAGMA query_only = ON`, `limits.attach = 0`, and
 * `setAuthorizer`.
 */
function prepareReadOnlySql(rawSql: string): string {
  let s = rawSql.trim()
  while (s.startsWith('--') || s.startsWith('/*')) {
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n')
      s = nl === -1 ? '' : s.slice(nl + 1).trim()
    } else {
      const end = s.indexOf('*/')
      s = end === -1 ? '' : s.slice(end + 2).trim()
    }
  }
  if (!s) {
    throw new HarnessError('sql query cannot be empty', 'INVALID_ARGS', {
      hint: 'Provide a single SELECT, WITH, EXPLAIN, VALUES, or read-only PRAGMA query.',
    })
  }
  const kw = /^[A-Za-z_]+/.exec(s)?.[0]?.toUpperCase()
  if (!kw || !ALLOWED_SQL_STARTS.has(kw)) {
    throw new HarnessError(
      `Unsupported SQL statement '${kw ?? 'unknown'}' rejected in read-only op=sql`,
      'INVALID_ARGS',
      {
        hint: 'op=sql is strictly read-only (SELECT/WITH/EXPLAIN/VALUES/read-only PRAGMA). Use exec with sqlite3/node for writes.',
      },
    )
  }
  // Reject multiple statements by finding a semicolon outside quotes/comments with trailing tokens.
  let quote: string | null = null
  let inLine = false
  let inBlock = false
  let semi = -1
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    const n = s[i + 1]
    if (inLine) {
      if (c === '\n') inLine = false
      continue
    }
    if (inBlock) {
      if (c === '*' && n === '/') {
        inBlock = false
        i++
      }
      continue
    }
    if (quote) {
      if (c === quote) {
        if (quote !== '`' && quote !== ']' && n === quote) i++
        else quote = null
      }
      continue
    }
    if (c === '-' && n === '-') {
      inLine = true
      i++
    } else if (c === '/' && n === '*') {
      inBlock = true
      i++
    } else if (c === "'" || c === '"' || c === '`') {
      quote = c
    } else if (c === '[') {
      quote = ']'
    } else if (c === ';') {
      semi = i
      if (s.slice(i + 1).trim() !== '') {
        throw new HarnessError(
          'Multiple SQL statements are not allowed in op=sql',
          'INVALID_ARGS',
          {
            hint: 'Execute a single read-only query per sql op.',
          },
        )
      }
      break
    }
  }
  return semi !== -1 ? s.slice(0, semi).trim() : s
}
/** Fields each op accepts (besides `op`) and the string fields it cannot run without. */
const OP_FIELDS: Record<
  string,
  { readonly accepts: readonly string[]; readonly requires: readonly string[] }
> = {
  read: { accepts: ['path', 'start_line', 'end_line'], requires: ['path'] },
  outline: { accepts: ['path'], requires: ['path'] },
  search: {
    accepts: ['pattern', 'path', 'glob', 'fixed_strings', 'case_sensitive', 'max_results'],
    requires: ['pattern'],
  },
  glob: { accepts: ['glob', 'path', 'max_results'], requires: ['glob'] },
  git_status: { accepts: ['path'], requires: [] },
  git_diff: { accepts: ['path', 'staged', 'rev'], requires: [] },
  git_log: { accepts: ['path', 'rev', 'max_results'], requires: [] },
  sql: { accepts: ['path', 'sql'], requires: ['path', 'sql'] },
  set_cwd: { accepts: ['path'], requires: ['path'] },
  job: { accepts: ['job_id', 'offset', 'wait_s', 'from_spill'], requires: [] },
}

/** Rejects fields the op does not accept (a silent ignore would run a wrong query) and missing required fields. */
export function applyReadOnlySqliteGuards(sqliteDb: DatabaseSync): void {
  if (typeof sqliteDb.setAuthorizer !== 'function' || !sqliteDb.limits) {
    throw new HarnessError(
      'code_query sql requires a newer Node.js with DatabaseSync setAuthorizer and limits support (Node 24.22+ or 26.7+).',
      'INTERNAL',
    )
  }
  sqliteDb.exec('PRAGMA query_only = ON;')
  sqliteDb.limits.attach = 0
  sqliteDb.setAuthorizer((action, arg1, arg2) => {
    if (
      action === sqliteConstants.SQLITE_SELECT ||
      action === sqliteConstants.SQLITE_READ ||
      action === sqliteConstants.SQLITE_FUNCTION ||
      action === sqliteConstants.SQLITE_RECURSIVE
    ) {
      return sqliteConstants.SQLITE_OK
    }
    if (action === sqliteConstants.SQLITE_PRAGMA) {
      if (
        arg2 === null ||
        (typeof arg1 === 'string' && SAFE_INTROSPECTION_PRAGMAS.has(arg1.toLowerCase()))
      ) {
        return sqliteConstants.SQLITE_OK
      }
    }
    return sqliteConstants.SQLITE_DENY
  })
}

function validateOpFields(opType: string, opDef: Record<string, unknown>): void {
  const spec = OP_FIELDS[opType]
  if (!spec) return
  for (const key of Object.keys(opDef)) {
    if (key === 'op' || spec.accepts.includes(key)) continue
    const suggestion =
      spec.requires.length === 1
        ? Object.keys(OP_FIELDS).find(
            (other) =>
              other !== opType &&
              OP_FIELDS[other]?.requires.length === 1 &&
              OP_FIELDS[other]?.requires[0] === key,
          )
          ? `; did you mean '${spec.requires[0]}'?`
          : ''
        : ''
    throw new HarnessError(
      `code_query op '${opType}' does not accept field '${key}'. Accepted fields: ${['op', ...spec.accepts].join(', ')}${suggestion}`,
      'INVALID_ARGS',
    )
  }
  for (const field of spec.requires) {
    const value = opDef[field]
    if (typeof value !== 'string' || value === '') {
      throw new HarnessError(
        `code_query op '${opType}' requires a non-empty '${field}' field`,
        'INVALID_ARGS',
      )
    }
  }
}

/**
 * Divides the result budget across operations. Reads return a version token even when the body is partial.
 */
export function createCodeQueryTool(deps: CodeQueryDeps): ToolDefinition {
  const bypass = deps.policyBypass?.length ? new Set(deps.policyBypass) : undefined
  const observations =
    deps.observations ??
    (deps.db ? createSqliteObservationStore(deps.db) : createInMemoryObservationStore())
  const spillWriter: SpillWriter | undefined =
    deps.spillWriter ??
    (deps.dataDir
      ? (sessionId, name, content) =>
          saveSessionSpill(deps.dataDir as string, sessionId, name, content)
      : undefined)

  return {
    name: 'code_query',
    title: 'Code Query',
    description:
      'Execute up to 16 read, outline, ripgrep search/glob, git query, or exec job status/output (op=job) operations. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        ops: {
          type: 'array',
          description: 'Query operations to execute (1 to 16 items).',
          minItems: 1,
          maxItems: 16,
          items: {
            type: 'object',
            properties: {
              op: {
                type: 'string',
                enum: [
                  'read',
                  'outline',
                  'search',
                  'glob',
                  'git_status',
                  'git_diff',
                  'git_log',
                  'sql',
                  'set_cwd',
                  'job',
                ],
              },
              path: { type: 'string', description: 'Target file or directory path' },
              sql: { type: 'string', description: 'Read-only SQLite query for op=sql' },
              start_line: { type: 'integer', minimum: 1 },
              end_line: { type: 'integer', minimum: 1 },
              pattern: { type: 'string', description: 'op=search: regex' },
              glob: { type: 'string', description: 'op=glob/search: file glob' },
              fixed_strings: { type: 'boolean' },
              case_sensitive: { type: 'boolean' },
              rev: { type: 'string' },
              staged: { type: 'boolean' },
              max_results: { type: 'integer', minimum: 1, maximum: 500 },
              job_id: {
                type: 'string',
                description: 'op=job: exec job to read (omit to list)',
              },
              offset: {
                type: 'integer',
                minimum: 0,
              },
              wait_s: {
                type: 'number',
                minimum: 0,
                maximum: 45,
                description: 'op=job: wait for it to finish',
              },
              from_spill: {
                type: 'boolean',
                description: 'op=job: page the saved output from offset',
              },
            },
            required: ['op'],
            additionalProperties: false,
          },
        },
        max_bytes: {
          type: 'integer',
          minimum: 1024,
          maximum: 262144,
          description: 'Total response byte budget split across operations.',
        },
      },
      required: ['ops'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Code Query',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
      if (ctx.signal?.aborted) {
        throw new HarnessError('Operation cancelled', 'CALL_CANCELLED')
      }
      const rawOps = args.ops
      if (!Array.isArray(rawOps) || rawOps.length === 0 || rawOps.length > 16) {
        throw new HarnessError('ops must be a non-empty array of at most 16 items', 'INVALID_ARGS')
      }

      const maxBytesTotal =
        typeof args.max_bytes === 'number' && Number.isInteger(args.max_bytes)
          ? Math.min(TOOL_RESULT_BUDGET_BYTES, Math.max(1024, args.max_bytes))
          : DEFAULT_MAX_BYTES
      const envelopeReserve = rawOps.length * 16
      const poolBytes = maxBytesTotal - envelopeReserve
      const fairShare = Math.max(256, Math.floor(poolBytes / rawOps.length))
      const readCache = new Map<string, CachedReadFile>()
      const opBudgets = waterFill(
        rawOps.map((opDef) => readDemandBytes(opDef, ctx, deps.roots, readCache, bypass)),
        poolBytes,
      )

      const results = new Array<Record<string, unknown>>(rawOps.length)
      let nextIndex = 0
      let cachedRgPath: string | undefined

      const getRgPath = (): string => {
        if (!cachedRgPath) {
          cachedRgPath = resolveRgPath(deps.rgPath)
        }
        return cachedRgPath
      }

      const runOneOp = async (
        opDef: Record<string, unknown>,
        opIndex: number,
      ): Promise<Record<string, unknown>> => {
        if (ctx.signal?.aborted) {
          throw new HarnessError('Operation cancelled', 'CALL_CANCELLED')
        }
        const opType = typeof opDef.op === 'string' ? opDef.op : ''
        validateOpFields(opType, opDef)
        const safeCwd = resolveInRoots(ctx.cwd, ctx.cwd, deps.roots, true)
        const perOpBudget = Math.max(256, opBudgets[opIndex] ?? fairShare)

        if (opType === 'read') {
          if (ctx.signal?.aborted) {
            throw new HarnessError('Operation cancelled', 'CALL_CANCELLED')
          }
          const p = typeof opDef.path === 'string' ? opDef.path : ''
          if (!p) throw new HarnessError('read op requires path', 'INVALID_ARGS')
          const resolved = resolveInRoots(p, safeCwd, deps.roots, true)
          if (rawOps.length > 1 && isSecretFile(resolved, bypass)) {
            return {
              op: 'read',
              path: p,
              needsApproval: true,
              error:
                'Secret file requires owner approval; request this file alone in a single-op code_query call.',
            }
          }
          const tKey = targetKey(resolved)
          const cached = readCache.get(resolved)
          const st = cached?.st ?? statSync(resolved, { bigint: true })
          if (!st.isFile()) {
            throw new HarnessError(`Path is not a regular file: ${resolved}`, 'FS_BAD_PATH')
          }
          if (Number(st.size) > MAX_READ_FILE_BYTES) {
            if (typeof opDef.start_line === 'number' || typeof opDef.end_line === 'number') {
              const startLineReq =
                typeof opDef.start_line === 'number' && Number.isInteger(opDef.start_line)
                  ? opDef.start_line
                  : 1
              const endLineReq =
                typeof opDef.end_line === 'number' && Number.isInteger(opDef.end_line)
                  ? opDef.end_line
                  : undefined
              const res = readLargeFileLineRange(resolved, startLineReq, endLineReq as number)
              if (res.binary) {
                return {
                  op: 'read',
                  path: resolved,
                  binary: true,
                  sizeBytes: res.sizeBytes,
                  ext: res.ext,
                  ...(res.magic ? res.magic : {}),
                  ...(res.sha256Prefix ? { sha256Prefix: res.sha256Prefix } : {}),
                  hint: res.hint ?? BINARY_FILE_HINT,
                }
              }
              const actualStart = Math.max(1, startLineReq)
              const chunk = takeReadChunk(
                res.lines,
                perOpBudget,
                resolved,
                deps.dataDir,
                ctx.sessionId,
              )
              const shownEnd = chunk.count > 0 ? actualStart + chunk.count - 1 : actualStart - 1
              const more = res.hasMoreLines || res.lines.length > chunk.count || chunk.cutLine
              return {
                op: 'read',
                path: p,
                resolvedPath: resolved,
                rangedLargeRead: true,
                sizeBytes: res.sizeBytes,
                start_line: actualStart,
                end_line: shownEnd,
                returned_lines: chunk.count,
                truncated: more,
                ...(more ? { next_start_line: shownEnd + 1 } : {}),
                content: chunk.text,
              }
            }
            return {
              op: 'read',
              path: resolved,
              binary: true,
              tooLarge: true,
              sizeBytes: Number(st.size),
              ext: extname(resolved).toLowerCase(),
              hint: 'File exceeds 4 MiB full read cap; pass start_line/end_line for ranged reads, or use artifact download_url or exec/python.',
            }
          }
          const bytes = cached?.bytes ?? readFileSync(resolved)
          let decoded: ReturnType<typeof detectAndDecodeText>
          try {
            decoded = cached?.decoded ?? detectAndDecodeText(bytes, resolved)
          } catch (err) {
            if (err instanceof HarnessError && err.code === 'FS_NOT_TEXT') {
              const head = bytes.subarray(0, Math.min(bytes.byteLength, 65536))
              const ext = extname(resolved).toLowerCase()
              const magic = detectBinaryMagic(head, ext)
              return {
                op: 'read',
                path: resolved,
                binary: true,
                sizeBytes: bytes.byteLength,
                ext,
                ...magic,
                sha256Prefix: createHash('sha256').update(bytes).digest('hex').slice(0, 16),
                hint: BINARY_FILE_HINT,
              }
            }
            throw err
          }
          const verInfo = computeFileVersionFromBytes(bytes, st)
          observations.record(ctx.sessionId, tKey, verInfo.version, {
            size: verInfo.size,
            mtimeMs: verInfo.mtimeMs,
            transportId: ctx.transportId,
          })

          const lines = decoded.text.split('\n')
          if (lines.at(-1) === '') lines.pop()
          const startLine =
            typeof opDef.start_line === 'number' && Number.isInteger(opDef.start_line)
              ? Math.max(1, opDef.start_line)
              : 1
          const endLine =
            typeof opDef.end_line === 'number' && Number.isInteger(opDef.end_line)
              ? Math.min(lines.length, opDef.end_line)
              : lines.length

          const sliced = lines.slice(startLine - 1, endLine)
          const chunk = takeReadChunk(sliced, perOpBudget, resolved, deps.dataDir, ctx.sessionId)
          const shownEnd = chunk.count > 0 ? startLine + chunk.count - 1 : startLine - 1
          const more = sliced.length > chunk.count || chunk.cutLine
          const spill =
            more && spillWriter
              ? await spillWriter(
                  ctx.sessionId,
                  `read-${opIndex}-${createHash('sha256').update(tKey).digest('hex').slice(0, 8)}.txt`,
                  sliced.join('\n'),
                )
              : undefined

          return {
            op: 'read',
            path: p,
            resolvedPath: resolved,
            version: verInfo.version,
            encoding: decoded.encoding,
            line_ending: decoded.lineEnding,
            total_lines: lines.length,
            start_line: startLine,
            end_line: shownEnd,
            returned_lines: chunk.count,
            truncated: more,
            ...(more
              ? {
                  next_start_line: shownEnd + 1,
                  note: `(lines ${startLine}-${shownEnd} of ${lines.length} shown; continue with start_line=${shownEnd + 1})`,
                }
              : {}),
            ...(spill ? { spill_path: spill.path } : {}),
            content: chunk.text,
          }
        }

        if (opType === 'outline') {
          if (ctx.signal?.aborted) {
            throw new HarnessError('Operation cancelled', 'CALL_CANCELLED')
          }
          const p = typeof opDef.path === 'string' ? opDef.path : ''
          if (!p) throw new HarnessError('outline op requires path', 'INVALID_ARGS')
          const resolved = resolveInRoots(p, safeCwd, deps.roots, true)
          if (rawOps.length > 1 && isSecretFile(resolved, bypass)) {
            return {
              op: 'outline',
              path: p,
              needsApproval: true,
              error:
                'Secret file requires owner approval; request this file alone in a single-op code_query call.',
            }
          }
          const tKey = targetKey(resolved)
          const st = statSync(resolved, { bigint: true })
          if (!st.isFile()) {
            throw new HarnessError(`Path is not a regular file: ${resolved}`, 'FS_BAD_PATH')
          }
          const bytes = readFileSync(resolved)
          if (bytes.byteLength > MAX_READ_FILE_BYTES) {
            throw new HarnessError(
              `File size ${bytes.byteLength} exceeds maxBytes ${MAX_READ_FILE_BYTES}`,
              'FS_TOO_LARGE',
            )
          }
          const decoded = detectAndDecodeText(bytes, resolved)
          const verInfo = computeFileVersionFromBytes(bytes, st)
          observations.record(ctx.sessionId, tKey, verInfo.version, {
            size: verInfo.size,
            mtimeMs: verInfo.mtimeMs,
            transportId: ctx.transportId,
          })

          const items = extractOutline(decoded.text)
          const jsonItems = JSON.stringify(items)
          if (Buffer.byteLength(jsonItems, 'utf8') > perOpBudget) {
            const bounded = await boundText(
              items.map((item) => `L${item.line}: ${item.text}`).join('\n'),
              perOpBudget,
              ctx.sessionId,
              `outline-${opIndex}.txt`,
              spillWriter,
            )
            return {
              op: 'outline',
              path: p,
              version: verInfo.version,
              truncated: true,
              ...(bounded.spillPath ? { spill_path: bounded.spillPath } : {}),
              text: bounded.text,
            }
          }

          return {
            op: 'outline',
            path: p,
            version: verInfo.version,
            items,
          }
        }

        if (opType === 'search') {
          const pattern = typeof opDef.pattern === 'string' ? opDef.pattern : ''
          if (!pattern) throw new HarnessError('search op requires pattern', 'INVALID_ARGS')
          const pStr = typeof opDef.path === 'string' ? opDef.path : undefined
          const targetPaths = pStr ? [resolveInRoots(pStr, safeCwd, deps.roots, true)] : [safeCwd]
          const glob = typeof opDef.glob === 'string' ? opDef.glob : undefined
          const fixedStrings = opDef.fixed_strings === true
          const caseSensitive = opDef.case_sensitive !== false
          const maxResults =
            typeof opDef.max_results === 'number' && Number.isInteger(opDef.max_results)
              ? Math.min(500, Math.max(1, opDef.max_results))
              : 100

          const matches = await runRgSearch({
            rgPath: getRgPath(),
            cwd: safeCwd,
            pattern,
            paths: targetPaths,
            glob,
            fixedStrings,
            caseSensitive,
            maxResults,
            signal: ctx.signal,
          })

          const visible = omitProtectedPaths(matches, (m) => m.path, safeCwd, deps.dataDir, bypass)
          const omitNote = omittedNote(visible.omitted)
          const fit = fitList(visible.kept, perOpBudget - 256, (kept) => ({
            op: 'search',
            matches: kept,
          }))
          if (fit.more === 0) {
            return omitNote
              ? { op: 'search', matches: fit.kept, note: omitNote.trim() }
              : { op: 'search', matches }
          }
          return {
            op: 'search',
            truncated: true,
            total_matches: visible.kept.length,
            shown: fit.kept.length,
            matches: fit.kept,
            note: `(+${fit.more} more, narrow the pattern)${omitNote}`,
          }
        }

        if (opType === 'glob') {
          const pStr = typeof opDef.path === 'string' ? opDef.path : undefined
          const targetPaths = pStr ? [resolveInRoots(pStr, safeCwd, deps.roots, true)] : [safeCwd]
          const glob = typeof opDef.glob === 'string' ? opDef.glob : undefined
          const maxResults =
            typeof opDef.max_results === 'number' && Number.isInteger(opDef.max_results)
              ? Math.min(500, Math.max(1, opDef.max_results))
              : 200

          const files = await runRgFiles({
            rgPath: getRgPath(),
            cwd: safeCwd,
            paths: targetPaths,
            glob,
            maxResults,
            signal: ctx.signal,
          })

          const visible = omitProtectedPaths(files, (f) => f, safeCwd, deps.dataDir, bypass)
          const omitNote = omittedNote(visible.omitted)
          const fit = fitList(visible.kept, perOpBudget - 256, (kept) => ({
            op: 'glob',
            files: kept,
          }))
          if (fit.more === 0) {
            return omitNote
              ? { op: 'glob', files: fit.kept, note: omitNote.trim() }
              : { op: 'glob', files }
          }
          return {
            op: 'glob',
            truncated: true,
            shown: fit.kept.length,
            files: fit.kept,
            note: `(+${fit.more} more, narrow the pattern)${omitNote}`,
          }
        }

        if (opType === 'git_status' || opType === 'git_diff' || opType === 'git_log') {
          const pStr = typeof opDef.path === 'string' ? opDef.path : undefined
          const repoRoot = pStr ? undefined : await enclosingRepoRoot(safeCwd, ctx.signal)
          const pathspecs = pStr
            ? [resolveInRoots(pStr, safeCwd, deps.roots, false)]
            : repoRoot
              ? ['.']
              : undefined

          let rawOut: string
          if (opType === 'git_status') {
            rawOut = await gitStatus(safeCwd, pathspecs, ctx.signal)
          } else if (opType === 'git_diff') {
            rawOut = await gitDiff(safeCwd, {
              staged: opDef.staged === true,
              rev: typeof opDef.rev === 'string' ? opDef.rev : undefined,
              pathspecs,
              signal: ctx.signal,
            })
          } else {
            rawOut = await gitLog(safeCwd, {
              rev: typeof opDef.rev === 'string' ? opDef.rev : undefined,
              maxCount:
                typeof opDef.max_results === 'number' && Number.isInteger(opDef.max_results)
                  ? Math.min(500, Math.max(1, opDef.max_results))
                  : 50,
              pathspecs,
              signal: ctx.signal,
            })
          }

          const bounded = await boundText(
            rawOut,
            perOpBudget,
            ctx.sessionId,
            `${opType}-${opIndex}.txt`,
            spillWriter,
          )
          return {
            op: opType,
            ...(repoRoot
              ? {
                  note: `${safeCwd} is a subfolder of the repo at ${repoRoot}; only this folder is shown. Pass path=<repo root> for all of it.`,
                }
              : {}),
            truncated: bounded.truncated,
            ...(bounded.spillPath ? { spill_path: bounded.spillPath } : {}),
            output: bounded.text,
          }
        }

        if (opType === 'job') {
          if (!deps.jobs || !deps.dataDir) {
            throw new HarnessError('op=job is not available here', 'INVALID_ARGS')
          }
          if (opDef.job_id === undefined) {
            return { op: 'job', ...listJobs(deps.jobs, ctx).structuredContent }
          }
          const res = await pollJob(
            deps.jobs,
            deps.dataDir,
            { ...opDef, max_bytes: perOpBudget },
            ctx,
          )
          return { op: 'job', ...res.structuredContent }
        }

        if (opType === 'set_cwd') {
          const p = typeof opDef.path === 'string' ? opDef.path : ''
          if (!p) throw new HarnessError('set_cwd op requires path', 'INVALID_ARGS')
          const resolved = resolveInRoots(p, safeCwd, deps.roots, true)
          if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
            throw new HarnessError(`Directory not found: ${resolved}`, 'FS_NOT_FOUND')
          }
          ctx.setCwd?.(resolved)
          const instructions = loadWorkspaceInstructions(resolved, 2500)
          return {
            op: 'set_cwd',
            cwd: resolved,
            ...(instructions ? { instructions } : {}),
          }
        }

        if (opType === 'sql') {
          const p = typeof opDef.path === 'string' ? opDef.path : ''
          const rawSql = typeof opDef.sql === 'string' ? opDef.sql : ''
          if (!p || !rawSql) {
            throw new HarnessError('sql op requires path and sql', 'INVALID_ARGS')
          }
          const resolved = resolveInRoots(p, safeCwd, deps.roots, true)
          if (rawOps.length > 1 && isSecretFile(resolved, bypass)) {
            return {
              op: 'sql',
              path: p,
              needsApproval: true,
              error:
                'Secret file requires owner approval; request this file alone in a single-op code_query call.',
            }
          }
          if (!statSync(resolved, { bigint: true }).isFile()) {
            throw new HarnessError(`Path is not a regular file: ${resolved}`, 'FS_BAD_PATH')
          }
          const cleanSql = prepareReadOnlySql(rawSql)
          let sqliteDb: DatabaseSync | undefined
          try {
            sqliteDb = new DatabaseSync(resolved, { readOnly: true })
            applyReadOnlySqliteGuards(sqliteDb)
            const collected: unknown[] = []
            let totalRows = 0
            let hasMore = false
            for (const row of sqliteDb.prepare(cleanSql).iterate()) {
              totalRows++
              if (collected.length < 200) {
                collected.push(row)
              } else {
                hasMore = true
                if (totalRows >= 10_000) break
              }
            }
            const baseObj = {
              op: 'sql',
              path: resolved,
              rowCount: collected.length,
              ...(hasMore ? { truncated: true, totalRows } : {}),
              rows: collected,
            }
            const budgeted = fitToBudget(baseObj, ['rows'], TOOL_RESULT_BUDGET_BYTES)
            const keptRows = (budgeted.payload as { rows: unknown[] }).rows
            return {
              op: 'sql',
              path: resolved,
              rowCount: keptRows.length,
              ...(hasMore || (budgeted.omitted.rows ?? 0) > 0
                ? { truncated: true, totalRows }
                : {}),
              rows: keptRows,
            }
          } catch (err) {
            if (err instanceof HarnessError) throw err
            throw new HarnessError(
              `SQLite query failed: ${err instanceof Error ? err.message : String(err)}`,
              'INVALID_ARGS',
              {
                cause: err,
                hint: 'Verify file is a valid SQLite database and check schema via host(action="file_info") or SELECT name, sql FROM sqlite_master.',
              },
            )
          } finally {
            sqliteDb?.close()
          }
        }

        throw new HarnessError(`Unsupported query op: ${opType}`, 'INVALID_ARGS')
      }

      const worker = async (): Promise<void> => {
        while (true) {
          const idx = nextIndex++
          if (idx >= rawOps.length) return
          const raw = rawOps[idx]
          if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
            results[idx] = {
              op: 'unknown',
              error: 'Operation must be an object',
              code: 'INVALID_ARGS',
            }
            continue
          }
          const opDef = raw as Record<string, unknown>
          const opType = typeof opDef.op === 'string' ? opDef.op : 'unknown'
          try {
            results[idx] = await runOneOp(opDef, idx)
          } catch (err) {
            if (err instanceof HarnessError) {
              results[idx] = {
                op: opType,
                error: err.message,
                code: err.code,
                ...(err.hint ? { hint: err.hint } : {}),
              }
            } else {
              results[idx] = {
                op: opType,
                error: err instanceof Error ? err.message : String(err),
                code: 'INTERNAL',
              }
            }
          }
        }
      }

      const workerCount = Math.min(MAX_CONCURRENCY, rawOps.length)
      const workers: Array<Promise<void>> = []
      for (let i = 0; i < workerCount; i++) {
        workers.push(worker())
      }
      await Promise.all(workers)

      let textOut = JSON.stringify(results, null, 2)
      if (Buffer.byteLength(textOut, 'utf8') > maxBytesTotal) {
        const bounded = await boundText(
          textOut,
          maxBytesTotal,
          ctx.sessionId,
          'code-query-results.json',
          spillWriter,
        )
        textOut = bounded.spillPath
          ? `${bounded.text}\n[truncated; full output spilled to ${bounded.spillPath}. Read smaller ranges with start_line/end_line or inspect spill_path.]`
          : bounded.text
      }

      return {
        content: [{ type: 'text', text: textOut }],
        structuredContent: { results },
      }
    },
  }
}
