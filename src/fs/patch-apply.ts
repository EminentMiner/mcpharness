/**
 * Pure text updates following OpenAI Codex rust-v0.158.0 NormalizeToLf behavior.
 * Adapted from seek_sequence.rs and file_update.rs with structured match failures.
 * Copyright 2025 OpenAI. Apache-2.0 portions and modification notice: ../third_party/codex-LICENSE.
 */

import type {
  ApplyHunksResult,
  ClosestMatchSnippet,
  HunkApplyFailure,
  MatchPass,
  PatchHunk,
} from './patch-types.ts'

const WHITE_SPACE = /\p{White_Space}/u

function trimWhitespace(value: string, leading: boolean): string {
  let start = 0
  let end = value.length
  if (leading) {
    while (start < end && WHITE_SPACE.test(value.charAt(start))) start++
  }
  while (end > start && WHITE_SPACE.test(value.charAt(end - 1))) end--
  return value.slice(start, end)
}

function normalizePunctuation(value: string): string {
  return trimWhitespace(value, true)
    .replace(/[\u2010-\u2015\u2212]/gu, '-')
    .replace(/[\u2018-\u201B]/gu, "'")
    .replace(/[\u201C-\u201F]/gu, '"')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/gu, ' ')
}

const MATCH_PASSES: readonly ((value: string) => string)[] = [
  (value: string) => value,
  (value: string) => trimWhitespace(value, false),
  (value: string) => trimWhitespace(value, true),
  normalizePunctuation,
]

/** NormalizeToLf checks only the tail candidate for EOF, even before the cursor. */
export function seekSequence(
  lines: readonly string[],
  pattern: readonly string[],
  start: number,
  eof: boolean,
): { readonly index: number; readonly pass: MatchPass } | undefined {
  if (pattern.length === 0) return { index: start, pass: 1 }
  if (pattern.length > lines.length) return undefined
  const last = lines.length - pattern.length
  const first = eof ? last : start

  for (let passIndex = 0; passIndex < MATCH_PASSES.length; passIndex++) {
    const normalize = MATCH_PASSES[passIndex] as (value: string) => string
    const pass = (passIndex + 1) as MatchPass
    const expected = pattern.map(normalize)
    for (let index = first; index <= last; index++) {
      if (expected.every((line, offset) => normalize(lines[index + offset] as string) === line)) {
        return { index, pass }
      }
    }
  }
  return undefined
}

function lineBigrams(s: string): Map<string, number> {
  const map = new Map<string, number>()
  for (let i = 0; i < s.length - 1; i++) {
    const bg = s.slice(i, i + 2)
    map.set(bg, (map.get(bg) ?? 0) + 1)
  }
  return map
}

function lineDice(a: string, b: string): number {
  if (a === b) return 1.0
  if (a.length < 2 || b.length < 2) return a === b ? 1.0 : 0.0
  const aBg = lineBigrams(a)
  const bBg = lineBigrams(b)
  let intersection = 0
  for (const [bg, count] of aBg) {
    const bCount = bBg.get(bg) ?? 0
    intersection += Math.min(count, bCount)
  }
  return (2 * intersection) / (a.length - 1 + b.length - 1)
}

function computeClosestMatch(
  original: readonly string[],
  pattern: readonly string[],
): ClosestMatchSnippet | undefined {
  if (original.length === 0 || pattern.length === 0) return undefined
  const normPattern = pattern.map((l) => normalizePunctuation(l))
  let bestScore = -1
  let bestStart = 0

  const windowSize = pattern.length
  const maxStart = original.length - windowSize
  const effectiveMax = Math.max(maxStart, 0)
  const effectiveWindow = maxStart >= 0 ? windowSize : original.length

  for (let i = 0; i <= effectiveMax; i++) {
    let score = 0
    for (let j = 0; j < effectiveWindow; j++) {
      const origLine = original[i + j] as string
      const patLine = normPattern[j] ?? (normPattern[normPattern.length - 1] as string)
      score += lineDice(normalizePunctuation(origLine), patLine)
    }
    const avgScore = score / effectiveWindow
    if (avgScore > bestScore) {
      bestScore = avgScore
      bestStart = i
    }
  }

  const startIdx = Math.max(0, bestStart - 2)
  const endIdx = Math.min(original.length, bestStart + effectiveWindow + 2)
  const snippetLines: string[] = []
  for (let idx = startIdx; idx < endIdx; idx++) {
    snippetLines.push(`L${idx + 1}: ${original[idx]}`)
  }

  return {
    startLine: startIdx + 1,
    endLine: endIdx,
    score: Number(bestScore.toFixed(3)),
    snippet: snippetLines.join('\n'),
  }
}

export function formatNoMatchFailure(filePath: string, failure: HunkApplyFailure): string {
  let msg = `Failed to apply patch to ${filePath}: hunk at line ${failure.hunkLineNumber} failed stage '${failure.stage}'`
  if (failure.orderHint) {
    msg +=
      '\nHint: matching lines appear earlier in the file more than once; put hunks in file order.'
  }
  if (failure.closestMatch) {
    msg += `\nClosest match in file (score ${failure.closestMatch.score}, lines ${failure.closestMatch.startLine}-${failure.closestMatch.endLine}):\n${failure.closestMatch.snippet}`
  }
  msg += '\nIf hunks keep failing, rewrite the whole file with code_patch files:[{path,content}].'
  return msg
}

