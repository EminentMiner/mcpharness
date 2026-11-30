/**
 * Canonical JSON serialization according to RFC 8785 (JSON Canonicalization Scheme).
 */

import { createHash } from 'node:crypto'
import { HarnessError } from '../errors.ts'

/**
 * Serializes a value into Canonical JSON according to RFC 8785.
 */
export function canonicalJson(value: unknown): string {
  return serialize(value, true, 0, new Set())
}

/**
 * Computes the lowercase hex SHA-256 hash of the canonical JSON string of the given value (UTF-8).
 */
export function sha256Jcs(value: unknown): string {
  const json = canonicalJson(value)
  return createHash('sha256').update(json, 'utf8').digest('hex')
}

function serialize(value: unknown, isRoot: boolean, depth: number, ancestors: Set<object>): string {
  if (value === undefined) {
    if (isRoot) {
      throw new HarnessError('Root value cannot be undefined in canonical JSON', 'INVALID_ARGS')
    }
    throw new HarnessError('Undefined value cannot be serialized in canonical JSON', 'INVALID_ARGS')
  }

  if (value === null) {
    return 'null'
  }

  const t = typeof value

  if (t === 'boolean') {
    return value ? 'true' : 'false'
  }

  if (t === 'number') {
    const num = value as number
    if (Number.isNaN(num) || !Number.isFinite(num)) {
      throw new HarnessError(`Invalid number in canonical JSON: ${num}`, 'INVALID_ARGS')
    }
    if (num === 0) {
      return '0'
    }
    return JSON.stringify(num)
  }

  if (t === 'string') {
    const str = value as string
    if (!str.isWellFormed()) {
      throw new HarnessError('Lone surrogate cannot be serialized in RFC 8785 JCS', 'INVALID_ARGS')
    }
    return escapeString(str)
  }

  if (t === 'bigint' || t === 'symbol' || t === 'function') {
    throw new HarnessError(`Unsupported type in canonical JSON: ${t}`, 'INVALID_ARGS')
  }

  if (t === 'object') {
    if (depth > 24) {
      throw new HarnessError(
        'Maximum serialization depth exceeded in canonical JSON',
        'INVALID_ARGS',
      )
    }
    const objVal = value as object
    if (ancestors.has(objVal)) {
      throw new HarnessError('Circular reference in canonical JSON', 'INVALID_ARGS')
    }

    ancestors.add(objVal)
    try {
      if (!Array.isArray(objVal) && typeof (objVal as { toJSON?: unknown }).toJSON === 'function') {
        const jsonVal = (objVal as { toJSON: () => unknown }).toJSON()
        return serialize(jsonVal, isRoot, depth + 1, ancestors)
      }

      if (Array.isArray(objVal)) {
        const parts: string[] = []
        for (let i = 0; i < objVal.length; i++) {
          if (!(i in objVal) || objVal[i] === undefined) {
            throw new HarnessError(
              'Undefined or sparse hole in array in canonical JSON',
              'INVALID_ARGS',
            )
          }
          parts.push(serialize(objVal[i], false, depth + 1, ancestors))
        }
        return `[${parts.join(',')}]`
      } else {
        const record = objVal as Record<string, unknown>
        const keys = Object.keys(record).sort((a, b) => {
          if (!a.isWellFormed() || !b.isWellFormed()) {
            throw new HarnessError(
              'Lone surrogate cannot be serialized in RFC 8785 JCS',
              'INVALID_ARGS',
            )
          }
          if (a < b) return -1
          if (a > b) return 1
          return 0
        })

        const pairs: string[] = []
        for (const key of keys) {
          if (!key.isWellFormed()) {
            throw new HarnessError(
              'Lone surrogate cannot be serialized in RFC 8785 JCS',
              'INVALID_ARGS',
            )
          }
          const val = record[key]
          if (val === undefined) {
            throw new HarnessError('Undefined property in canonical JSON', 'INVALID_ARGS')
          }
          const serializedKey = escapeString(key)
          const serializedVal = serialize(val, false, depth + 1, ancestors)
          pairs.push(`${serializedKey}:${serializedVal}`)
        }
        return `{${pairs.join(',')}}`
      }
    } finally {
      ancestors.delete(objVal)
    }
  }

  throw new HarnessError(`Unsupported type in canonical JSON: ${t}`, 'INVALID_ARGS')
}

function escapeString(str: string): string {
  let result = '"'
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code === 0x22) {
      result += '\\"'
    } else if (code === 0x5c) {
      result += '\\\\'
    } else if (code === 0x08) {
      result += '\\b'
    } else if (code === 0x0c) {
      result += '\\f'
    } else if (code === 0x0a) {
      result += '\\n'
    } else if (code === 0x0d) {
      result += '\\r'
    } else if (code === 0x09) {
      result += '\\t'
    } else if (code < 0x20) {
      const hex = code.toString(16).padStart(4, '0')
      result += `\\u${hex}`
    } else {
      result += str[i]
    }
  }
  result += '"'
  return result
}
