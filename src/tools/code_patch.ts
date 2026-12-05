/**
 * Code Patch tool definition and atomic multi-file transactional engine.
 */

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { ensureNativeBinary } from '../../native/build.ts'
import type { HarnessDb } from '../db/db.ts'
import { HarnessError } from '../errors.ts'
import { applyHunks, formatNoMatchFailure } from '../fs/patch-apply.ts'
import { PatchParseError } from '../fs/patch-parse.ts'
import type { AppliedHunkInfo, PatchOperation } from '../fs/patch-types.ts'
import { assertSafePathLexical, resolveInRoots, targetKey } from '../fs/paths.ts'
import {
  atomicWriteFile,
  detectAndDecodeText,
  encodeTextWithMeta,
  type LineEndingKind,
  type TextEncodingKind,
  withTargetLocks,
} from '../fs/textio.ts'
import { computeFileVersion, computeFileVersionFromBytes } from '../fs/version.ts'
import { IS_WIN, isPathInside } from '../platform.ts'
import { parsePatchCached } from '../policy/targets.ts'
import { TextRetainer } from '../retention/retain.ts'
import { MASK_TAG } from '../retention/secrets.ts'
import type { ToolContext, ToolDefinition, ToolResult } from '../types.ts'
import { createSqliteObservationStore, type FsObservationStore } from './code_query.ts'

const execFileAsync = promisify(execFile)
const MAX_DIFF_BYTES = 8192

export interface PatchJournalEntry {
  readonly path: string
  readonly targetKey: string
  readonly kind: 'add' | 'update' | 'delete'
  readonly moveTo?: string
  readonly existedBefore: boolean
  readonly preVersion?: string
  readonly preImageBuffer?: Buffer
  readonly postExists: boolean
  readonly postVersion?: string
}

export interface PatchJournalStore {
  readonly begin: (record: {
    readonly patchId: string
    readonly callId: string
    readonly sessionId: string
    readonly status: 'committing'
    readonly entries: readonly PatchJournalEntry[]
  }) => void
  readonly markCommitted: (patchId: string) => void
  readonly markRolledBack: (patchId: string, errorMessage: string) => void
  readonly markInterrupted?: (patchId: string, errorMessage: string) => void
}

export type MutatingHandleVerifier = (paths: readonly string[]) => Promise<void> | void

