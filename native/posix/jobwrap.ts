/**
 * POSIX (macOS/Linux) stand-in for native/jobwrap.cs, same CLI:
 *   jobwrap --verify-handle <expectedRoot> <targetPath>
 *   jobwrap [--mem-mb=N] [--max-procs=N] [--metrics-file=path] --cmd-b64=<base64 JSON [exe, ...args]>
 * Job mode runs the command in its own process group and kills the whole group when the command
 * exits, when this wrapper is signalled, or when its parent (mcph) dies, like a Windows Job Object
 * with KILL_ON_JOB_CLOSE.
 * ponytail: --mem-mb/--max-procs/--metrics-file are accepted but not enforced/written (macOS has no per-tree limit like
 * Job Objects; RLIMIT_AS is ignored there). Add a cgroup path on Linux if limits matter.
 */

import { spawn } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { constants } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'

const FOLD = process.platform === 'linux' ? (s: string) => s : (s: string) => s.toLowerCase()

function stripTrailingSep(p: string): string {
  if (p.length <= 1) return p
  let end = p.length
  while (end > 1 && (p[end - 1] === '/' || p[end - 1] === '\\')) end--
  return p.slice(0, end)
}

export function isInsideRoot(finalPath: string, root: string): boolean {
  const p = FOLD(finalPath)
  const r = FOLD(root)
  return p === r || p.startsWith(r.endsWith(sep) ? r : r + sep)
}

type VerifyResult =
  | { ok: true; finalPath: string }
  | { ok: false; code: string; error: string; finalPath?: string }

/** Existing target: no symlink as last component, no hardlinked/special file, realpath inside root. */
export function verifyHandle(expectedRoot: string, targetPath: string): VerifyResult {
  let root: string
  try {
    root = realpathSync.native(expectedRoot)
  } catch {
    return { ok: false, code: 'FS_BAD_PATH', error: 'Invalid expectedRoot' }
  }
  const cleanTarget = stripTrailingSep(targetPath)
  const expectedRootResolved = FOLD(stripTrailingSep(resolve(expectedRoot)))
  let st: ReturnType<typeof lstatSync> | undefined
  try {
    st = lstatSync(cleanTarget)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return { ok: false, code: 'FS_NOT_FOUND', error: `Failed to open target path: ${code}` }
    }
  }
  if (st) {
    if (st.isSymbolicLink()) {
      return { ok: false, code: 'FS_BAD_PATH', error: 'Symbolic link is not allowed' }
    }
    if (!st.isDirectory() && !st.isFile()) {
      return { ok: false, code: 'FS_BAD_PATH', error: 'Special file is not allowed' }
    }
    if (!st.isDirectory() && st.nlink > 1) {
      return { ok: false, code: 'FS_BAD_PATH', error: 'Hardlinked file is not allowed' }
    }
    let finalPath: string
    try {
      finalPath = realpathSync.native(cleanTarget)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      return { ok: false, code: 'FS_NOT_FOUND', error: `Failed to resolve target path: ${code}` }
    }
    return isInsideRoot(finalPath, root)
      ? { ok: true, finalPath }
      : { ok: false, code: 'FS_OUTSIDE_ROOT', error: 'Final path escapes expected root', finalPath }
  }
  const tail: string[] = []
  let current = cleanTarget
  for (;;) {
    const parent = dirname(current)
    if (parent === current) {
      return { ok: false, code: 'FS_BAD_PATH', error: 'Could not find ancestor directory' }
    }
    const name = basename(current)
    if (name === '.' || name === '..' || name === '') {
      return { ok: false, code: 'FS_BAD_PATH', error: 'Path traversal segments not allowed' }
    }
    tail.unshift(name)
    current = parent
    try {
      const anc = lstatSync(current)
      if (anc.isSymbolicLink()) {
        // Allow the literal expectedRoot symlink itself (e.g. macOS /tmp -> /private/tmp), never a symlink inside root.
        const isRootAlias = FOLD(stripTrailingSep(resolve(current))) === expectedRootResolved
        if (!isRootAlias) {
          return {
            ok: false,
            code: 'FS_BAD_PATH',
            error: 'Ancestor is a symlink or not a directory',
          }
        }
        try {
          if (!lstatSync(realpathSync.native(current)).isDirectory()) {
            return {
              ok: false,
              code: 'FS_BAD_PATH',
              error: 'Ancestor is a symlink or not a directory',
            }
          }
        } catch {
          return {
            ok: false,
            code: 'FS_BAD_PATH',
            error: 'Ancestor is a symlink or not a directory',
          }
        }
        break
      }
      if (!anc.isDirectory()) {
        return { ok: false, code: 'FS_BAD_PATH', error: 'Ancestor is a symlink or not a directory' }
      }
      break
    } catch {}
  }
  let ancestorFinal: string
  try {
    ancestorFinal = realpathSync.native(current)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return { ok: false, code: 'FS_BAD_PATH', error: `Failed to resolve ancestor: ${code}` }
  }
  if (!isInsideRoot(ancestorFinal, root)) {
    return { ok: false, code: 'FS_OUTSIDE_ROOT', error: 'Ancestor escapes expected root' }
  }
  const finalPath = join(ancestorFinal, ...tail)
  return isInsideRoot(finalPath, root)
    ? { ok: true, finalPath }
    : { ok: false, code: 'FS_OUTSIDE_ROOT', error: 'Final non-existent path escapes expected root' }
}

