/**
 * SQLite database wrapper and transaction manager for mcph using node:sqlite.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { HarnessError } from '../errors.ts'
import { IS_WIN } from '../platform.ts'

/**
 * Encapsulates a SQLite DatabaseSync connection with transaction helpers and strict modes.
 */
export class HarnessDb {
  readonly raw: DatabaseSync
  private inTx = false

  constructor(dbPath: string) {
    this.raw = new DatabaseSync(dbPath)
    this.raw.exec('PRAGMA synchronous = NORMAL;')
    const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8')
    this.raw.exec(schema)
    // Migration: CREATE TABLE IF NOT EXISTS skips existing tables, so add columns added later.
    const handoffCols = this.raw.prepare('PRAGMA table_info(workspace_handoff)').all() as Array<{
      name: string
    }>
    if (handoffCols.length > 0 && !handoffCols.some((c) => c.name === 'activity_json')) {
      this.raw.exec('ALTER TABLE workspace_handoff ADD COLUMN activity_json TEXT;')
    }
    const obsCols = this.raw.prepare('PRAGMA table_info(fs_observations)').all() as Array<{
      name: string
    }>
    if (obsCols.length > 0 && !obsCols.some((c) => c.name === 'transport_id')) {
      this.raw.exec('ALTER TABLE fs_observations ADD COLUMN transport_id TEXT;')
    }

    if (dbPath !== ':memory:') {
      const modeRes = this.raw.prepare('PRAGMA journal_mode;').get() as
        | { journal_mode?: string }
        | undefined
      if (modeRes?.journal_mode?.toLowerCase() !== 'wal') {
        throw new HarnessError(
          `Expected journal_mode WAL, got ${String(modeRes?.journal_mode)}`,
          'INTERNAL',
        )
      }
    }
    const trigRes = this.raw.prepare('PRAGMA recursive_triggers;').get() as
      | { recursive_triggers?: number }
      | undefined
    if (trigRes?.recursive_triggers !== 1) {
      throw new HarnessError(
        `Expected recursive_triggers = 1, got ${String(trigRes?.recursive_triggers)}`,
        'INTERNAL',
      )
    }
  }

  /**
   * Close the underlying SQLite connection.
   */
  close(): void {
    this.raw.close()
  }

  /**
   * Execute raw SQL statements.
   */
  exec(sql: string): void {
    this.raw.exec(sql)
  }

  /**
   * Prepare a SQL statement.
   */
  prepare(sql: string) {
    return this.raw.prepare(sql)
  }

  /**
   * Run a function inside a transaction with explicit synchronization mode.
   */
  tx<T>(fn: () => T, syncMode: 'NORMAL' | 'FULL' = 'NORMAL'): T {
    if (this.inTx) {
      throw new HarnessError('Nested tx() calls are not allowed', 'INTERNAL')
    }

    let begun = false
    let changedSync = false
    let syncRestoreErr: unknown

    try {
      if (syncMode === 'FULL') {
        this.raw.exec('PRAGMA synchronous = FULL;')
        changedSync = true
      }
      this.raw.exec('BEGIN IMMEDIATE;')
      begun = true
      this.inTx = true

      const result = fn()
      if (
        result !== null &&
        (typeof result === 'object' || typeof result === 'function') &&
        typeof (result as { then?: unknown }).then === 'function'
      ) {
        throw new HarnessError('Async/thenable return is forbidden inside tx()', 'INTERNAL')
      }
      this.raw.exec('COMMIT;')
      begun = false
      if (changedSync) {
        changedSync = false
        this.raw.exec('PRAGMA synchronous = NORMAL;')
      }
      return result
    } catch (err: unknown) {
      if (begun) {
        try {
          this.raw.exec('ROLLBACK;')
        } catch (rbErr: unknown) {
          throw new HarnessError(
            `Transaction rollback failed after error: ${String(rbErr)}`,
            'INTERNAL',
            {
              cause: err,
            },
          )
        }
      }
      throw err
    } finally {
      this.inTx = false
      if (changedSync) {
        try {
          this.raw.exec('PRAGMA synchronous = NORMAL;')
        } catch (err: unknown) {
          syncRestoreErr = err
        }
      }
    }
    if (syncRestoreErr !== undefined) {
      throw new HarnessError(
        `Failed to restore synchronous = NORMAL: ${String(syncRestoreErr)}`,
        'INTERNAL',
      )
    }
  }
}

/**
 * Open or create the database at dataDir/state.db.
 */
export function openDatabase(dataDir: string): HarnessDb {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const dbPath = join(dataDir, 'state.db')
  const db = new HarnessDb(dbPath)
  if (!IS_WIN && existsSync(dbPath)) {
    try {
      chmodSync(dbPath, 0o600)
    } catch {}
  }
  return db
}
