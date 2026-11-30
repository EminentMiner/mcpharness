/**
 * Transpiles and validates CodeMode scripts containing TypeScript/ESM syntax for sandboxed execution.
 */

import { stripTypeScriptTypes } from 'node:module'
import vm from 'node:vm'
import { HarnessError } from '../errors.ts'

export const MAX_CODE_BYTES = 512 * 1024

/**
 * Transpiles a CodeMode script, stripping TypeScript types and validating syntax.
 */
export function transpileCodeModeScript(code: string): string {
  if (typeof code !== 'string') {
    throw new HarnessError('CodeMode script must be a string', 'INVALID_ARGS')
  }

  const trimmed = code.trim()
  if (!trimmed) {
    throw new HarnessError('CodeMode script cannot be empty', 'INVALID_ARGS')
  }

  const byteLength = Buffer.byteLength(trimmed, 'utf8')
  if (byteLength > MAX_CODE_BYTES) {
    throw new HarnessError(
      `CodeMode script exceeds maximum size of ${MAX_CODE_BYTES / 1024} KB (${MAX_CODE_BYTES} bytes); split the script or move data into files`,
      'INVALID_ARGS',
    )
  }

  const funcPattern = /^(?:\(*\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>))/
  if (funcPattern.test(trimmed)) {
    let stripped: string
    try {
      stripped = stripTypeScriptTypes(trimmed, { mode: 'strip' })
    } catch (err) {
      throw new HarnessError(
        `Failed to strip TypeScript types: ${err instanceof Error ? err.message : String(err)}`,
        'INVALID_ARGS',
        { cause: err },
      )
    }
    const strippedNoSemi = stripped.replace(/;+\s*$/, '')
    try {
      new vm.Script(`(${strippedNoSemi})`)
      return `(${strippedNoSemi})`
    } catch {}
  }

  const wrapped = `(async () => {\n${trimmed}\n})()`
  let strippedWrapped: string
  try {
    strippedWrapped = stripTypeScriptTypes(wrapped, { mode: 'strip' })
  } catch (err) {
    throw new HarnessError(
      `Failed to strip TypeScript types in wrapped script: ${err instanceof Error ? err.message : String(err)}`,
      'INVALID_ARGS',
      { cause: err },
    )
  }

  try {
    new vm.Script(strippedWrapped)
  } catch (err) {
    throw new HarnessError(
      `Invalid JavaScript syntax in CodeMode script: ${err instanceof Error ? err.message : String(err)}`,
      'INVALID_ARGS',
      { cause: err },
    )
  }

  return strippedWrapped
}