function jobMode(args: readonly string[]): void {
  let argv: string[] | undefined
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string
    if (a === '--') {
      if (argv) {
        process.stderr.write('Cannot combine --cmd-b64 with --\n')
        process.exit(2)
      }
      argv = args.slice(i + 1)
      break
    }
    if (a.startsWith('--cmd-b64=')) {
      try {
        const parsed: unknown = JSON.parse(Buffer.from(a.slice(10), 'base64').toString('utf8'))
        if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) argv = parsed
      } catch {}
    } else if (!/^--(?:mem-mb|max-procs|metrics-file)=/.test(a)) {
      process.stderr.write(`Unknown flag: ${a}\n`)
      process.exit(2)
    }
  }
  const [exe, ...rest] = argv ?? []
  if (!exe) {
    process.stderr.write('Usage: jobwrap --cmd-b64=<base64 JSON argv>\n')
    process.exit(2)
  }
  const child = spawn(exe, rest, { stdio: 'inherit', detached: true })
  /** On Linux, walk /proc so even descendants that called setsid()/setpgid() are terminated. */
  const collectLinuxDescendants = (rootPid: number): number[] => {
    const seen = new Set<number>()
    const queue = [rootPid]
    while (queue.length > 0) {
      const pid = queue.shift() as number
      try {
        for (const tid of readdirSync(`/proc/${pid}/task`)) {
          try {
            const raw = readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8').trim()
            if (!raw) continue
            for (const tok of raw.split(/\s+/)) {
              const c = Number(tok)
              if (Number.isInteger(c) && c > 0 && !seen.has(c)) {
                seen.add(c)
                queue.push(c)
              }
            }
          } catch {}
        }
      } catch {}
    }
    return [...seen]
  }
  const killTree = (): void => {
    if (child.pid === undefined) return
    const extraPids = process.platform === 'linux' ? collectLinuxDescendants(child.pid) : []
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {}
    for (const pid of extraPids) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {}
    }
  }
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(sig, () => {
      killTree()
      process.exit(128 + constants.signals[sig])
    })
  }
  const parent = process.ppid
  setInterval(() => {
    if (process.ppid !== parent) {
      killTree()
      process.exit(1)
    }
  }, 250).unref()
  child.on('error', (err) => {
    process.stderr.write(`spawn failed: ${err.message}\n`)
    process.exit(127)
  })
  child.on('exit', (code, signal) => {
    killTree()
    process.exit(code ?? 128 + (signal ? constants.signals[signal] : 0))
  })
}

const argv = process.argv.slice(2)
if (import.meta.main) {
  if (argv[0] === '--verify-handle') {
    if (argv.length !== 3 || !argv[1] || !argv[2]) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, code: 'INVALID_ARGS', error: 'Usage: jobwrap --verify-handle <expectedRoot> <targetPath>' })}\n`,
      )
      process.exit(1)
    }
    const res = verifyHandle(argv[1], argv[2])
    process.stdout.write(`${JSON.stringify(res)}\n`)
    process.exit(res.ok ? 0 : 1)
  } else {
    jobMode(argv)
  }
}
