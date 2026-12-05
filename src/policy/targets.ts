/**
 * Shared tool target extraction and bounded patch-parse cache so workspace routing,
 * PolicyGate, and code_patch never parse the same patch three times or drift on target paths.
 */

import { parsePatch } from '../fs/patch-parse.ts'
import type { PatchOperation } from '../fs/patch-types.ts'

const PATCH_CACHE_LIMIT = 32
const patchCache = new Map<string, readonly PatchOperation[]>()

/** Parses `patchText` once per unique string (bounded LRU-by-insertion cache of 32 entries). */
export function parsePatchCached(patchText: string): readonly PatchOperation[] {
  const hit = patchCache.get(patchText)
  if (hit) return hit
  const parsed = parsePatch(patchText)
  if (patchCache.size >= PATCH_CACHE_LIMIT) {
    const oldest = patchCache.keys().next().value
    if (oldest !== undefined) patchCache.delete(oldest)
  }
  patchCache.set(patchText, parsed)
  return parsed
}

const TARGET_PATH_KEYS = ['path', 'file', 'files', 'versions', 'ops', 'writes', 'cwd'] as const

/** Extracts all raw filesystem target paths named in a tool's arguments (including patch hunks). */
export function extractToolTargetPaths(
  toolName: string,
  rawArgs: Record<string, unknown>,
): string[] {
  const targetPathsSet = new Set<string>()
  for (const key of TARGET_PATH_KEYS) {
    const val = rawArgs[key]
    if (typeof val === 'string') {
      targetPathsSet.add(val)
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string') {
          targetPathsSet.add(item)
        } else if (
          item &&
          typeof item === 'object' &&
          'path' in item &&
          typeof (item as { path?: unknown }).path === 'string'
        ) {
          targetPathsSet.add((item as { path: string }).path)
        }
      }
    }
  }
  if (typeof rawArgs.target === 'string' && !/^https?:\/\//i.test(rawArgs.target.trim())) {
    targetPathsSet.add(rawArgs.target)
  }
  if (toolName === 'code_patch' && typeof rawArgs.patch === 'string') {
    try {
      for (const hunk of parsePatchCached(rawArgs.patch)) {
        if (hunk.path) targetPathsSet.add(hunk.path)
        if (hunk.kind === 'update' && hunk.moveTo) targetPathsSet.add(hunk.moveTo)
      }
    } catch {}
  }
  return [...targetPathsSet]
}
