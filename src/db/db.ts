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
    const verRow = this.raw.prepare('PRAGMA user_version;').get() as
      | { user_version?: number }
      | undefined
    const userVersion = verRow?.user_version ?? 0
    if (userVersion < 1) {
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
      const r1 = this.raw
        .prepare(
          "UPDATE calls SET result_json = NULL WHERE outcome = 'ok' AND result_json IS NOT NULL",
        )
        .run()
      const r2 = this.raw
        .prepare(
          "UPDATE patch_files SET pre_content = NULL WHERE pre_content IS NOT NULL AND patch_id IN (SELECT patch_id FROM patch_journal WHERE status = 'committed')",
        )
        .run()
      this.raw.exec('PRAGMA user_version = 1;')
      if (dbPath !== ':memory:' && (Number(r1.changes) > 0 || Number(r2.changes) > 0)) {
        this.raw.exec('VACUUM;')
      }
    }
    if (userVersion < 2) {
      this.raw.exec(`
        DROP TRIGGER IF EXISTS trg_sse_events_no_update;
        DROP TRIGGER IF EXISTS trg_sse_events_guarded_delete;
        DROP INDEX IF EXISTS idx_calls_dedup;
        DROP TABLE IF EXISTS sse_events;
        DROP TABLE IF EXISTS mcp_streams;
        DROP TABLE IF EXISTS jobs;
        DROP TABLE IF EXISTS auth_guard;
        PRAGMA user_version = 2;
      `)
    }
    // CREATE TABLE IF NOT EXISTS never reshapes an existing table, so a pre-v2 `calls` keeps
    // `stream_id REFERENCES mcp_streams`, and with mcp_streams dropped every insert fails.
    const callsDdl = this.raw
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'calls'")
      .get() as { sql?: string } | undefined
    if (callsDdl?.sql?.includes('mcp_streams')) {
      this.raw.exec('PRAGMA foreign_keys = OFF;')
      try {
        this.raw.exec(`
          BEGIN;
          CREATE TABLE calls_rebuild (
            call_id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES mcp_sessions(session_id),
            tool_name TEXT NOT NULL,
            args_digest TEXT NOT NULL,
            outcome TEXT NOT NULL CHECK (outcome IN ('running','ok','error','cancelled','interrupted')),
            error_code TEXT,
            result_json TEXT,
            result_bytes INTEGER,
            raw_bytes INTEGER,
            started_at INTEGER NOT NULL,
            ended_at INTEGER
          ) STRICT;
          INSERT INTO calls_rebuild (call_id, session_id, tool_name, args_digest, outcome, error_code, result_json, started_at, ended_at)
            SELECT call_id, session_id, tool_name, args_digest, outcome,
              error_code, result_json, started_at, ended_at FROM calls;
          DROP TABLE calls;
          ALTER TABLE calls_rebuild RENAME TO calls;
          CREATE INDEX IF NOT EXISTS idx_calls_outcome ON calls (outcome);
          COMMIT;
        `)
      } catch (err) {
        if (this.raw.isTransaction) this.raw.exec('ROLLBACK;')
        throw err
      } finally {
        this.raw.exec('PRAGMA foreign_keys = ON;')
      }
    }
    if (userVersion < 3) {
      const callsCols = this.raw.prepare('PRAGMA table_info(calls)').all() as Array<{
        name: string
      }>
      if (callsCols.length > 0 && !callsCols.some((c) => c.name === 'result_bytes')) {
        this.raw.exec('ALTER TABLE calls ADD COLUMN result_bytes INTEGER;')
      }
      if (callsCols.length > 0 && !callsCols.some((c) => c.name === 'raw_bytes')) {
        this.raw.exec('ALTER TABLE calls ADD COLUMN raw_bytes INTEGER;')
      }
      this.raw.exec('PRAGMA user_version = 3;')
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
      if (!IS_WIN) {
        for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
          try {
            if (existsSync(p)) chmodSync(p, 0o600)
          } catch {}
        }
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
