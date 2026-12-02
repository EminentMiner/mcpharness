import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { HarnessError } from '../errors.ts'
import { foldPath, isPathInside } from '../platform.ts'

const DOS_DEVICES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
  'CONIN$',
  'CONOUT$',
])

const SUPERSCRIPT_DIGITS: Record<string, string> = {
  '\u00B9': '1',
  '\u00B2': '2',
  '\u00B3': '3',
}

/**
 * Reject unsafe Windows paths lexically before any filesystem syscall.
 */
export function assertSafeWindowsPathLexical(rawPath: string): void {
  if (typeof rawPath !== 'string') {
    throw new HarnessError('Path must be a string', 'FS_BAD_PATH')
  }
  if (!rawPath || rawPath !== rawPath.trim() || rawPath.includes('\0')) {
    throw new HarnessError(`Invalid path: ${rawPath}`, 'FS_BAD_PATH')
  }

  if (rawPath.startsWith('\\\\') || rawPath.startsWith('//')) {
    if (rawPath.toLowerCase().startsWith('\\\\?\\') || rawPath.toLowerCase().startsWith('//?/')) {
      throw new HarnessError(`Extended-length path prefix not allowed: ${rawPath}`, 'FS_BAD_PATH')
    }
    if (rawPath.toLowerCase().startsWith('\\\\.\\') || rawPath.toLowerCase().startsWith('//./')) {
      throw new HarnessError(`Device namespace path not allowed: ${rawPath}`, 'FS_BAD_PATH')
    }
    if (rawPath.toLowerCase().startsWith('unc\\')) {
      throw new HarnessError(`UNC path not allowed: ${rawPath}`, 'FS_BAD_PATH')
    }
    throw new HarnessError(`UNC path not allowed: ${rawPath}`, 'FS_BAD_PATH')
  }

  const normalizedPrefix = rawPath.replace(/\\/g, '/').toLowerCase()
  if (normalizedPrefix.includes('/??/') || normalizedPrefix.startsWith('??/')) {
    throw new HarnessError(`Object manager path not allowed: ${rawPath}`, 'FS_BAD_PATH')
  }

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPath)) {
    if (!/^[A-Za-z]:/.test(rawPath)) {
      throw new HarnessError(`URI scheme or invalid drive not allowed: ${rawPath}`, 'FS_BAD_PATH')
    }
  }

  if (rawPath.toLowerCase().startsWith('file:')) {
    throw new HarnessError(`File URI not allowed: ${rawPath}`, 'FS_BAD_PATH')
  }

  if (rawPath.toLowerCase().includes('@ssl') || /@[0-9]+(\b|\/|\\)/.test(rawPath)) {
    throw new HarnessError(`WebDAV port / @SSL path not allowed: ${rawPath}`, 'FS_BAD_PATH')
  }

  const driveRelativeRegex = /^[A-Za-z]:(?![\\/])/
  if (driveRelativeRegex.test(rawPath)) {
    throw new HarnessError(`Drive-relative path not allowed: ${rawPath}`, 'FS_BAD_PATH')
  }

  for (let i = 0; i < rawPath.length; i++) {
    if (rawPath.charCodeAt(i) < 0x20) {
      throw new HarnessError(
        `Path contains control characters or invalid filename chars: ${rawPath}`,
        'FS_BAD_PATH',
      )
    }
  }
  if (/[<>"|?*]/.test(rawPath)) {
    throw new HarnessError(
      `Path contains control characters or invalid filename chars: ${rawPath}`,
      'FS_BAD_PATH',
    )
  }

  const hasDrive = /^[A-Za-z]:/.test(rawPath)
  const colonSearchStartIndex = hasDrive ? 2 : 0
  if (rawPath.indexOf(':', colonSearchStartIndex) !== -1) {
    throw new HarnessError(
      `Path contains NTFS alternate data stream or colon: ${rawPath}`,
      'FS_BAD_PATH',
    )
  }

  const segments = rawPath.split(/[/\\]/)
  for (const segment of segments) {
    if (!segment) continue

    if (segment !== '.' && segment !== '..') {
      if (segment.endsWith('.') || segment.endsWith(' ')) {
        throw new HarnessError(`Path segment ends with dot or space: ${segment}`, 'FS_BAD_PATH')
      }

      const base = segment.includes('.') ? segment.split('.')[0] : segment
      if (base) {
        let normalizedBase = ''
        for (let i = 0; i < base.length; i++) {
          const ch = base.charAt(i)
          normalizedBase += SUPERSCRIPT_DIGITS[ch] ?? ch
        }
        if (DOS_DEVICES.has(normalizedBase.toUpperCase())) {
          throw new HarnessError(`Reserved DOS device name not allowed: ${segment}`, 'FS_BAD_PATH')
        }
      }
    }
  }
}

