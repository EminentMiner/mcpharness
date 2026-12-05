/**
 * Startup recovery procedures for mcph database spine.
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { atomicWriteFile } from '../fs/textio.ts'
import type { HarnessDb } from './db.ts'

export interface RecoveryReport {
  readonly interruptedCalls: number
  readonly rolledBackPatches: readonly string[]
  readonly conflictPatches: readonly string[]
  readonly expiredApprovals: number
  readonly expiredAuthTx: number
}

function computeFileHash(filePath: string): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined
    const bytes = readFileSync(filePath)
    return createHash('sha256').update(bytes).digest('hex')
  } catch {
    return undefined
  }
}

interface PatchFileRecord {
  readonly file_path: string
  readonly op: string
  readonly pre_exists: number
  readonly pre_version: string | null
  readonly pre_content: Uint8Array | null
  readonly post_version: string | null
  readonly post_exists: number
}

interface PatchRecord {
  readonly patch_id: string
  readonly files: readonly PatchFileRecord[]
}

/**
 * Execute startup recovery checks and cleanup across short transactions and disk I/O.
 * Keeps filesystem recovery outside SQLite transactions. Rolls back applied entries in reverse order.
 */
export async function recoverOnStartup(
  db: HarnessDb,
  options?: {
    readonly nowMs?: number
  },
): Promise<RecoveryReport> {
  const now = options?.nowMs ?? Date.now()

  let interruptedCalls = 0
  const rolledBackPatches: string[] = []
  const conflictPatches: string[] = []
  let expiredApprovals = 0
  let expiredAuthTx = 0

  const committingPatchesData = db.tx(() => {
    const runningCallsStmt = db.prepare("SELECT call_id FROM calls WHERE outcome = 'running'")
    const runningCalls = runningCallsStmt.all() as unknown as readonly {
      readonly call_id: string
    }[]

    const updateCallStmt = db.prepare(
      "UPDATE calls SET outcome = 'interrupted', error_code = 'CALL_INTERRUPTED', ended_at = ? WHERE call_id = ?",
    )
    for (const call of runningCalls) {
      updateCallStmt.run(now, call.call_id)
      interruptedCalls++
    }

    const committingPatchesStmt = db.prepare(
      "SELECT patch_id FROM patch_journal WHERE status = 'committing'",
    )
    const committingPatches = committingPatchesStmt.all() as unknown as readonly {
      readonly patch_id: string
    }[]

    const patchFilesStmt = db.prepare(
      'SELECT file_path, op, pre_exists, pre_version, pre_content, post_version, post_exists FROM patch_files WHERE patch_id = ?',
    )

    const patches: PatchRecord[] = []
    for (const patch of committingPatches) {
      const files = patchFilesStmt.all(patch.patch_id) as unknown as readonly PatchFileRecord[]
      patches.push({ patch_id: patch.patch_id, files })
    }

    const expireApprovalsResult = db
      .prepare("UPDATE approvals SET status = 'expired', decided_at = ? WHERE status = 'pending'")
      .run(now)
    expiredApprovals = Number(expireApprovalsResult.changes)

    const expireAuthTxResult = db
      .prepare("UPDATE oauth_auth_tx SET status = 'expired' WHERE status = 'pending'")
      .run()
    expiredAuthTx = Number(expireAuthTxResult.changes)

    return patches
  }, 'FULL')

  const updatePatchStatusStmt = db.prepare(
    'UPDATE patch_journal SET status = ?, updated_at = ? WHERE patch_id = ?',
  )
  const updateConflictStmt = db.prepare(
    'UPDATE patch_files SET conflict_reason = ? WHERE patch_id = ? AND file_path = ?',
  )

  for (const patch of committingPatchesData) {
    const files = patch.files
    if (files.length === 0) {
      db.tx(() => {
        updatePatchStatusStmt.run('interrupted', now, patch.patch_id)
      }, 'FULL')
      conflictPatches.push(patch.patch_id)
      continue
    }

    let hasConflict = false
    const fileClassifications: Array<{
      file: PatchFileRecord
      state: 'pre' | 'post'
    }> = []

    for (const file of files) {
      const currentExists = existsSync(file.file_path)
      const currentHash = computeFileHash(file.file_path)
      const unreadable =
        currentExists &&
        currentHash === undefined &&
        (() => {
          try {
            readFileSync(file.file_path)
            return false
          } catch {
            return true
          }
        })()

      const preMatches =
        file.pre_exists === 0 ? !currentExists : currentExists && currentHash === file.pre_version
      const postMatches =
        file.post_exists === 0 ? !currentExists : currentExists && currentHash === file.post_version

      if (unreadable) {
        hasConflict = true
        db.tx(() => {
          updateConflictStmt.run(
            `Unreadable file during startup recovery: ${file.file_path}`,
            patch.patch_id,
            file.file_path,
          )
        }, 'FULL')
      } else if (preMatches) {
        fileClassifications.push({ file, state: 'pre' })
      } else if (postMatches) {
        fileClassifications.push({ file, state: 'post' })
      } else {
        hasConflict = true
        db.tx(() => {
          updateConflictStmt.run(
            `Disk state mismatch on startup recovery: expected pre=(exists=${file.pre_exists === 1}, version=${String(file.pre_version)}) or post=(exists=${file.post_exists === 1}, version=${String(file.post_version)}), found exists=${currentExists} version=${String(currentHash)}`,
            patch.patch_id,
            file.file_path,
          )
        }, 'FULL')
      }
    }

    if (hasConflict) {
      db.tx(() => {
        updatePatchStatusStmt.run('interrupted', now, patch.patch_id)
      }, 'FULL')
      conflictPatches.push(patch.patch_id)
      continue
    }

    let rollbackFailed = false
    const postEntries = fileClassifications
      .filter((fc) => fc.state === 'post')
      .map((fc) => fc.file)
      .reverse()

    for (const file of postEntries) {
      if (file.pre_exists === 0) {
        try {
          if (existsSync(file.file_path)) {
            unlinkSync(file.file_path)
          }
        } catch (err: unknown) {
          rollbackFailed = true
          db.tx(() => {
            updateConflictStmt.run(
              `Failed to delete created file during recovery: ${String(err)}`,
              patch.patch_id,
              file.file_path,
            )
          }, 'FULL')
        }
      } else {
        if (file.pre_content === null) {
          rollbackFailed = true
          db.tx(() => {
            updateConflictStmt.run(
              `Missing pre_content BLOB for ${file.file_path}`,
              patch.patch_id,
              file.file_path,
            )
          }, 'FULL')
        } else {
          try {
            await atomicWriteFile(file.file_path, file.pre_content)
          } catch (err: unknown) {
            rollbackFailed = true
            db.tx(() => {
              updateConflictStmt.run(
                `Failed to write pre_content during recovery: ${String(err)}`,
                patch.patch_id,
                file.file_path,
              )
            }, 'FULL')
          }
        }
      }
    }

    db.tx(() => {
      if (rollbackFailed) {
        updatePatchStatusStmt.run('interrupted', now, patch.patch_id)
        conflictPatches.push(patch.patch_id)
      } else {
        updatePatchStatusStmt.run('rolled_back', now, patch.patch_id)
        rolledBackPatches.push(patch.patch_id)
      }
    }, 'FULL')
  }

  const report: RecoveryReport = {
    interruptedCalls,
    rolledBackPatches,
    conflictPatches,
    expiredApprovals,
    expiredAuthTx,
  }

  db.tx(() => {
    db.prepare(
      'INSERT INTO audit (ts, session_id, actor, action, target, outcome, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(now, null, 'system', 'startup_recovery', null, 'ok', JSON.stringify(report))
  }, 'FULL')

  return report
}
