/**
 * Fused tool signals for abortion propagation.
 * @module mcph/tools/signals
 */

export interface FusedToolSignal {
  readonly signal: AbortSignal
  readonly dispose: () => void
}

/**
 * Fuse caller and wrapper cancellation without nesting `AbortSignal.any`.
 */
export function fuseToolSignals(caller: AbortSignal, wrapper: AbortSignal): FusedToolSignal {
  if (caller === wrapper) return { signal: caller, dispose() {} }

  const controller = new AbortController()
  let listening = false
  const dispose = (): void => {
    if (!listening) return
    listening = false
    caller.removeEventListener('abort', abortFromCaller)
    wrapper.removeEventListener('abort', abortFromWrapper)
  }
  const abortFrom = (source: AbortSignal): void => {
    const reason: unknown = source.reason
    controller.abort(reason)
    dispose()
  }
  const abortFromCaller = (): void => {
    abortFrom(caller)
  }
  const abortFromWrapper = (): void => {
    abortFrom(wrapper)
  }

  if (wrapper.aborted) {
    abortFromWrapper()
  } else if (caller.aborted) {
    abortFromCaller()
  } else {
    listening = true
    caller.addEventListener('abort', abortFromCaller, { once: true })
    wrapper.addEventListener('abort', abortFromWrapper, { once: true })
  }
  return { signal: controller.signal, dispose }
}
