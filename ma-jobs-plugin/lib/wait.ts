/**
 * Wait for a job to end (PROPOSAL 8, `JobWait`). The wait checks the record
 * of the store, because the record is the one truth: the live handle can end
 * a moment before the service settles the record.
 *
 * @module lib/wait
 */

import { isTerminal, type JobRecord } from "./model.ts"
import type { JobsRuntime } from "./runtime.ts"

/** How a wait ended. */
export type WaitOutcome =
  | { readonly kind: "ended"; readonly record: JobRecord }
  | { readonly kind: "timeout"; readonly record: JobRecord }
  | { readonly kind: "aborted"; readonly record: JobRecord }
  | { readonly kind: "unknown" }

/** Options of {@link waitForEnd}. */
export interface WaitOptions {
  /** The longest wait in ms. `0` checks once. */
  readonly timeoutMs: number
  /** An abort ends the wait at once. The job goes on. */
  readonly signal?: AbortSignal
  /** The ms between two checks. Default: the runtime value. */
  readonly pollMs?: number
}

/**
 * Wait until the job is terminal, the time is over, or the signal aborts.
 * The result never rejects. A job that already ended gives `ended` at once.
 */
export function waitForEnd(rt: JobsRuntime, id: string, opts: WaitOptions): Promise<WaitOutcome> {
  const pollMs = Math.max(1, opts.pollMs ?? rt.pollMs)
  const signal = opts.signal
  return new Promise<WaitOutcome>((resolve) => {
    let poll: ReturnType<typeof setTimeout> | undefined
    let limit: ReturnType<typeof setTimeout> | undefined
    let last: JobRecord | undefined
    let finished = false
    const finish = (o: WaitOutcome): void => {
      if (finished) return
      finished = true
      if (poll) clearTimeout(poll)
      if (limit) clearTimeout(limit)
      signal?.removeEventListener("abort", onAbort)
      resolve(o)
    }
    const onAbort = (): void => {
      if (last) finish({ kind: "aborted", record: last })
      else finish({ kind: "unknown" })
    }
    const check = (): void => {
      if (finished) return
      if (poll) clearTimeout(poll)
      poll = undefined
      try {
        rt.refresh?.()
      } catch {
        // A failed refresh must not end the wait. The next check tries again.
      }
      const r = rt.service.store.get(id)
      if (!r) return finish({ kind: "unknown" })
      last = r
      if (isTerminal(r.state)) return finish({ kind: "ended", record: r })
      if (signal?.aborted) return finish({ kind: "aborted", record: r })
      poll = setTimeout(check, pollMs)
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    check()
    if (finished) return
    if (opts.timeoutMs <= 0) return finish({ kind: "timeout", record: last as JobRecord })
    limit = setTimeout(() => finish({ kind: "timeout", record: last as JobRecord }), opts.timeoutMs)
    // A live handle that settles wakes the wait at once.
    void rt.registry.get(id)?.settled?.then(check, check)
  })
}
