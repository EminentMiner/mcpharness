/**
 * Verified Turbo Level 3 Transactional Staging module.
 */

import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { HarnessError } from '../errors.ts'
import { targetKey } from '../fs/paths.ts'
import { atomicWriteFile, withTargetLocks } from '../fs/textio.ts'
import { computeFileVersion, type FileVersionInfo } from '../fs/version.ts'

export interface StageDiff {
  readonly created: readonly string[]
  readonly modified: readonly string[]
  readonly deleted: readonly string[]
}

export interface StageHandle {
  readonly stageId: string
  readonly sessionId: string
  readonly originalCwd: string
  readonly stagePath: string
  readonly mode: 'git-worktree' | 'copy'
}

interface PreStageSnapshot {
  readonly versionInfo: FileVersionInfo
  readonly contentHash: string
}

interface StageRecord {
  readonly handle: StageHandle
  readonly preSnapshots: Map<string, PreStageSnapshot>
  /** Directory inside the workspace that holds mcph's own data; never copied or diffed. */
  readonly skipDir?: string
}

const activeStages = new Map<string, StageRecord>()

/** Absolute git.exe only, so a PATH-shadowed binary never runs. Undefined forces copy mode. */
function getTrustedGitPath(): string | undefined {
  const envPath = process.env.MCPH_GIT_PATH
  if (envPath && existsSync(envPath)) {
    return envPath
  }
  for (const candidate of [
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files\\Git\\bin\\git.exe',
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

const CLEAN_GIT_ENV = {
  PATH: 'C:\\Program Files\\Git\\cmd;C:\\Program Files\\Git\\bin;C:\\Windows\\System32',
  SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
  ComSpec: process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe',
  WINDIR: process.env.WINDIR ?? 'C:\\Windows',
  TEMP: process.env.TEMP ?? 'C:\\Windows\\Temp',
  TMP: process.env.TMP ?? 'C:\\Windows\\Temp',
  PATHEXT: process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '',
  GIT_CONFIG_SYSTEM: '',
}

/**
 * Same hardening as runGit in src/fs/git.ts: repo-controlled config (fsmonitor,
 * hooks, external diff, pager) is overridden and the child gets a clean env.
 */
const HARDENED_GIT_ARGS = [
  '--no-pager',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=NUL',
  '-c',
  'diff.external=',
  '-c',
  'core.pager=cat',
] as const

function runStagingGit(gitExe: string, cwd: string, args: readonly string[]) {
  return spawnSync(gitExe, [...HARDENED_GIT_ARGS, ...args], {
    cwd,
    env: CLEAN_GIT_ENV,
    shell: false,
    windowsHide: true,
    encoding: 'utf-8',
  })
}

/** True when `p` is exactly the excluded directory (case-insensitive on Windows). */
function isSkipped(p: string, skipDir: string | undefined): boolean {
  return skipDir !== undefined && resolve(p).toLowerCase() === skipDir.toLowerCase()
}

/** git prints forward-slash paths on Windows, so compare both sides in one normal form. */
function sameDirectory(a: string, b: string): boolean {
  const norm = (p: string): string =>
    resolve(p).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

/** The data dir when it lives inside the workspace, so copies never descend into it. */
function innerSkipDir(cwd: string, dataDir: string): string | undefined {
  const rel = relative(resolve(cwd), resolve(dataDir))
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? resolve(dataDir) : undefined
}

function computeFileContentHash(filePath: string): string {
  const buf = readFileSync(filePath)
  return createHash('sha256').update(buf).digest('hex')
}

function collectFiles(
  dir: string,
  baseDir: string = dir,
  out: string[] = [],
  skipDir?: string,
): string[] {
  if (!existsSync(dir)) return out
  const entries = readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue
    const fullPath = join(dir, entry.name)
    if (isSkipped(fullPath, skipDir)) continue
    if (
      entry.isSymbolicLink() ||
      entry.isBlockDevice() ||
      entry.isCharacterDevice() ||
      entry.isFIFO() ||
      entry.isSocket()
    ) {
      continue
    }
    if (entry.isDirectory()) {
      collectFiles(fullPath, baseDir, out, skipDir)
    } else if (entry.isFile()) {
      const rel = relative(baseDir, fullPath).split('\\').join('/')
      out.push(rel)
    }
  }
  return out
}

function copyDirectoryRecursive(src: string, dest: string, skipDir?: string): void {
  mkdirSync(dest, { recursive: true })
  const entries = readdirSync(src, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue
    const srcPath = join(src, entry.name)
    if (isSkipped(srcPath, skipDir)) continue
    const destPath = join(dest, entry.name)
    if (
      entry.isSymbolicLink() ||
      entry.isBlockDevice() ||
      entry.isCharacterDevice() ||
      entry.isFIFO() ||
      entry.isSocket()
    ) {
      continue
    }
    if (entry.isDirectory()) {
      copyDirectoryRecursive(srcPath, destPath, skipDir)
    } else if (entry.isFile()) {
      mkdirSync(dirname(destPath), { recursive: true })
      const buf = readFileSync(srcPath)
      try {
        writeFileSync(destPath, buf)
      } catch {}
    }
  }
}

export function createStage(cwd: string, dataDir: string, sessionId: string): StageHandle {
  const stageId = `stage_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const stagingRoot = join(dataDir, 'staging')
  mkdirSync(stagingRoot, { recursive: true })
  const stagePath = join(stagingRoot, stageId)
  const skipDir = innerSkipDir(cwd, dataDir)

  const gitExe = getTrustedGitPath()
  let mode: 'git-worktree' | 'copy' = 'copy'

  let isGitRepo = false
  if (gitExe) {
    try {
      const topRes = runStagingGit(gitExe, cwd, ['rev-parse', '--show-toplevel'])
      if (topRes.status === 0 && sameDirectory(topRes.stdout.trim(), cwd)) {
        const headRes = runStagingGit(gitExe, cwd, ['rev-parse', '--verify', 'HEAD'])
        if (headRes.status === 0) {
          const statRes = runStagingGit(gitExe, cwd, ['status', '--porcelain', '--ignored'])
          if (statRes.status === 0 && statRes.stdout.trim() === '') {
            isGitRepo = true
          }
        }
      }
    } catch {}
  }

  if (isGitRepo && gitExe) {
    const addRes = runStagingGit(gitExe, cwd, ['worktree', 'add', '--detach', stagePath, 'HEAD'])
    if (addRes.status === 0) {
      mode = 'git-worktree'
    } else {
      mode = 'copy'
      copyDirectoryRecursive(cwd, stagePath, skipDir)
    }
  } else {
    mode = 'copy'
    copyDirectoryRecursive(cwd, stagePath, skipDir)
  }

  const handle: StageHandle = {
    stageId,
    sessionId,
    originalCwd: cwd,
    stagePath,
    mode,
  }

  const preSnapshots = new Map<string, PreStageSnapshot>()
  const relFiles = collectFiles(cwd, cwd, [], skipDir)
  for (const rel of relFiles) {
    const absPath = join(cwd, rel)
    try {
      const versionInfo = computeFileVersion(absPath)
      const contentHash = computeFileContentHash(absPath)
      preSnapshots.set(rel, { versionInfo, contentHash })
    } catch {}
  }

  activeStages.set(stageId, { handle, preSnapshots, skipDir })
  return handle
}

export function diffStage(stage: StageHandle): StageDiff {
  const record = activeStages.get(stage.stageId)
  if (!record || record.handle.sessionId !== stage.sessionId) {
    throw new HarnessError(`Stage not found: ${stage.stageId}`, 'JOB_NOT_FOUND')
  }

  const originalFiles = collectFiles(stage.originalCwd, stage.originalCwd, [], record.skipDir)
  const stagedFiles = collectFiles(stage.stagePath)

  const originalSet = new Set(originalFiles)
  const stagedSet = new Set(stagedFiles)

  const created: string[] = []
  const modified: string[] = []
  const deleted: string[] = []

  for (const rel of stagedSet) {
    const stageAbs = join(stage.stagePath, rel)
    const stageHash = computeFileContentHash(stageAbs)
    const pre = record.preSnapshots.get(rel)

    if (!originalSet.has(rel)) {
      created.push(rel)
    } else if (!pre || pre.contentHash !== stageHash) {
      modified.push(rel)
    }
  }

  for (const rel of originalSet) {
    if (!stagedSet.has(rel)) {
      deleted.push(rel)
    }
  }

  created.sort()
  modified.sort()
  deleted.sort()

  return { created, modified, deleted }
}

export function getStageDiff(stageId: string, sessionId: string): StageDiff {
  const record = activeStages.get(stageId)
  if (!record || record.handle.sessionId !== sessionId) {
    throw new HarnessError(`Stage not found: ${stageId}`, 'JOB_NOT_FOUND')
  }
  return diffStage(record.handle)
}

export async function commitStage(
  stageId: string,
  sessionId: string,
): Promise<{ readonly stageId: string; readonly diff: StageDiff }> {
  const record = activeStages.get(stageId)
  if (!record || record.handle.sessionId !== sessionId) {
    throw new HarnessError(`Stage not found: ${stageId}`, 'JOB_NOT_FOUND')
  }

  const diff = diffStage(record.handle)
  const allAffectedRel = [...diff.created, ...diff.modified, ...diff.deleted]
  const allAffectedAbs = allAffectedRel.map((rel) => join(record.handle.originalCwd, rel))
  const sortedTargetKeys = allAffectedAbs.map((p) => targetKey(p)).sort()

  return await withTargetLocks(sortedTargetKeys, async () => {
    for (const rel of diff.modified) {
      const absTarget = join(record.handle.originalCwd, rel)
      const pre = record.preSnapshots.get(rel)
      if (!existsSync(absTarget) || !pre) {
        throw new HarnessError(`File stale or missing in original cwd: ${rel}`, 'FS_STALE_VERSION')
      }
      const currentVer = computeFileVersion(absTarget)
      const currentHash = computeFileContentHash(absTarget)
      if (currentVer.version !== pre.versionInfo.version || currentHash !== pre.contentHash) {
        throw new HarnessError(`File version stale in original cwd: ${rel}`, 'FS_STALE_VERSION')
      }
    }

    for (const rel of diff.deleted) {
      const absTarget = join(record.handle.originalCwd, rel)
      const pre = record.preSnapshots.get(rel)
      if (!existsSync(absTarget) || !pre) {
        throw new HarnessError(`File stale or missing in original cwd: ${rel}`, 'FS_STALE_VERSION')
      }
      const currentVer = computeFileVersion(absTarget)
      const currentHash = computeFileContentHash(absTarget)
      if (currentVer.version !== pre.versionInfo.version || currentHash !== pre.contentHash) {
        throw new HarnessError(`File version stale in original cwd: ${rel}`, 'FS_STALE_VERSION')
      }
    }

    for (const rel of diff.created) {
      const absTarget = join(record.handle.originalCwd, rel)
      if (existsSync(absTarget)) {
        throw new HarnessError(
          `Created file already exists in original cwd: ${rel}`,
          'FS_STALE_VERSION',
        )
      }
    }

    for (const rel of diff.created) {
      const stageAbs = join(record.handle.stagePath, rel)
      const targetAbs = join(record.handle.originalCwd, rel)
      const buf = readFileSync(stageAbs)
      await atomicWriteFile(targetAbs, buf)
    }

    for (const rel of diff.modified) {
      const stageAbs = join(record.handle.stagePath, rel)
      const targetAbs = join(record.handle.originalCwd, rel)
      const buf = readFileSync(stageAbs)
      await atomicWriteFile(targetAbs, buf)
    }

    for (const rel of diff.deleted) {
      const targetAbs = join(record.handle.originalCwd, rel)
      if (existsSync(targetAbs)) {
        unlinkSync(targetAbs)
      }
    }

    cleanupStageInternal(record)

    return { stageId, diff }
  })
}

export function discardStage(stageId: string, sessionId: string): void {
  const record = activeStages.get(stageId)
  if (!record || record.handle.sessionId !== sessionId) {
    throw new HarnessError(`Stage not found: ${stageId}`, 'JOB_NOT_FOUND')
  }
  cleanupStageInternal(record)
}

function cleanupStageInternal(record: StageRecord): void {
  const { handle } = record
  const gitExe = getTrustedGitPath()
  if (handle.mode === 'git-worktree' && gitExe) {
    try {
      runStagingGit(gitExe, handle.originalCwd, ['worktree', 'remove', '--force', handle.stagePath])
    } catch {}
  }
  try {
    if (existsSync(handle.stagePath)) {
      rmSync(handle.stagePath, { recursive: true, force: true })
    }
  } catch {}
  activeStages.delete(handle.stageId)
}
