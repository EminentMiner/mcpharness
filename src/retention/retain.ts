export type Omitted = { kind: 'none' } | { kind: 'exact'; count: number } | { kind: 'unknown' }

export interface PushDecision {
  kept: boolean
  truncated: boolean
}

export interface RetainedItems<T> {
  items: T[]
  truncated: boolean
  seen: number
  kept: number
  omitted: Omitted
}

export interface RetainedText {
  text: string
  truncated: boolean
  omittedBytes: Omitted
}

export type ItemRetentionStrategy = {
  kind: 'head'
  maxItems: number
}

export type TextRetentionStrategy =
  | {
      kind: 'head'
      maxBytes: number
    }
  | {
      kind: 'tail'
      maxBytes: number
    }
  | {
      kind: 'headTail'
      headBytes: number
      tailBytes: number
    }

export interface RetentionNotice {
  scope: string
  strategy: 'head' | 'tail' | 'headTail'
  unit: 'items' | 'bytes' | 'chars' | 'lines'
  limit: number | { head: number; tail: number }
  kept: number
  omitted: Omitted
}

import { HarnessError } from '../errors.ts'
import { collapseLineCarriageReturns, consumeCrText } from './ansi.ts'

function assertBudget(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new HarnessError(`${name} must be a non-negative integer`, 'INVALID_ARGS')
  }
}

export class ItemRetainer<T> {
  private readonly maxItems: number
  private readonly items: T[] = []
  private seen = 0
  private omittedCount = 0

  constructor(strategy: ItemRetentionStrategy) {
    assertBudget(strategy.maxItems, 'maxItems')
    this.maxItems = strategy.maxItems
  }

  push(item: T): PushDecision {
    this.seen++
    if (this.items.length < this.maxItems) {
      this.items.push(item)
      return { kept: true, truncated: false }
    }
    this.omittedCount++
    return {
      kept: false,
      truncated: true,
    }
  }

  finish(): RetainedItems<T> {
    const truncated = this.omittedCount > 0
    return {
      items: this.items,
      truncated,
      seen: this.seen,
      kept: this.items.length,
      omitted: truncated ? { kind: 'exact', count: this.omittedCount } : { kind: 'none' },
    }
  }
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function trimTrailingPartialUtf8(bytes: Uint8Array): Uint8Array {
  let i = bytes.length - 1
  while (i >= 0 && ((bytes[i] as number) & 0xc0) === 0x80 && bytes.length - i <= 3) i--
  if (i < 0) return bytes
  const lead = bytes[i] as number
  const expected = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : lead < 0xf8 ? 4 : 0
  if (expected === 0) return bytes
  return bytes.length - i < expected ? bytes.subarray(0, i) : bytes
}

function trimLeadingContinuationUtf8(bytes: Uint8Array): Uint8Array {
  let i = 0
  while (i < bytes.length && ((bytes[i] as number) & 0xc0) === 0x80) i++
  return bytes.subarray(i)
}

export class TextRetainer {
  private readonly prefixCap: number
  private readonly suffixCap: number
  private readonly collapseCr: boolean
  private readonly prefixChunks: Uint8Array[] = []
  private prefixHeld = 0
  private readonly suffixChunks: Uint8Array[] = []
  private suffixHeld = 0
  private total = 0
  private pendingCrLine = ''
  private readonly streamDecoder: TextDecoder | undefined

  constructor(strategy: TextRetentionStrategy, options?: { readonly collapseCr?: boolean }) {
    this.collapseCr = options?.collapseCr ?? false
    if (this.collapseCr) {
      this.streamDecoder = new TextDecoder('utf-8', { fatal: false })
    }
    switch (strategy.kind) {
      case 'head':
        assertBudget(strategy.maxBytes, 'maxBytes')
        this.prefixCap = strategy.maxBytes
        this.suffixCap = 0
        break
      case 'tail':
        assertBudget(strategy.maxBytes, 'maxBytes')
        this.prefixCap = 0
        this.suffixCap = strategy.maxBytes
        break
      case 'headTail':
        assertBudget(strategy.headBytes, 'headBytes')
        assertBudget(strategy.tailBytes, 'tailBytes')
        this.prefixCap = strategy.headBytes
        this.suffixCap = strategy.tailBytes
        break
    }
  }

