/**
 * Machine-readable error codes and structured HarnessError for mcph.
 */

export type ErrorCode =
  | 'INVALID_ARGS'
  | 'FS_OUTSIDE_ROOT'
  | 'FS_BAD_PATH'
  | 'FS_SENSITIVE_DENIED'
  | 'FS_NOT_FOUND'
  | 'FS_EXISTS'
  | 'FS_NOT_TEXT'
  | 'FS_NOT_OBSERVED'
  | 'FS_STALE_VERSION'
  | 'FS_BUSY'
  | 'FS_TOO_LARGE'
  | 'PATCH_PARSE'
  | 'PATCH_NO_MATCH'
  | 'PATCH_DUPLICATE_TARGET'
  | 'JOB_NOT_FOUND'
  | 'JOB_LIMIT'
  | 'SPAWN_FAILED'
  | 'CONTAINMENT_FAILED'
  | 'RG_UNAVAILABLE'
  | 'GIT_FAILED'
  | 'BROWSER_NOT_RUNNING'
  | 'BROWSER_PIPE_FAILED'
  | 'BROWSER_PROFILE_LOCKED'
  | 'BROWSER_BLOCKED_URL'
  | 'NAV_TIMEOUT'
  | 'EVAL_ERROR'
  | 'REF_STALE'
  | 'WINDOW_NOT_FOUND'
  | 'E_SECURE_DESKTOP'
  | 'E_UIPI_ELEVATED'
  | 'FOCUS_STOLEN'
  | 'WINDOW_OCCLUDED'
  | 'E_INPUT_PARTIAL'
  | 'IMAGE_TOO_LARGE'
  | 'DESK_DPI_INVALID'
  | 'DESK_TIMEOUT'
  | 'DESK_CRASHED'
  | 'DESK_UNAVAILABLE'
  | 'DESK_PROTOCOL'
  | 'APPROVAL_REQUIRED'
  | 'APPROVAL_DENIED'
  | 'PLAN_MODE_LOCKED'
  | 'AMBIGUOUS_WORKSPACE'
  | 'CALL_INTERRUPTED'
  | 'CALL_CANCELLED'
  | 'TOOL_DISABLED'
  | 'PAUSED'
  | 'INTERNAL'

export interface HarnessErrorOptions {
  readonly cause?: unknown
  readonly hint?: string
  readonly data?: Record<string, unknown>
}

/**
 * Structured application error carrying a stable machine code and optional recovery hint.
 */
export class HarnessError extends Error {
  readonly code: ErrorCode
  readonly hint?: string
  readonly data?: Record<string, unknown>

  constructor(message: string, code: ErrorCode, options?: HarnessErrorOptions) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'HarnessError'
    this.code = code
    this.hint = options?.hint
    this.data = options?.data
  }
}

/**
 * Convert an unknown thrown value into a concise user/model-facing error line.
 */
export function formatHarnessError(err: unknown): string {
  if (err instanceof HarnessError) {
    const hintPart = err.hint ? `\nhint: ${err.hint}` : ''
    return `ERROR ${err.code}: ${err.message}${hintPart}`
  }
  const msg = err instanceof Error ? err.message : String(err)
  return `ERROR INTERNAL: ${msg}`
}
