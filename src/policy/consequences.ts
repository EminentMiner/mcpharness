/**
 * Fast bounded workspace snapshot and diff module for consequence tracking.
 */

import { type Dirent, readdirSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve, sep } from 'node:path'
import { foldPath } from '../platform.ts'

export interface WorkspaceFileEntry {
  readonly size: number
  readonly mtimeMs: number
}

export interface WorkspaceSnapshot {
  readonly files: ReadonlyMap<string, WorkspaceFileEntry>
  readonly scannedCount: number
  readonly truncated: boolean
  readonly elapsedMs: number
}

export interface SnapshotDiff {
  readonly created: readonly string[]
  readonly modified: readonly string[]
  readonly deleted: readonly string[]
  readonly truncated: boolean
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'dist'])

function normPath(p: string): string {
  const r = resolve(p)
  try {
    return foldPath(realpathSync.native(r))
  } catch {
    return foldPath(r)
  }
}

function isUnder(path: string, root: string): boolean {
  const p = normPath(path)
  const r = normPath(root)
  return p === r || p.startsWith(r.endsWith(sep) ? r : r + sep)
}

/**
 * Roots whose churn is shell/runtime noise, not a consequence: the OS temp dir, PowerShell's profile
 * cache and PSReadLine history, plus caller roots such as mcph's own dataDir (spill and log files).
 */
export function excludedRoots(extra: readonly string[] = []): string[] {
  const env = process.env
  const candidates = [
    tmpdir(),
    env.TEMP,
    env.TMP,
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Microsoft', 'Windows', 'PowerShell') : undefined,
    env.APPDATA ? join(env.APPDATA, 'Microsoft', 'Windows', 'PowerShell', 'PSReadLine') : undefined,
    ...extra,
  ]
  return candidates
    .filter((c): c is string => typeof c === 'string' && c.trim() !== '')
    .map(normPath)
}

/** True when an absolute path is under an excluded root or is a PowerShell policy-test scratch file. */
export function isExcludedPath(absPath: string, roots: readonly string[]): boolean {
  if (/^__PSScriptPolicyTest_/i.test(basename(absPath))) return true
  const p = normPath(absPath)
  return roots.some((r) => p === r || p.startsWith(r.endsWith(sep) ? r : r + sep))
}

/**
 * Captures a bounded snapshot of workspace files.
 */
export function captureWorkspaceSnapshot(
  cwd: string,
  options?: {
    readonly maxFiles?: number
    readonly maxMs?: number
    readonly excludeRoots?: readonly string[]
  },
): WorkspaceSnapshot {
  const maxFiles = options?.maxFiles ?? 5000
  const maxMs = options?.maxMs ?? 15
  const start = performance.now()
  const files = new Map<string, WorkspaceFileEntry>()
  let scannedCount = 0
  let truncated = false
  const roots = excludedRoots(options?.excludeRoots).filter((r) => !isUnder(cwd, r))

  const stack: string[] = [cwd]

  while (stack.length > 0) {
    if (scannedCount >= maxFiles || performance.now() - start >= maxMs) {
      truncated = true
      break
    }

    const currentDir = stack.pop()
    if (!currentDir) continue

    let entries: Dirent[]
    try {
      entries = readdirSync(currentDir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      if (scannedCount >= maxFiles || performance.now() - start >= maxMs) {
        truncated = true
        break
      }

      if (entry.name.startsWith('.') && SKIP_DIRS.has(entry.name)) {
        continue
      }
      if (SKIP_DIRS.has(entry.name)) {
        continue
      }

      const fullPath = join(currentDir, entry.name)
      if (isExcludedPath(fullPath, roots)) continue

      if (entry.isDirectory()) {
        stack.push(fullPath)
      } else if (entry.isFile()) {
        scannedCount++
        try {
          const stats = statSync(fullPath)
          if (stats.isFile()) {
            const relPath = relative(cwd, fullPath).split(sep).join('/')
            files.set(relPath, {
              size: stats.size,
              mtimeMs: stats.mtimeMs,
            })
          }
        } catch {}
      }
    }
  }

  const elapsedMs = performance.now() - start
  return {
    files,
    scannedCount,
    truncated,
    elapsedMs,
  }
}

/**
 * Computes the difference between two workspace snapshots.
 */
export function diffSnapshots(before: WorkspaceSnapshot, after: WorkspaceSnapshot): SnapshotDiff {
  const truncated = before.truncated || after.truncated
  const created: string[] = []
  const modified: string[] = []
  const deleted: string[] = []

  for (const [path, afterEntry] of after.files) {
    const beforeEntry = before.files.get(path)
    if (!beforeEntry) {
      if (!truncated) created.push(path)
    } else if (beforeEntry.size !== afterEntry.size || beforeEntry.mtimeMs !== afterEntry.mtimeMs) {
      modified.push(path)
    }
  }

  if (!truncated) {
    for (const path of before.files.keys()) {
      if (!after.files.has(path)) {
        deleted.push(path)
      }
    }
  }

  created.sort()
  modified.sort()
  deleted.sort()

  return {
    created,
    modified,
    deleted,
    truncated,
  }
}
