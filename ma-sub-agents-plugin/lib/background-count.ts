/**
 * Tells the other plugins how many sub-agents will start a new turn of the lead
 * when they end (`background.didChange`). `ma-terminal-plugin` shows it.
 *
 * Each sub-agent that is queued or running counts: the supervisor sends a
 * `prompt.inject` for each end that it sees. A sub-agent that the lead stopped
 * sends none, and its record is then not active.
 *
 * @module sub-agents/lib/background-count
 */

import type { BackgroundDidChangePayload } from "@minimal-agent/core/plugin-api/types/plugin"

import { isActive, type SubagentRecord } from "./types.ts"

/** The last count that went out. */
let last: { readonly sid: string; readonly waking: number } | undefined

/**
 * Emit the count if it changed, and one time at the first call. Call it after
 * the supervisor pass: the `prompt.inject` of a sub-agent must come before the
 * lower count, or the terminal shows the end of the turn between the two.
 */
export function reportBackgroundCount(
  sid: string,
  records: readonly SubagentRecord[],
  emit: ((channel: string, payload?: unknown) => void) | undefined,
): void {
  if (!emit) return
  const waking = records.filter((r) => isActive(r.status)).length
  if (last?.sid === sid && last.waking === waking) return
  last = { sid, waking }
  const payload: BackgroundDidChangePayload = { sid, source: "sub-agents", waking }
  emit("background.didChange", payload)
}

/** Test seam: forget the last count. */
export function resetBackgroundCountForTests(): void {
  last = undefined
}
