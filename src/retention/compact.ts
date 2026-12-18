/**
 * Zero-dependency exec output compactor (model view only; spill files stay raw).
 */

const PRESERVE_LINE_RE =
  /\b(error|fail|failed|failing|warn|warning|panic|traceback|exception|assert|fatal|enoent|eacces|typeerror|syntaxerror|referenceerror)\b|✖|not ok\b|^\s+at\s+/i

const FAILURE_SUMMARY_RE = /✖|\bnot ok\b|\bFAILED\b|\bFAIL\b|\bfailing\b/

const PASSING_TEST_LINE_RE = /^\s*(?:✔|ok \d+|✓\s)|\bPASSED\b/

export interface CompactionResult {
  readonly text: string
  readonly rawBytes: number
  readonly compactedBytes: number
  readonly changed: boolean
}

/**
 * Collapses consecutive duplicate non-error lines and (only when failures are present)
 * passing test lines from node:test, pytest, or jest/vitest.
 */
export function compactExecOutput(text: string): CompactionResult {
  const rawBytes = Buffer.byteLength(text, 'utf8')
  if (!text) {
    return { text, rawBytes: 0, compactedBytes: 0, changed: false }
  }

  const lines = text.split('\n')
  const deduped: string[] = []
  let prevLine: string | undefined
  let repeatCount = 0

  const flushRepeats = (): void => {
    if (repeatCount > 0) {
      deduped.push(`[repeated ${repeatCount} more time${repeatCount === 1 ? '' : 's'}]`)
      repeatCount = 0
    }
  }

  for (const line of lines) {
    if (
      prevLine !== undefined &&
      line === prevLine &&
      line.trim().length >= 3 &&
      !PRESERVE_LINE_RE.test(line)
    ) {
      repeatCount++
    } else {
      flushRepeats()
      deduped.push(line)
      prevLine = line
    }
  }
  flushRepeats()

  const hasFailures = FAILURE_SUMMARY_RE.test(text)
  const finalLines: string[] = []
  if (hasFailures) {
    let passCollapsed = 0
    const flushPassing = (): void => {
      if (passCollapsed > 0) {
        finalLines.push(
          `[${passCollapsed} passing test line${passCollapsed === 1 ? '' : 's'} collapsed; see spill for full output]`,
        )
        passCollapsed = 0
      }
    }
    for (const line of deduped) {
      if (PASSING_TEST_LINE_RE.test(line) && !PRESERVE_LINE_RE.test(line)) {
        passCollapsed++
      } else {
        flushPassing()
        finalLines.push(line)
      }
    }
    flushPassing()
  } else {
    finalLines.push(...deduped)
  }

  const out = finalLines.join('\n')
  const compactedBytes = Buffer.byteLength(out, 'utf8')
  if (compactedBytes >= rawBytes) {
    return { text, rawBytes, compactedBytes: rawBytes, changed: false }
  }
  return { text: out, rawBytes, compactedBytes, changed: out !== text }
}
