/**
 * JSON Schema cleaning utilities for Gemini connector tool definitions.
 */

export const INT32_MIN = -2147483648
export const INT32_MAX = 2147483647

/**
 * Deeply clones and transforms a JSON schema for Gemini Web /customize/connectors compatibility.
 */
export function cleanGeminiToolSchema(schema: Record<string, unknown>): Record<string, unknown> {
  if (schema === null || typeof schema !== 'object') {
    return schema
  }

  const out: Record<string, unknown> = {}

  for (const [key, val] of Object.entries(schema)) {
    if (
      key === '$schema' ||
      key === 'additionalProperties' ||
      key === '$defs' ||
      key === 'definitions' ||
      key === 'propertyNames'
    ) {
      continue
    }

    if (key === 'const') {
      out.enum = [val]
      continue
    }

    if (key === 'type' && Array.isArray(val)) {
      const nonNulls = val.filter(
        (t): t is string => typeof t === 'string' && t.toLowerCase() !== 'null',
      )
      const chosen = nonNulls[0] ?? (val.includes('null') ? 'string' : 'string')
      out.type = chosen.toLowerCase()
      continue
    }

    if (key === 'type' && typeof val === 'string') {
      out.type = val.toLowerCase()
      continue
    }

    if ((key === 'minimum' || key === 'maximum') && typeof val === 'number') {
      let clamped = val
      if (clamped < INT32_MIN) clamped = INT32_MIN
      if (clamped > INT32_MAX) clamped = INT32_MAX
      out[key] = clamped
      continue
    }

    if (Array.isArray(val)) {
      out[key] = val.map((item) =>
        item !== null && typeof item === 'object'
          ? cleanGeminiToolSchema(item as Record<string, unknown>)
          : item,
      )
      continue
    }

    if (val !== null && typeof val === 'object') {
      out[key] = cleanGeminiToolSchema(val as Record<string, unknown>)
      continue
    }

    out[key] = val
  }

  return out
}
