/** Serializable patch syntax and text-application results; paths remain unresolved. */

/** One contiguous update. */
export interface PatchHunk {
  /** One-based input line containing the marker or first implicit hunk line. */
  readonly lineNumber: number
  /** Text following `@@ `, used as a search anchor by the text matcher. */
  readonly context?: string
  /** Context and removed lines, without patch prefixes or line endings. */
  readonly oldLines: readonly string[]
  /** Context and added lines, without patch prefixes or line endings. */
  readonly newLines: readonly string[]
  /** Whether `*** End of File` follows this hunk. */
  isEndOfFile: boolean
}

/** Ordered file operation; a move is an update with a destination path. */
export type PatchOperation =
  | {
      readonly kind: 'add'
      readonly path: string
      readonly lineNumber: number
      /** Added lines joined with LF, including a final LF for every added line. */
      readonly content: string
    }
  | {
      readonly kind: 'delete'
      readonly path: string
      readonly lineNumber: number
    }
  | {
      readonly kind: 'update'
      readonly path: string
      readonly lineNumber: number
      moveTo?: string
      readonly hunks: PatchHunk[]
    }

export type MatchPass = 1 | 2 | 3 | 4

export interface AppliedHunkInfo {
  readonly hunkLineNumber: number
  readonly pass: MatchPass
  readonly startLine: number
}

export interface ClosestMatchSnippet {
  readonly startLine: number
  readonly endLine: number
  readonly score: number
  readonly snippet: string
}

/** The first hunk whose anchor or old lines could not be located in the original text. */
export interface HunkApplyFailure {
  /** One-based line of the failing hunk in the patch input. */
  readonly hunkLineNumber: number
  /** The failed anchor or old-content search. */
  readonly stage: 'context' | 'oldLines'
  /** Zero-based sequential search cursor; EOF searches override it with the tail candidate. */
  readonly searchStart: number
  /** Original anchor or old lines, including any trailing empty line retried without its sentinel. */
  readonly pattern: readonly string[]
  readonly closestMatch?: ClosestMatchSnippet
  readonly orderHint?: boolean
}

/** Complete new text or a match failure; failures contain no partially updated text. */
export type ApplyHunksResult =
  | {
      readonly ok: true
      readonly after: string
      readonly matchedPasses: readonly AppliedHunkInfo[]
    }
  | {
      readonly ok: false
      readonly failure: HunkApplyFailure
    }