/**
 * Reject unsafe paths lexically for the active platform before any filesystem syscall.
 * Windows applies UNC/ADS/WebDAV/DOS-device checks; POSIX allows valid names like Homebrew `node@22`,
 * colons, and `aux.ts` while still blocking NUL/control bytes, untrimmed whitespace, and `file:` URIs.
 */
export function assertSafePathLexical(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === 'win32') {
    assertSafeWindowsPathLexical(rawPath)
    return
  }
  if (typeof rawPath !== 'string') {
    throw new HarnessError('Path must be a string', 'FS_BAD_PATH')
  }
  if (!rawPath || rawPath !== rawPath.trim() || rawPath.includes('\0')) {
    throw new HarnessError(`Invalid path: ${rawPath}`, 'FS_BAD_PATH')
  }
  if (rawPath.toLowerCase().startsWith('file:')) {
    throw new HarnessError(`File URI not allowed: ${rawPath}`, 'FS_BAD_PATH')
  }
  for (let i = 0; i < rawPath.length; i++) {
    if (rawPath.charCodeAt(i) < 0x20) {
      throw new HarnessError(
        `Path contains control characters or invalid filename chars: ${rawPath}`,
        'FS_BAD_PATH',
      )
    }
  }
}

/**
 * Resolve a path against cwd and verify realpath containment inside configured roots.
 */
export function resolveInRoots(
  rawPath: string,
  cwd: string,
  roots: readonly string[],
  mustExist = true,
): string {
  assertSafePathLexical(rawPath)

  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwd, rawPath)
  const canonicalRoots = roots.map((root) => realpathSync.native(resolve(root)))

  let resolved: string
  if (mustExist) {
    if (!existsSync(candidate)) {
      throw new HarnessError(`Path not found: ${rawPath}`, 'FS_NOT_FOUND')
    }
    resolved = realpathSync.native(candidate)
  } else {
    if (existsSync(candidate)) {
      resolved = realpathSync.native(candidate)
    } else {
      let ancestor = dirname(candidate)
      let current = candidate
      const missingParts: string[] = [basename(candidate)]

      while (ancestor !== current && !existsSync(ancestor)) {
        missingParts.unshift(basename(ancestor))
        current = ancestor
        ancestor = dirname(current)
      }

      if (!existsSync(ancestor)) {
        throw new HarnessError(`Path not found (no existing ancestor): ${rawPath}`, 'FS_NOT_FOUND')
      }

      const canonicalAncestor = realpathSync.native(ancestor)
      resolved = resolve(canonicalAncestor, ...missingParts)
    }
  }

  const isInside = canonicalRoots.some((root) => isPathInside(resolve(resolved), resolve(root)))

  if (!isInside) {
    throw new HarnessError(`Path is outside configured roots: ${rawPath}`, 'FS_OUTSIDE_ROOT')
  }

  return resolved
}

/**
 * Canonical target key for locks and CAS observations (case-folded where the filesystem ignores case).
 */
export function targetKey(resolvedPath: string): string {
  return foldPath(resolve(resolvedPath))
}