  private appendBytes(bytes: Uint8Array): void {
    this.total += bytes.length

    const room = this.prefixCap - this.prefixHeld
    const take = Math.max(0, Math.min(room, bytes.length))
    if (take > 0) {
      this.prefixChunks.push(bytes.subarray(0, take))
      this.prefixHeld += take
    }

    if (this.suffixCap > 0) {
      this.suffixChunks.push(bytes)
      this.suffixHeld += bytes.length
      let head = this.suffixChunks[0]
      while (head !== undefined && this.suffixHeld - head.length >= this.suffixCap) {
        this.suffixChunks.shift()
        this.suffixHeld -= head.length
        head = this.suffixChunks[0]
      }
      if (head !== undefined && this.suffixHeld > this.suffixCap) {
        const excess = this.suffixHeld - this.suffixCap
        this.suffixChunks[0] = head.subarray(excess)
        this.suffixHeld -= excess
      }
    }
  }

  private consumeCrText(rawText: string): string {
    const { processed, pendingLine } = consumeCrText(this.pendingCrLine, rawText)
    this.pendingCrLine = pendingLine
    return processed
  }

  push(chunk: Uint8Array | string): PushDecision {
    let bytes: Uint8Array
    if (this.collapseCr && this.streamDecoder) {
      const decoded =
        typeof chunk === 'string' ? chunk : this.streamDecoder.decode(chunk, { stream: true })
      bytes = encoder.encode(this.consumeCrText(decoded))
    } else {
      bytes = typeof chunk === 'string' ? encoder.encode(chunk) : chunk
    }

    const before = this.total
    this.appendBytes(bytes)

    const droppedThisChunk = this.omittedAt(this.total) > this.omittedAt(before)
    return {
      kept: !droppedThisChunk,
      truncated: this.omittedAt(this.total) > 0,
    }
  }

  private omittedAt(total: number): number {
    const prefixLen = Math.min(total, this.prefixCap)
    const suffixLen = Math.min(total - prefixLen, this.suffixCap)
    return total - prefixLen - suffixLen
  }

  finish(): RetainedText {
    if (this.collapseCr && this.streamDecoder) {
      const tailDecoded = this.streamDecoder.decode()
      if (tailDecoded.length > 0) {
        this.appendBytes(encoder.encode(this.consumeCrText(tailDecoded)))
      }
      if (this.pendingCrLine.length > 0) {
        const flushed = collapseLineCarriageReturns(this.pendingCrLine)
        this.pendingCrLine = ''
        if (flushed.length > 0) {
          this.appendBytes(encoder.encode(flushed))
        }
      }
    }
    const prefixLen = Math.min(this.total, this.prefixCap)
    const suffixLen = Math.min(this.total - prefixLen, this.suffixCap)

    const prefix = concat(this.prefixChunks)
    const suffix = concat(this.suffixChunks).subarray(this.suffixHeld - suffixLen)

    const budgetOmitted = this.omittedAt(this.total)
    const [keptPrefix, keptSuffix] =
      budgetOmitted > 0
        ? [trimTrailingPartialUtf8(prefix), trimLeadingContinuationUtf8(suffix)]
        : [prefix, suffix]
    const text =
      budgetOmitted > 0
        ? decoder.decode(keptPrefix) + decoder.decode(keptSuffix)
        : decoder.decode(concat([prefix, suffix]))

    const omitted = this.total - keptPrefix.length - keptSuffix.length
    const truncated = omitted > 0

    return {
      text,
      truncated,
      omittedBytes: truncated ? { kind: 'exact', count: omitted } : { kind: 'none' },
    }
  }
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  let length = 0
  for (const chunk of chunks) length += chunk.length
  const out = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

export function describeOmitted(omitted: Omitted, unit: RetentionNotice['unit']): string {
  switch (omitted.kind) {
    case 'none':
      return ''
    case 'exact':
      return `Omitted ${omitted.count} ${unit}.`
    case 'unknown':
      return `More ${unit} were omitted.`
  }
}

export function formatRetentionNotice(
  notice: RetentionNotice,
  recovery: (notice: RetentionNotice) => string,
): string {
  return [describeOmitted(notice.omitted, notice.unit), recovery(notice)]
    .filter((part) => part.length > 0)
    .join(' ')
}

export function truncateWithoutSplittingSurrogatePair(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const capped = text.slice(0, maxChars)
  return /[\uD800-\uDBFF]$/.test(capped) ? capped.slice(0, -1) : capped
}
