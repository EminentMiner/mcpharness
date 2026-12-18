/**
 * Exclusive data-directory lock so two mcph processes (http or stdio) never share one state.db.
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { HarnessError } from '../errors.ts'

export interface DataDirLockInfo {
  readonly pid: number
  readonly mode: 'http' | 'stdio'
  readonly publicPort?: number
  readonly startedAt: number
}

export interface DataDirLock {
  readonly lockPath: string
  readonly release: () => void
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
}

export function acquireDataDirLock(
  dataDir: string,
  meta: { readonly mode: 'http' | 'stdio'; readonly publicPort?: number },
): DataDirLock {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const lockPath = join(dataDir, 'mcph.lock')
  const payload: DataDirLockInfo = {
    pid: process.pid,
    mode: meta.mode,
    ...(meta.publicPort !== undefined ? { publicPort: meta.publicPort } : {}),
    startedAt: Date.now(),
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeSync(fd, JSON.stringify(payload))
      } finally {
        closeSync(fd)
      }
      return {
        lockPath,
        release: () => {
          try {
            if (!existsSync(lockPath)) return
            const raw = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<DataDirLockInfo>
            if (raw.pid === process.pid) unlinkSync(lockPath)
          } catch {}
        },
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') throw err
      let existing: Partial<DataDirLockInfo> | undefined
      try {
        existing = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<DataDirLockInfo>
      } catch {
        existing = undefined
      }
      if (existing?.pid && isProcessAlive(existing.pid)) {
        const port = existing.publicPort ?? 7801
        throw new HarnessError(
          `Another mcph ${existing.mode ?? 'daemon'} instance (PID ${existing.pid}) is already using ${dataDir}. Connect to http://127.0.0.1:${port}/mcp or pass --data-dir <other-dir>.`,
          'FS_BUSY',
        )
      }
      try {
        if (existsSync(lockPath)) unlinkSync(lockPath)
      } catch {}
    }
  }

  throw new HarnessError(`Could not acquire data-dir lock at ${lockPath}`, 'FS_BUSY')
}
