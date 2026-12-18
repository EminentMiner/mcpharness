/**
 * Strict closed-object recursive JSON schema validator for tool arguments.
 */

import { HarnessError } from '../errors.ts'
import type { JsonSchemaObject, JsonSchemaProperty } from '../types.ts'

function editDistance(a: string, b: string): number {
  const m = a.length
  const n = b.length
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j)
  for (let i = 1; i <= m; i++) {
    let prev = dp[0] ?? 0
    dp[0] = i
    for (let j = 1; j <= n; j++) {
      const cur = dp[j] ?? 0
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j] ?? 0, dp[j - 1] ?? 0)
      prev = cur
    }
  }
  return dp[n] ?? 0
}

function validateProperty(
  schema: JsonSchemaProperty | JsonSchemaObject,
  value: unknown,
  path: string,
): void {
  const expectedType = schema.type

  if (value === undefined) {
    throw new HarnessError(`Missing required property at ${path}`, 'INVALID_ARGS')
  }

  if (expectedType === 'string') {
    if (typeof value !== 'string') {
      throw new HarnessError(`Expected string at ${path}, got ${typeof value}`, 'INVALID_ARGS')
    }
    if (schema.enum && !schema.enum.includes(value)) {
      throw new HarnessError(
        `Value ${JSON.stringify(value)} at ${path} is not in allowed enum. Allowed values: ${schema.enum.join(', ')}`,
        'INVALID_ARGS',
      )
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      throw new HarnessError(
        `String at ${path} exceeds maxLength ${schema.maxLength}`,
        'INVALID_ARGS',
      )
    }
    return
  }

  if (expectedType === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      throw new HarnessError(`Expected integer at ${path}, got ${typeof value}`, 'INVALID_ARGS')
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      throw new HarnessError(
        `Integer at ${path} is below minimum ${schema.minimum}`,
        'INVALID_ARGS',
      )
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      throw new HarnessError(`Integer at ${path} exceeds maximum ${schema.maximum}`, 'INVALID_ARGS')
    }
    return
  }

  if (expectedType === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new HarnessError(`Expected number at ${path}, got ${typeof value}`, 'INVALID_ARGS')
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      throw new HarnessError(`Number at ${path} is below minimum ${schema.minimum}`, 'INVALID_ARGS')
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      throw new HarnessError(`Number at ${path} exceeds maximum ${schema.maximum}`, 'INVALID_ARGS')
    }
    return
  }

  if (expectedType === 'boolean') {
    if (typeof value !== 'boolean') {
      throw new HarnessError(`Expected boolean at ${path}, got ${typeof value}`, 'INVALID_ARGS')
    }
    return
  }

  if (expectedType === 'array') {
    if (!Array.isArray(value)) {
      throw new HarnessError(`Expected array at ${path}, got ${typeof value}`, 'INVALID_ARGS')
    }
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      throw new HarnessError(
        `Array at ${path} has fewer than minItems ${schema.minItems}`,
        'INVALID_ARGS',
      )
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      throw new HarnessError(`Array at ${path} exceeds maxItems ${schema.maxItems}`, 'INVALID_ARGS')
    }
    if (schema.items) {
      const itemSchema = schema.items as JsonSchemaProperty | JsonSchemaObject
      for (let i = 0; i < value.length; i++) {
        const itemVal = value[i]
        if (itemVal === undefined) {
          throw new HarnessError(`Undefined array item at ${path}[${i}]`, 'INVALID_ARGS')
        }
        validateProperty(itemSchema, itemVal, `${path}[${i}]`)
      }
    }
    return
  }

  if (expectedType === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new HarnessError(
        `Expected object at ${path}, got ${Array.isArray(value) ? 'array' : typeof value}`,
        'INVALID_ARGS',
      )
    }

    const obj = value as Record<string, unknown>
    const props = schema.properties ?? {}
    const required = schema.required ?? []

    for (const req of required) {
      if (obj[req] === undefined) {
        throw new HarnessError(`Missing required property '${req}' at ${path}`, 'INVALID_ARGS')
      }
    }

    if (schema.additionalProperties === false) {
      const allowedKeys = new Set(Object.keys(props))
      const allowedSorted = [...allowedKeys].sort()
      for (const k of Object.keys(obj)) {
        if (!allowedKeys.has(k)) {
          let best: string | undefined
          let bestDist = 3
          for (const candidate of allowedSorted) {
            const dist = editDistance(k, candidate)
            if (dist < bestDist) {
              bestDist = dist
              best = candidate
            }
          }
          const suggestion = best ? ` Did you mean '${best}'?` : ''
          throw new HarnessError(
            `Unknown property '${k}' at ${path}.${suggestion} Allowed properties: ${allowedSorted.join(', ')}`,
            'INVALID_ARGS',
          )
        }
      }
    }

    for (const [k, propVal] of Object.entries(obj)) {
      if (propVal !== undefined && props[k]) {
        validateProperty(props[k]!, propVal, `${path}.${k}`)
      }
    }
    return
  }
}

/**
 * Validates tool arguments against a strict closed-object JSON schema.
 */
export function validateArgs(
  schema: JsonSchemaObject,
  args: unknown,
  toolName = 'tool',
): Record<string, unknown> {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new HarnessError(`Tool arguments for ${toolName} must be a plain object`, 'INVALID_ARGS')
  }

  const obj = args as Record<string, unknown>
  validateProperty(schema, obj, toolName)
  return obj
}