export interface CodePatchDeps {
  readonly roots: readonly string[]
  readonly dataDir?: string
  readonly jobwrapPath?: string
  readonly db?: HarnessDb
  readonly observations?: FsObservationStore
  readonly journal?: PatchJournalStore
  readonly verifyMutatingProcess?: MutatingHandleVerifier
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function createNoopObservationStore(): FsObservationStore {
  return {
    get: () => undefined,
    record: () => {},
  }
}

/**
 * Create a PatchJournalStore backed by HarnessDb's patch_journal and patch_files tables.
 */
export function createSqlitePatchJournalStore(db: HarnessDb): PatchJournalStore {
  const insertJournal = db.prepare(
    'INSERT INTO patch_journal (patch_id, call_id, session_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
  const insertFile = db.prepare(
    'INSERT INTO patch_files (patch_id, file_path, op, pre_exists, pre_version, pre_content, post_version, post_exists) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const updateJournal = db.prepare(
    'UPDATE patch_journal SET status = ?, updated_at = ? WHERE patch_id = ?',
  )
  const clearCommittedPreContent = db.prepare(
    'UPDATE patch_files SET pre_content = NULL WHERE patch_id = ?',
  )
  const updateConflict = db.prepare('UPDATE patch_files SET conflict_reason = ? WHERE patch_id = ?')

  return {
    begin: (record): void => {
      const now = Date.now()
      db.tx(() => {
        insertJournal.run(record.patchId, record.callId, record.sessionId, record.status, now, now)
        for (const entry of record.entries) {
          const op = entry.kind === 'add' ? 'create' : entry.kind === 'delete' ? 'delete' : 'modify'
          insertFile.run(
            record.patchId,
            entry.path,
            op,
            entry.existedBefore ? 1 : 0,
            entry.preVersion ?? null,
            entry.preImageBuffer ?? null,
            entry.postVersion ?? null,
            entry.postExists ? 1 : 0,
          )
        }
      }, 'FULL')
    },
    markCommitted: (patchId: string): void => {
      db.tx(() => {
        updateJournal.run('committed', Date.now(), patchId)
        clearCommittedPreContent.run(patchId)
      }, 'FULL')
    },
    markRolledBack: (patchId: string, errorMessage: string): void => {
      db.tx(() => {
        updateJournal.run('rolled_back', Date.now(), patchId)
        updateConflict.run(errorMessage, patchId)
      }, 'FULL')
    },
    markInterrupted: (patchId: string, errorMessage: string): void => {
      db.tx(() => {
        updateJournal.run('interrupted', Date.now(), patchId)
        updateConflict.run(errorMessage, patchId)
      }, 'FULL')
    },
  }
}

function createInMemoryJournalStore(): PatchJournalStore {
  return {
    begin: () => {},
    markCommitted: () => {},
    markRolledBack: () => {},
  }
}

async function runJobwrapVerifyHandle(
  jobwrapExe: string,
  rootPath: string,
  targetPath: string,
): Promise<void> {
  let current = targetPath
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  try {
    await execFileAsync(jobwrapExe, ['--verify-handle', rootPath, current], {
      windowsHide: true,
      timeout: 5000,
    })
  } catch (err) {
    throw new HarnessError(
      `jobwrap --verify-handle failed: ${err instanceof Error ? err.message : String(err)}`,
      'CONTAINMENT_FAILED',
      { cause: err },
    )
  }
}

interface DiffItem {
  readonly path: string
  readonly moveTo?: string
  readonly kind: 'add' | 'update' | 'delete'
  readonly beforeText: string
  readonly afterText: string
}

const DIFF_CONTEXT_LINES = 3
const DIFF_MIN_FILE_BYTES = 1536
const DIFF_NOTICE_RESERVE = 96
const DIFF_LCS_CELL_LIMIT = 1_000_000

type DiffTag = ' ' | '-' | '+'

interface DiffOp {
  readonly tag: DiffTag
  readonly line: string
}

function contentLines(text: string): string[] {
  if (text === '') return []
  const parts = text.split('\n')
  if (text.endsWith('\n')) parts.pop()
  return parts
}

/** Line diff: trims the common prefix/suffix, then runs an LCS over the changed middle. */
function diffLines(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] {
  let pre = 0
  while (pre < oldLines.length && pre < newLines.length && oldLines[pre] === newLines[pre]) {
    pre++
  }
  let suf = 0
  while (
    suf < oldLines.length - pre &&
    suf < newLines.length - pre &&
    oldLines[oldLines.length - 1 - suf] === newLines[newLines.length - 1 - suf]
  ) {
    suf++
  }
  const a = oldLines.slice(pre, oldLines.length - suf)
  const b = newLines.slice(pre, newLines.length - suf)
  const ops: DiffOp[] = []
  for (let i = 0; i < pre; i++) ops.push({ tag: ' ', line: oldLines[i] ?? '' })
  if (a.length * b.length > DIFF_LCS_CELL_LIMIT) {
    for (const line of a) ops.push({ tag: '-', line })
    for (const line of b) ops.push({ tag: '+', line })
  } else {
    const w = b.length + 1
    const lcs = new Uint32Array((a.length + 1) * w)
    for (let i = a.length - 1; i >= 0; i--) {
      for (let j = b.length - 1; j >= 0; j--) {
        lcs[i * w + j] =
          a[i] === b[j]
            ? (lcs[(i + 1) * w + j + 1] ?? 0) + 1
            : Math.max(lcs[(i + 1) * w + j] ?? 0, lcs[i * w + j + 1] ?? 0)
      }
    }
    let i = 0
    let j = 0
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) {
        ops.push({ tag: ' ', line: a[i] ?? '' })
        i++
        j++
      } else if ((lcs[(i + 1) * w + j] ?? 0) >= (lcs[i * w + j + 1] ?? 0)) {
        ops.push({ tag: '-', line: a[i] ?? '' })
        i++
      } else {
        ops.push({ tag: '+', line: b[j] ?? '' })
        j++
      }
    }
    for (; i < a.length; i++) ops.push({ tag: '-', line: a[i] ?? '' })
    for (; j < b.length; j++) ops.push({ tag: '+', line: b[j] ?? '' })
  }
  for (let k = oldLines.length - suf; k < oldLines.length; k++) {
    ops.push({ tag: ' ', line: oldLines[k] ?? '' })
  }
  return ops
}

/**
 * Unified-style body: each change keeps at most DIFF_CONTEXT_LINES of context on either side;
 * longer unchanged runs collapse into a `@@ … N unchanged lines … @@` marker.
 */
