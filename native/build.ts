/**
 * Native binary build helper with deterministic hashing and caching.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { HarnessError } from '../src/errors.ts'

export interface BuildNativeOptions {
  readonly dataDir: string
  readonly target?: 'exe' | 'winexe'
  readonly references?: readonly string[]
  readonly extraFlags?: readonly string[]
}

/**
 * Ensure C# source files are compiled to a deterministic hash-named native binary.
 */
export function ensureNativeBinary(
  name: string,
  csFiles: readonly string[],
  options: BuildNativeOptions,
): string {
  const target = options.target ?? 'exe'
  const references = options.references ?? []
  const extraFlags = options.extraFlags ?? []

  const windir = process.env.WINDIR ?? 'C:\\Windows'
  const cscPath = join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  if (!existsSync(cscPath)) {
    throw new HarnessError(`C# compiler csc.exe not found at ${cscPath}`, 'SPAWN_FAILED')
  }

  const hash = createHash('sha256')

  function updateHashField(hashObj: ReturnType<typeof createHash>, data: string | Uint8Array) {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)
    const lenBuf = Buffer.alloc(4)
    lenBuf.writeUInt32BE(buf.length, 0)
    hashObj.update(lenBuf)
    hashObj.update(buf)
  }

  updateHashField(hash, target)
  for (const ref of references) {
    updateHashField(hash, ref)
  }
  for (const flag of extraFlags) {
    updateHashField(hash, flag)
  }

  try {
    const cscStat = statSync(cscPath)
    updateHashField(hash, `csc:${cscPath}:${cscStat.size}:${cscStat.mtimeMs}`)
  } catch {
    updateHashField(hash, cscPath)
  }

  const binDir = join(options.dataDir, 'bin')
  mkdirSync(binDir, { recursive: true })

  const contents: { file: string; content: Buffer }[] = []
  for (const file of csFiles) {
    if (!existsSync(file)) {
      throw new HarnessError(`C# source file not found: ${file}`, 'FS_NOT_FOUND')
    }
    updateHashField(hash, file)
    const content = readFileSync(file)
    updateHashField(hash, content)
    contents.push({ file, content })
  }

  const hash12 = hash.digest('hex').slice(0, 12)
  const outPath = join(binDir, `${name}-${hash12}.exe`)

  if (existsSync(outPath)) {
    return outPath
  }

  const tmpCsPaths: string[] = []
  try {
    const tempCsArgs: string[] = []
    for (let i = 0; i < contents.length; i++) {
      const item = contents[i]
      if (!item) {
        continue
      }
      const tmpCs = join(binDir, `${name}-${hash12}-${i}.tmp.cs`)
      writeFileSync(tmpCs, item.content)
      tmpCsPaths.push(tmpCs)
      tempCsArgs.push(tmpCs)
    }

    const tmpPath = join(binDir, `${name}-${hash12}.${process.pid}.tmp.exe`)
    const args = [
      '/nologo',
      '/optimize+',
      '/platform:x64',
      `/target:${target}`,
      `/out:${tmpPath}`,
      ...references,
      ...extraFlags,
      ...tempCsArgs,
    ]

    const result = spawnSync(cscPath, args, { encoding: 'utf8', windowsHide: true })
    if (result.error || result.status !== 0) {
      try {
        if (existsSync(tmpPath)) {
          unlinkSync(tmpPath)
        }
      } catch {}
      const details = result.stderr || result.stdout || result.error?.message || 'unknown error'
      throw new HarnessError(`Failed to compile ${name}: ${details}`, 'SPAWN_FAILED')
    }

    renameSync(tmpPath, outPath)
    return outPath
  } finally {
    for (const tmpCs of tmpCsPaths) {
      try {
        if (existsSync(tmpCs)) {
          unlinkSync(tmpCs)
        }
      } catch {}
    }
  }
}
