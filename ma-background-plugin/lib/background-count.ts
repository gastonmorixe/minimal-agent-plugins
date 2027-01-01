/**
 * Tells the other plugins how many jobs will start a new turn when they end
 * (`background.didChange`). `ma-terminal-plugin` shows it.
 *
 * The heartbeat sends a `prompt.inject` for each end that it sees, also for a
 * job with a long limit or no limit. But such a job is usually a server or a
 * watcher. With it in the count, the terminal shows `working` for hours and
 * never the result of the turn.
 *
 * @module lib/background-count
 */

import type { BackgroundDidChangePayload } from "@minimal-agent/core/plugin-api/types/plugin"

import { INFINITE_MS } from "./duration.ts"
import { isActive, type JobRecord } from "./types.ts"

/** A job with a longer time limit does not count. */
export const MAX_WAKING_LIMIT_MS = 60 * 60_000

/** The last count that went out. */
let last: { readonly sid: string; readonly waking: number } | undefined

function counts(r: JobRecord): boolean {
  return isActive(r.status) && r.timeoutMs !== INFINITE_MS && r.timeoutMs <= MAX_WAKING_LIMIT_MS
}

/**
 * Emit the count if it changed, and one time at the first call. Call it after
 * the effects of the reconcile pass: the `prompt.inject` of a job must come
 * before the lower count, or the terminal shows the end of the turn between
 * the two.
 */
export function reportBackgroundCount(
  sid: string,
  records: readonly JobRecord[],
  emit: ((channel: string, payload?: unknown) => void) | undefined,
): void {
  if (!emit) return
  const waking = records.filter(counts).length
  if (last?.sid === sid && last.waking === waking) return
  last = { sid, waking }
  const payload: BackgroundDidChangePayload = { sid, source: "background-jobs", waking }
  emit("background.didChange", payload)
}

/** Test seam: forget the last count. */
export function resetBackgroundCountForTests(): void {
  last = undefined
}
