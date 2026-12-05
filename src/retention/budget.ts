/**
 * Per-call text budget for model-facing tool results. Built on the retention
 * primitives in retain.ts; tools use these to shape oversized output.
 */

import { TextRetainer } from './retain.ts'

/** Default text budget for one tool call's model-facing result. */
export const TOOL_RESULT_BUDGET_BYTES = 24 * 1024

/** Reserve for headers, notices and continuation hints around a shaped body. */
export const NOTICE_RESERVE_BYTES = 4 * 1024

export function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function omittedCount(omitted: { kind: string; count?: number }): number {
  return omitted.kind === 'exact' ? (omitted.count ?? 0) : 0
}

export interface HeadTailExcerpt {
  readonly head: string
  readonly tail: string
  readonly omittedBytes: number
}

/**
 * Keep the first 40% and last 60% of `text` within `budgetBytes` (UTF-8 safe).
 * Returns the untouched text as `head` when it already fits.
 */
export function headTailExcerpt(text: string, budgetBytes: number): HeadTailExcerpt {
  const total = byteLength(text)
  if (total <= budgetBytes) return { head: text, tail: '', omittedBytes: 0 }
  const headBytes = Math.floor(budgetBytes * 0.4)
  const tailBytes = budgetBytes - headBytes

  const headRetainer = new TextRetainer({ kind: 'head', maxBytes: headBytes })
  headRetainer.push(text)
  const head = headRetainer.finish()

  const tailRetainer = new TextRetainer({ kind: 'tail', maxBytes: tailBytes })
  tailRetainer.push(text)
  const tail = tailRetainer.finish()

  const keptHead = total - omittedCount(head.omittedBytes)
  const keptTail = total - omittedCount(tail.omittedBytes)
  return {
    head: head.text,
    tail: tail.text,
    omittedBytes: total - keptHead - keptTail,
  }
}

/** Largest prefix length k in [0, count] whose serialized size stays within `budgetBytes`. */
export function largestFittingPrefix(
  count: number,
  sizeOfPrefix: (k: number) => number,
  budgetBytes: number,
): number {
  let lo = 0
  let hi = count
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (sizeOfPrefix(mid) <= budgetBytes) lo = mid
    else hi = mid - 1
  }
  return lo
}

export interface FitResult {
  readonly payload: Record<string, unknown>
  readonly omitted: Record<string, number>
}

/**
 * Drop trailing items from the named list fields (longest first) until the
 * pretty-printed payload fits `budgetBytes`. Each shrunk list gets a
 * `<key>Omitted` count and the payload gets `truncated: true`.
 */
export function fitToBudget(
  payload: Record<string, unknown>,
  listKeys: readonly string[],
  budgetBytes: number,
): FitResult {
  const out: Record<string, unknown> = { ...payload }
  const omitted: Record<string, number> = {}
  const mark = (): void => {
    for (const [key, count] of Object.entries(omitted)) out[`${key}Omitted`] = count
    out.truncated = true
  }
  const size = (): number => byteLength(JSON.stringify(out, null, 2))
  const activeKeys = listKeys.filter(
    (k) => Array.isArray(out[k]) && (out[k] as unknown[]).length > 0,
  )
  if (activeKeys.length === 1) {
    const key = activeKeys[0] as string
    const full = out[key] as unknown[]
    if (size() > budgetBytes) {
      const keep = largestFittingPrefix(
        full.length,
        (k) => {
          const omittedCount = full.length - k
          return byteLength(
            JSON.stringify(
              { ...out, [key]: full.slice(0, k), [`${key}Omitted`]: omittedCount, truncated: true },
              null,
              2,
            ),
          )
        },
        budgetBytes,
      )
      if (keep < full.length) {
        out[key] = full.slice(0, keep)
        omitted[key] = full.length - keep
        mark()
      }
    }
    return { payload: out, omitted }
  }
  for (;;) {
    if (Object.keys(omitted).length > 0) mark()
    if (size() <= budgetBytes) break
    let pick: string | undefined
    let pickLen = 0
    for (const key of listKeys) {
      const value = out[key]
      if (Array.isArray(value) && value.length > pickLen) {
        pick = key
        pickLen = value.length
      }
    }
    if (pick === undefined) break
    out[pick] = (out[pick] as unknown[]).slice(0, -1)
    omitted[pick] = (omitted[pick] ?? 0) + 1
  }
  return { payload: out, omitted }
}

/**
 * Max-min fair split of `pool` bytes across ops with known `demands`. Ops whose
 * demand fits their fair share get all of it; the leftover is re-split among the
 * rest. Use Infinity for ops with no known demand. Result is in input order and
 * sums to at most `pool`.
 */
export function waterFill(demands: readonly number[], pool: number): number[] {
  const order = demands
    .map((_, i) => i)
    .sort((a, b) => {
      const da = demands[a] ?? 0
      const db = demands[b] ?? 0
      return da < db ? -1 : da > db ? 1 : 0
    })
  const out = new Array<number>(demands.length).fill(0)
  let remaining = Math.max(0, pool)
  for (let k = 0; k < order.length; k++) {
    const i = order[k] as number
    const share = remaining / (order.length - k)
    const demand = Math.max(0, demands[i] ?? 0)
    const alloc = Math.min(demand, share)
    out[i] = Math.floor(alloc)
    remaining -= alloc
  }
  return out
}
