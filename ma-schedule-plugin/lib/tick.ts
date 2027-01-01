/**
 * One scheduler tick, parameterized over its IO so it's directly testable
 * with a fake clock + in-memory store + capturing emit. The heartbeat slot
 * is a one-line wrapper that supplies `Date.now()` and `ctx.emit`.
 *
 * @module schedule/lib/tick
 */

import { formatStatusRow } from "./footer.ts"
import { due, jitterSecondsFor, pruneOnLoad } from "./scheduler.ts"
import { type CronEntry, scheduleIdentity } from "./store.ts"

/** The slice of {@link CronStore} a tick needs (structural, for fakes). */
export interface TickStore {
  readonly sessionId: string
  load(): CronEntry[]
  replaceAll(entries: CronEntry[]): void
}

/** Inputs to {@link runTick}. */
export interface TickDeps {
  store: TickStore
  /** Fire-and-forget bus emit (the host's prompt-inject port). */
  emit: (channel: string, payload: unknown) => void
  /** Wall clock in ms. The prune and the due checks use it. */
  now: number
  /**
   * The frame time of the host (epoch ms). The status row text uses it.
   * Default: `now`.
   */
  displayNow?: number
  /** Width in cells for this frame, if supplied by the caller. */
  columns?: number
  /** True on the slot's first invocation (resume prune happens once). */
  firstTick: boolean
}

/**
 * Run one tick: prune (first tick only), fire due tasks via `emit`,
 * persist the mutated set, and return the footer status row.
 *
 * @returns The status row string, or `null` when there are no tasks.
 */
export function runTick(deps: TickDeps): string | null {
  const { store, emit, now, firstTick } = deps
  let entries = store.load()

  if (firstTick) {
    const { kept, dropped } = pruneOnLoad(entries, now)
    if (dropped.length > 0) {
      store.replaceAll(kept)
      entries = kept
    }
  }

  const { fire, mutated } = due(entries, now, { jitterSeconds: jitterSecondsFor })
  for (const e of fire) {
    const prompt = { text: e.prompt, source: `cron:${e.id}` }
    if (!e.recurs) {
      emit("prompt.inject", prompt)
      continue
    }
    emit("prompt.inject", {
      ...prompt,
      sessionId: store.sessionId,
      schedule: { ...scheduleIdentity(e), delivery: e.delivery ?? "latest", triggeredAt: now },
    })
  }
  if (mutated !== null) {
    store.replaceAll(mutated)
    entries = mutated
  }

  // The countdown text uses the frame time, so it agrees with the other live
  // rows. The frame time can be up to about 400 ms after `now`. In that gap a
  // task that is due but not fired yet shows as if it fired: a one-shot shows
  // no countdown, and a cron entry shows its next occurrence. The next tick
  // fires it. This lasts 400 ms at most, so the row keeps the frame time.
  return formatStatusRow(entries, deps.displayNow ?? now, deps.columns)
}