interface Replacement {
  readonly start: number
  readonly oldLength: number
  readonly newLines: readonly string[]
}

/**
 * Apply parsed hunks to LF-normalized text without I/O or input mutation.
 * All searches use the original text; a failed search returns no partial text.
 * Successful nonempty output ends in LF, including initially unterminated text.
 * @param before - text normalized by the caller; CR characters receive no line-ending handling.
 * @param hunks - ordered hunks from parsePatch; EOF searches follow NormalizeToLf tail semantics.
 * @returns new text or the first unmatched hunk, without throwing for a match failure.
 */
export function applyHunks(before: string, hunks: readonly PatchHunk[]): ApplyHunksResult {
  const original = before.split('\n')
  if (original.at(-1) === '') original.pop()
  const replacements: Replacement[] = []
  const matchedPasses: {
    readonly hunkLineNumber: number
    readonly pass: MatchPass
    readonly startLine: number
  }[] = []
  let lineIndex = 0

  for (const hunk of hunks) {
    if (hunk.context !== undefined) {
      const pattern = [hunk.context]
      const res = seekSequence(original, pattern, lineIndex, false)
      if (res === undefined) {
        const failure: HunkApplyFailure = {
          hunkLineNumber: hunk.lineNumber,
          stage: 'context',
          searchStart: lineIndex,
          pattern,
          ...(original.length <= 20_000
            ? { closestMatch: computeClosestMatch(original, pattern) }
            : {}),
        }
        return { ok: false, failure }
      }
      matchedPasses.push({
        hunkLineNumber: hunk.lineNumber,
        pass: res.pass,
        startLine: res.index + 1,
      })
      lineIndex = res.index + 1
    }

    if (hunk.oldLines.length === 0) {
      const start = original.at(-1) === '' ? original.length - 1 : original.length
      replacements.push({ start, oldLength: 0, newLines: hunk.newLines })
      matchedPasses.push({ hunkLineNumber: hunk.lineNumber, pass: 1, startLine: start + 1 })
      continue
    }

    let pattern = hunk.oldLines
    let newLines = hunk.newLines
    let res = seekSequence(original, pattern, lineIndex, hunk.isEndOfFile)
    if (res === undefined && pattern.at(-1) === '') {
      pattern = pattern.slice(0, -1)
      if (newLines.at(-1) === '') newLines = newLines.slice(0, -1)
      res = seekSequence(original, pattern, lineIndex, hunk.isEndOfFile)
    }
    let orderHint = false
    if (res === undefined && lineIndex > 0 && !hunk.isEndOfFile) {
      const earlier = seekSequence(original, pattern, 0, false)
      if (earlier !== undefined) {
        const second = seekSequence(original, pattern, earlier.index + 1, false)
        const eStart = earlier.index
        const eEnd = eStart + pattern.length
        const overlapsPrev = replacements.some((prev) => {
          const prevEnd = prev.start + Math.max(1, prev.oldLength)
          return !(eEnd <= prev.start || eStart >= prevEnd)
        })
        if (second === undefined && !overlapsPrev) {
          res = earlier
        } else if (second !== undefined) {
          orderHint = true
        }
      }
    }
    if (res === undefined) {
      const failure: HunkApplyFailure = {
        hunkLineNumber: hunk.lineNumber,
        stage: 'oldLines',
        searchStart: lineIndex,
        pattern: [...hunk.oldLines],
        ...(orderHint ? { orderHint: true } : {}),
        ...(original.length <= 20_000
          ? { closestMatch: computeClosestMatch(original, hunk.oldLines) }
          : {}),
      }
      return { ok: false, failure }
    }

    const matchedStart = res.index
    const matchedEnd = matchedStart + pattern.length

    for (const prev of replacements) {
      const prevStart = prev.start
      const prevEnd = prevStart + Math.max(1, prev.oldLength)
      if (!(matchedEnd <= prevStart || matchedStart >= prevEnd)) {
        const failure: HunkApplyFailure = {
          hunkLineNumber: hunk.lineNumber,
          stage: 'oldLines',
          searchStart: lineIndex,
          pattern: [...hunk.oldLines],
          ...(original.length <= 20_000
            ? { closestMatch: computeClosestMatch(original, hunk.oldLines) }
            : {}),
        }
        return { ok: false, failure }
      }
    }

    replacements.push({ start: matchedStart, oldLength: pattern.length, newLines })
    matchedPasses.push({
      hunkLineNumber: hunk.lineNumber,
      pass: res.pass,
      startLine: matchedStart + 1,
    })
    lineIndex = Math.max(lineIndex, matchedEnd)
  }

  replacements.sort((left, right) => left.start - right.start)
  let lines = original
  for (const replacement of replacements.reverse()) {
    lines = [
      ...lines.slice(0, replacement.start),
      ...replacement.newLines,
      ...lines.slice(replacement.start + replacement.oldLength),
    ]
  }
  if (lines.at(-1) !== '') lines.push('')
  return { ok: true, after: lines.join('\n'), matchedPasses }
}