function renderDiffBody(ops: readonly DiffOp[]): string[] {
  const segments: Array<{ kind: 'eq' | 'chg'; ops: DiffOp[] }> = []
  for (const op of ops) {
    const kind = op.tag === ' ' ? 'eq' : 'chg'
    const last = segments[segments.length - 1]
    if (last && last.kind === kind) last.ops.push(op)
    else segments.push({ kind, ops: [op] })
  }
  const out: string[] = []
  segments.forEach((seg, s) => {
    if (seg.kind === 'chg') {
      for (const op of seg.ops) out.push(`${op.tag}${op.line}`)
      return
    }
    const head = s === 0 ? 0 : DIFF_CONTEXT_LINES
    const tail = s === segments.length - 1 ? 0 : DIFF_CONTEXT_LINES
    const len = seg.ops.length
    if (head + tail >= len) {
      for (const op of seg.ops) out.push(` ${op.line}`)
      return
    }
    for (const op of seg.ops.slice(0, head)) out.push(` ${op.line}`)
    out.push(`@@ … ${len - head - tail} unchanged lines … @@`)
    for (const op of seg.ops.slice(len - tail)) out.push(` ${op.line}`)
  })
  return out
}

/** Keeps as many whole entries as the byte budget allows; reports the hidden change count. */
function fitDiffEntries(entries: readonly string[], budget: number, path: string): string[] {
  const total = entries.reduce((n, e) => n + Buffer.byteLength(e, 'utf8') + 1, 0)
  if (total <= budget) return [...entries]
  const limit = budget - DIFF_NOTICE_RESERVE
  const out: string[] = []
  let used = 0
  let k = 0
  for (; k < entries.length; k++) {
    const entry = entries[k] ?? ''
    const size = Buffer.byteLength(entry, 'utf8') + 1
    if (used + size > limit) break
    out.push(entry)
    used += size
  }
  const hidden = entries.slice(k).filter((e) => e.startsWith('+') || e.startsWith('-')).length
  if (hidden > 0) {
    out.push(`(+${hidden} more changed lines in ${path}; code_query read to inspect)`)
  }
  return out
}

/**
 * Result text for an applied or dry-run patch: one summary line per file (M/A/D with counts and
 * the new ver= token), then per-file hunk bodies that share the byte cap fairly.
 */
function buildCompactDiff(
  applied: readonly DiffItem[],
  receipts?: Readonly<Record<string, string>>,
): string {
  const summaries: string[] = []
  const bodies: Array<{ label: string; entries: string[] }> = []
  for (const item of applied) {
    if (item.kind === 'add') {
      const lines = contentLines(item.afterText).length
      const bytes = Buffer.byteLength(item.afterText, 'utf8')
      const receipt = receipts?.[item.path]
      if (receipt !== undefined) {
        summaries.push(`A ${item.path} (new file: ${lines} lines, ${bytes} bytes, ${receipt})`)
      } else {
        summaries.push(`A ${item.path} (new file: ${lines} lines, ${bytes} bytes)`)
        bodies.push({
          label: item.path,
          entries: contentLines(item.afterText).map((l) => `+${l}`),
        })
      }
      continue
    }
    if (item.kind === 'delete') {
      summaries.push(`D ${item.path} (-${contentLines(item.beforeText).length} lines)`)
      continue
    }
    const label = item.moveTo ? `${item.path} -> ${item.moveTo}` : item.path
    const ops = diffLines(item.beforeText.split('\n'), item.afterText.split('\n'))
    const added = ops.filter((o) => o.tag === '+').length
    const removed = ops.filter((o) => o.tag === '-').length
    const receipt = receipts?.[item.moveTo ?? item.path]
    const suffix = receipt !== undefined ? `, ${receipt}` : ''
    summaries.push(`M ${label} (+${added} -${removed}${suffix})`)
    if (added + removed > 0) bodies.push({ label, entries: renderDiffBody(ops) })
  }

  const header = summaries.join('\n')
  let remaining = MAX_DIFF_BYTES - Buffer.byteLength(header, 'utf8') - 1
  const blocks: string[] = []
  let pending = bodies.length
  for (const body of bodies) {
    pending--
    const headerLine = `*** ${body.label}`
    const share = Math.min(
      Math.max(remaining, 0),
      Math.max(DIFF_MIN_FILE_BYTES, Math.floor(remaining / (pending + 1))),
    )
    const budget = share - Buffer.byteLength(headerLine, 'utf8') - 1
    const block = [headerLine, ...fitDiffEntries(body.entries, budget, body.label)].join('\n')
    blocks.push(block)
    remaining -= Buffer.byteLength(block, 'utf8') + 1
  }

  const full = [header, ...blocks].join('\n')
  if (Buffer.byteLength(full, 'utf8') <= MAX_DIFF_BYTES) {
    return full
  }
  const retainer = new TextRetainer({ kind: 'head', maxBytes: MAX_DIFF_BYTES - 48 })
  retainer.push(full)
  return `${retainer.finish().text}\n...[diff truncated at 8KB]`
}

interface PreparedMutation {
  readonly op: PatchOperation
  readonly resolvedPath: string
  readonly tKey: string
  readonly resolvedMoveTo?: string
  readonly moveToKey?: string
}

interface PlannedMutation {
  readonly op: PatchOperation
  readonly path: string
  readonly resolvedPath: string
  readonly tKey: string
  readonly resolvedMoveTo?: string
  readonly moveToKey?: string
  readonly kind: 'add' | 'update' | 'delete'
  readonly existedBefore: boolean
  readonly beforeText: string
  readonly afterText: string
  readonly encoding: TextEncodingKind
  readonly lineEnding: LineEndingKind
  readonly preImageBuffer?: Buffer
  readonly afterBytes?: Buffer
  readonly matchedPasses?: readonly AppliedHunkInfo[]
}

/** Validates the optional `files` argument; each entry is a whole-file write. */
function parseFileEntries(raw: unknown): Array<{ path: string; content: string }> {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    throw new HarnessError('files must be an array of {path, content}', 'INVALID_ARGS')
  }
  return raw.map((entry) => {
    const rec = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<
      string,
      unknown
    >
    if (typeof rec.path !== 'string' || rec.path === '' || typeof rec.content !== 'string') {
      throw new HarnessError('each files entry needs string path and content', 'INVALID_ARGS')
    }
    assertSafePathLexical(rec.path)
    return { path: rec.path, content: rec.content }
  })
}

/**
 * Create the `code_patch` MCP tool definition.
 */
export function createCodePatchTool(deps: CodePatchDeps): ToolDefinition {
  const observations =
    deps.observations ??
    (deps.db ? createSqliteObservationStore(deps.db) : createNoopObservationStore())
  const journal =
    deps.journal ??
    (deps.db ? createSqlitePatchJournalStore(deps.db) : createInMemoryJournalStore())

  return {
    name: 'code_patch',
    title: 'Code Patch',
    description:
      'Apply Codex-format multi-file patches atomically with CAS version checks, encoding preservation, and rollback journaling. To rewrite a whole file, read it, then use *** Add File with the full new content. Prefer many small focused files over one giant file. `files:[{path,content}]` writes whole files without patch syntax (preferred for new files).',
    inputSchema: {
      type: 'object',
      properties: {
        patch: {
          type: 'string',
          description:
            'Codex patch text starting with *** Begin Patch and ending with *** End Patch.',
        },
        files: {
          type: 'array',
          description:
            'Whole-file writes applied in the same atomic batch as patch: create new files, or overwrite observed or version-pinned files.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              content: { type: 'string' },
            },
            required: ['path', 'content'],
            additionalProperties: false,
          },
        },
        versions: {
          type: 'array',
          description:
            'Optional explicit CAS ver= tokens for files modified or deleted by the patch.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              version: { type: 'string' },
            },
            required: ['path', 'version'],
            additionalProperties: false,
          },
        },
        dry_run: {
          type: 'boolean',
          description: 'Validate and preview patch diff without modifying files on disk.',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'Code Patch',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
      if (ctx.signal.aborted) {
        throw new HarnessError('Operation cancelled', 'CALL_CANCELLED')
      }
      const patchStr = typeof args.patch === 'string' ? args.patch : ''
      const fileEntries = parseFileEntries(args.files)
      if (!patchStr && fileEntries.length === 0) {
        throw new HarnessError('patch or files argument is required', 'INVALID_ARGS')
      }
      if (patchStr.includes(MASK_TAG) || fileEntries.some((f) => f.content.includes(MASK_TAG))) {
        throw new HarnessError(
          `Content contains a masked secret placeholder ("${MASK_TAG}"); writing it would destroy the real value`,
          'INVALID_ARGS',
          {
            hint: 'Edit around the secret: patch only the lines you need, leaving secret lines out of context, or ask the owner to set the value.',
          },
        )
      }
      const dryRun = args.dry_run === true

      let resolvedJobwrapPath = deps.jobwrapPath
      if (!resolvedJobwrapPath && deps.dataDir && !deps.verifyMutatingProcess && !dryRun) {
        const legacyPath = IS_WIN ? join(deps.dataDir, 'bin', 'jobwrap.exe') : ''
        if (legacyPath && existsSync(legacyPath)) {
          resolvedJobwrapPath = legacyPath
        } else {
          const csPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../native/jobwrap.cs')
          if (!IS_WIN || existsSync(csPath)) {
            resolvedJobwrapPath = ensureNativeBinary('jobwrap', [csPath], { dataDir: deps.dataDir })
          }
        }
      }

      if (
        !dryRun &&
        !deps.verifyMutatingProcess &&
        (!resolvedJobwrapPath || !existsSync(resolvedJobwrapPath))
      ) {
        throw new HarnessError(
          'Native handle verifier (jobwrap.exe) is required for code_patch mutations',
          'CONTAINMENT_FAILED',
        )
      }

      if (ctx.signal.aborted) {
        throw new HarnessError('Operation cancelled', 'CALL_CANCELLED')
      }

      const safeCwd = resolveInRoots(ctx.cwd, ctx.cwd, deps.roots, true)

      const casMap = new Map<string, string>()
      if (Array.isArray(args.versions)) {
        for (const item of args.versions) {
          if (typeof item === 'object' && item !== null) {
            const rec = item as Record<string, unknown>
            if (typeof rec.path === 'string' && typeof rec.version === 'string') {
              const resolved = resolveInRoots(rec.path, safeCwd, deps.roots, false)
              const token = rec.version.trim()
              casMap.set(targetKey(resolved), token.startsWith('ver=') ? token : `ver=${token}`)
            }
          }
        }
      }

      let ops: readonly PatchOperation[]
      try {
        const fromPatch = patchStr ? parsePatchCached(patchStr) : []
        ops = [
          ...fromPatch,
          ...fileEntries.map(
            (f): PatchOperation => ({
              kind: 'add',
              path: f.path,
              lineNumber: 0,
              content: f.content,
            }),
          ),
        ]
      } catch (err) {
        if (err instanceof PatchParseError || err instanceof HarnessError) {
          throw err
        }
        throw new HarnessError(
          `Failed to parse patch: ${err instanceof Error ? err.message : String(err)}`,
          'PATCH_PARSE',
          { cause: err },
        )
      }

      if (ops.length === 0) {
        throw new HarnessError('Patch contains no file operations', 'PATCH_PARSE')
      }

      const seenKeys = new Set<string>()
      const prepared: PreparedMutation[] = []

      for (const op of ops) {
        const mustExist = op.kind !== 'add'
        const resolvedPath = resolveInRoots(op.path, safeCwd, deps.roots, mustExist)
        const tKey = targetKey(resolvedPath)

        if (seenKeys.has(tKey)) {
          throw new HarnessError(
            `Duplicate target path in patch: ${op.path}`,
            'PATCH_DUPLICATE_TARGET',
            { data: { path: op.path, targetKey: tKey } },
          )
        }
        seenKeys.add(tKey)

        let resolvedMoveTo: string | undefined
        let moveToKey: string | undefined
        if (op.kind === 'update' && op.moveTo !== undefined) {
          resolvedMoveTo = resolveInRoots(op.moveTo, safeCwd, deps.roots, false)
          moveToKey = targetKey(resolvedMoveTo)
          if (seenKeys.has(moveToKey)) {
            throw new HarnessError(
              `Duplicate move destination in patch: ${op.moveTo}`,
              'PATCH_DUPLICATE_TARGET',
              { data: { path: op.moveTo, targetKey: moveToKey } },
            )
          }
          seenKeys.add(moveToKey)
        }

        prepared.push({ op, resolvedPath, tKey, resolvedMoveTo, moveToKey })
      }

      const sortedTargetKeys = Array.from(seenKeys).sort()

      return await withTargetLocks(sortedTargetKeys, async () => {
        const planned: PlannedMutation[] = []

        for (const item of prepared) {
          const { op, tKey, moveToKey } = item
          const resolvedPath = resolveInRoots(op.path, safeCwd, deps.roots, op.kind !== 'add')
          if (targetKey(resolvedPath) !== tKey) {
            throw new HarnessError(
              `Target path changed while locked: ${op.path}`,
              'FS_STALE_VERSION',
              {
                data: { path: op.path, expectedKey: tKey },
              },
            )
          }
          const resolvedMoveTo =
            op.kind === 'update' && op.moveTo !== undefined
              ? resolveInRoots(op.moveTo, safeCwd, deps.roots, false)
              : undefined

          if (op.kind === 'add') {
            if (existsSync(resolvedPath)) {
              const pinned = casMap.get(tKey)
              const expected = pinned ?? observations.get(ctx.sessionId, tKey)
              if (!expected) {
                throw new HarnessError(`Target file already exists: ${op.path}`, 'FS_EXISTS', {
                  hint: 'Read it with code_query first, then *** Add File overwrites it (whole-file rewrite), or use *** Update File for small edits.',
                })
              }
              // Whole-file overwrite: while several chats appear active here, an observation from another
              // transport may belong to another chat. A single chat also spreads over pooled transports,
              // so only enforce this when the project looks shared.
              const seenOn = pinned ? undefined : observations.transportOf?.(ctx.sessionId, tKey)
              if (
                ctx.sharedWorkspace === true &&
                ctx.transportId !== undefined &&
                typeof seenOn === 'string' &&
                seenOn !== ctx.transportId
              ) {
                throw new HarnessError(
                  `Another chat may have changed this file since you read it; re-read it (code_query read) and pass versions:[{path,version}]: ${op.path}`,
                  'FS_STALE_VERSION',
                  { data: { path: op.path } },
                )
              }
              const st = statSync(resolvedPath, { bigint: true })
              if (!st.isFile()) {
                throw new HarnessError(`Target is not a file: ${op.path}`, 'FS_BAD_PATH')
              }
              const preImageBuffer = readFileSync(resolvedPath)
              const currentVer = computeFileVersionFromBytes(preImageBuffer, st)
              if (currentVer.version !== expected) {
                throw new HarnessError(`Stale file version for ${op.path}`, 'FS_STALE_VERSION', {
                  hint: 'Re-read the file with code_query to obtain the latest ver= token',
                  data: { path: op.path, expected, actual: currentVer.version },
                })
              }
              const decoded = detectAndDecodeText(preImageBuffer, resolvedPath)
              planned.push({
                op,
                path: op.path,
                resolvedPath,
                tKey,
                kind: 'update',
                existedBefore: true,
                beforeText: decoded.text,
                afterText: op.content,
                encoding: decoded.encoding,
                lineEnding: decoded.lineEnding,
                preImageBuffer,
                afterBytes: encodeTextWithMeta(op.content, decoded.encoding, decoded.lineEnding),
              })
              continue
            }
            const afterBytes = Buffer.from(op.content, 'utf8')
            planned.push({
              op,
              path: op.path,
              resolvedPath,
              tKey,
              kind: 'add',
              existedBefore: false,
              beforeText: '',
              afterText: op.content,
              encoding: 'utf8',
              lineEnding: 'lf',
              afterBytes,
            })
            continue
          }

          if (!existsSync(resolvedPath)) {
            throw new HarnessError(`Target file not found: ${op.path}`, 'FS_NOT_FOUND')
          }

          if (resolvedMoveTo !== undefined && existsSync(resolvedMoveTo)) {
            throw new HarnessError(
              `Move destination already exists: ${op.kind === 'update' ? op.moveTo : ''}`,
              'FS_EXISTS',
            )
          }

          const expectedVersion = casMap.get(tKey) ?? observations.get(ctx.sessionId, tKey)
          if (!expectedVersion) {
            throw new HarnessError(
              `File must be read or version-pinned before patching: ${op.path}`,
              'FS_NOT_OBSERVED',
              { hint: 'Call code_query read/outline first or pass versions[]' },
            )
          }
          const st = statSync(resolvedPath, { bigint: true })
          if (!st.isFile()) {
            throw new HarnessError(`Target is not a file: ${op.path}`, 'FS_BAD_PATH')
          }
          const preImageBuffer = readFileSync(resolvedPath)
          const currentVer = computeFileVersionFromBytes(preImageBuffer, st)
          if (currentVer.version !== expectedVersion) {
            throw new HarnessError(`Stale file version for ${op.path}`, 'FS_STALE_VERSION', {
              hint: 'Re-read the file with code_query to obtain the latest ver= token',
              data: {
                path: op.path,
                expected: expectedVersion,
                actual: currentVer.version,
              },
            })
          }

          const decoded = detectAndDecodeText(preImageBuffer, resolvedPath)
          if (op.kind === 'delete') {
            planned.push({
              op,
              path: op.path,
              resolvedPath,
              tKey,
              kind: 'delete',
              existedBefore: true,
              beforeText: decoded.text,
              afterText: '',
              encoding: decoded.encoding,
              lineEnding: decoded.lineEnding,
              preImageBuffer,
            })
            continue
          }

          const applied = applyHunks(decoded.text, op.hunks)
          if (!applied.ok) {
            const msg = formatNoMatchFailure(op.path, applied.failure)
            throw new HarnessError(msg, 'PATCH_NO_MATCH', {
              hint: applied.failure.closestMatch?.snippet,
              data: { path: op.path, failure: applied.failure },
            })
          }
          const afterBytes = encodeTextWithMeta(applied.after, decoded.encoding, decoded.lineEnding)
          planned.push({
            op,
            path: op.path,
            resolvedPath,
            tKey,
            resolvedMoveTo,
            moveToKey,
            kind: 'update',
            existedBefore: true,
            beforeText: decoded.text,
            afterText: applied.after,
            encoding: decoded.encoding,
            lineEnding: decoded.lineEnding,
            preImageBuffer,
            afterBytes,
            matchedPasses: applied.matchedPasses,
          })
        }

        const diffItems: DiffItem[] = planned.map((p) => ({
          path: p.path,
          moveTo: p.op.kind === 'update' ? p.op.moveTo : undefined,
          kind: p.kind,
          beforeText: p.beforeText,
          afterText: p.afterText,
        }))
        const diffText = buildCompactDiff(diffItems)

        if (dryRun) {
          return {
            content: [
              {
                type: 'text',
                text: `Dry run succeeded for ${planned.length} file(s):\n${diffText}`,
              },
            ],
            structuredContent: {
              success: true,
              dry_run: true,
              files: planned.map((p) => p.path),
              diff: diffText,
            },
          }
        }

        if (ctx.signal.aborted) {
          throw new HarnessError('Operation cancelled', 'CALL_CANCELLED')
        }

        const canonicalRoots = deps.roots.map((r) => resolveInRoots(r, ctx.cwd, deps.roots, true))
        const matchRoot = (absP: string): string => {
          let best: string | undefined
          for (const absR of canonicalRoots) {
            if (isPathInside(absP, absR) && (best === undefined || absR.length > best.length)) {
              best = absR
            }
          }
          return best ?? canonicalRoots[0] ?? ctx.cwd
        }
        const mutatedTargets = planned.flatMap((p) =>
          p.resolvedMoveTo
            ? [
                matchRoot(p.resolvedPath),
                p.resolvedPath,
                matchRoot(p.resolvedMoveTo),
                p.resolvedMoveTo,
              ]
            : [matchRoot(p.resolvedPath), p.resolvedPath],
        )

        if (deps.verifyMutatingProcess) {
          await deps.verifyMutatingProcess(mutatedTargets)
        } else if (resolvedJobwrapPath && existsSync(resolvedJobwrapPath)) {
          for (let i = 0; i < mutatedTargets.length; i += 2) {
            const root = mutatedTargets[i] as string
            const target = mutatedTargets[i + 1] as string
            await runJobwrapVerifyHandle(resolvedJobwrapPath, root, target)
          }
        }

        const patchId = `patch_${randomUUID()}`
        const journalEntries: PatchJournalEntry[] = []
        for (const p of planned) {
          if (p.resolvedMoveTo && p.moveToKey) {
            journalEntries.push({
              path: p.resolvedPath,
              targetKey: p.tKey,
              kind: 'delete',
              existedBefore: true,
              preVersion: p.preImageBuffer ? sha256Hex(p.preImageBuffer) : undefined,
              preImageBuffer: p.preImageBuffer,
              postExists: false,
            })
            journalEntries.push({
              path: p.resolvedMoveTo,
              targetKey: p.moveToKey,
              kind: 'add',
              existedBefore: false,
              postExists: true,
              postVersion: p.afterBytes ? sha256Hex(p.afterBytes) : undefined,
            })
          } else {
            journalEntries.push({
              path: p.resolvedPath,
              targetKey: p.tKey,
              kind: p.kind,
              existedBefore: p.existedBefore,
              preVersion: p.preImageBuffer ? sha256Hex(p.preImageBuffer) : undefined,
              preImageBuffer: p.preImageBuffer,
              postExists: p.kind !== 'delete',
              postVersion:
                p.kind !== 'delete' && p.afterBytes ? sha256Hex(p.afterBytes) : undefined,
            })
          }
        }

        journal.begin({
          patchId,
          callId: ctx.callId,
          sessionId: ctx.sessionId,
          status: 'committing',
          entries: journalEntries,
        })

        const rollbackActions: Array<() => Promise<void>> = []
        try {
          for (const p of planned) {
            if (p.kind === 'add') {
              mkdirSync(dirname(p.resolvedPath), { recursive: true })
              await atomicWriteFile(p.resolvedPath, p.afterBytes as Buffer)
              rollbackActions.push(async () => {
                if (existsSync(p.resolvedPath)) unlinkSync(p.resolvedPath)
              })
            } else if (p.kind === 'delete') {
              unlinkSync(p.resolvedPath)
              rollbackActions.push(async () => {
                if (p.preImageBuffer) {
                  await atomicWriteFile(p.resolvedPath, p.preImageBuffer)
                }
              })
            } else if (p.resolvedMoveTo) {
              mkdirSync(dirname(p.resolvedMoveTo), { recursive: true })
              await atomicWriteFile(p.resolvedMoveTo, p.afterBytes as Buffer)
              rollbackActions.push(async () => {
                if (existsSync(p.resolvedMoveTo as string)) unlinkSync(p.resolvedMoveTo as string)
              })
              unlinkSync(p.resolvedPath)
              rollbackActions.push(async () => {
                if (p.preImageBuffer) {
                  await atomicWriteFile(p.resolvedPath, p.preImageBuffer)
                }
              })
            } else {
              await atomicWriteFile(p.resolvedPath, p.afterBytes as Buffer)
              rollbackActions.push(async () => {
                if (p.preImageBuffer) {
                  await atomicWriteFile(p.resolvedPath, p.preImageBuffer)
                }
              })
            }
          }

          journal.markCommitted(patchId)
        } catch (err) {
          let rollbackFailed = false
          const rollbackErrors: string[] = []
          for (const undo of rollbackActions.reverse()) {
            try {
              await undo()
            } catch (undoErr) {
              rollbackFailed = true
              rollbackErrors.push(undoErr instanceof Error ? undoErr.message : String(undoErr))
            }
          }
          const msg = err instanceof Error ? err.message : String(err)
          if (rollbackFailed) {
            const interruptMsg = `Patch commit failed (${msg}) and rollback failed: ${rollbackErrors.join('; ')}`
            if (journal.markInterrupted) journal.markInterrupted(patchId, interruptMsg)
            else journal.markRolledBack(patchId, interruptMsg)
            throw new HarnessError(interruptMsg, 'INTERNAL', { cause: err })
          } else {
            journal.markRolledBack(patchId, msg)
            if (err instanceof HarnessError) throw err
            throw new HarnessError(`Patch failed and rolled back: ${msg}`, 'INTERNAL', {
              cause: err,
            })
          }
        }

        const updatedVersions: Record<string, string> = {}
        for (const p of planned) {
          if (p.kind === 'delete') {
            observations.remove?.(ctx.sessionId, p.tKey)
          } else if (p.resolvedMoveTo && p.moveToKey) {
            observations.remove?.(ctx.sessionId, p.tKey)
            const verInfo = computeFileVersion(p.resolvedMoveTo)
            observations.record(ctx.sessionId, p.moveToKey, verInfo.version, {
              size: verInfo.size,
              mtimeMs: verInfo.mtimeMs,
              transportId: ctx.transportId,
            })
            updatedVersions[p.op.kind === 'update' ? (p.op.moveTo ?? p.path) : p.path] =
              verInfo.version
          } else {
            const verInfo = computeFileVersion(p.resolvedPath)
            observations.record(ctx.sessionId, p.tKey, verInfo.version, {
              size: verInfo.size,
              mtimeMs: verInfo.mtimeMs,
              transportId: ctx.transportId,
            })
            updatedVersions[p.path] = verInfo.version
          }
        }

        const appliedDiff = buildCompactDiff(diffItems, updatedVersions)

        return {
          content: [
            {
              type: 'text',
              text: `Applied patch (${patchId}) to ${planned.length} file(s):\n${appliedDiff}`,
            },
          ],
          structuredContent: {
            success: true,
            patchId,
            files: planned.map((p) => p.path),
            versions: updatedVersions,
            diff: appliedDiff,
          },
        }
      })
    },
  }
}
