/**
 * Reads the end of a turn (SPEC 5.3).
 *
 * This is the only file that knows the names of the end fields. They are not
 * in a released core yet, so the payload is `unknown` and each field has a
 * guard. If a name changes, change only this file.
 *
 * Do not use the name of the channel: `turn.aborted` also carries a throw.
 *
 * Known limit: a provider that says `tool_use` and sends no tool call looks
 * the same as a tool that ended the run, so it gives a false `done`.
 *
 * @module lib/end-state
 */

import type { StatusView } from "./types.ts"

/** The result of one turn end. */
export interface TurnEnd {
  /** Always a new object: the machine uses its identity as the result key. */
  readonly view: StatusView
  /** True for a user stop. */
  readonly quick: boolean
  /** A good end of a turn that the program started for its own upkeep. */
  readonly upkeepSuccess: boolean
}

/** The stop reasons that are a clean end of a completed turn. */
const CLEAN_STOPS: ReadonlySet<unknown> = new Set(["end_turn", "stop_sequence", "tool_use"])

/** The stop reasons of a reply that the provider refused or filtered. */
const PROVIDER_STOPS: ReadonlySet<unknown> = new Set(["refusal", "content_filter"])

const neutral = (): StatusView => ({ state: "idle", msg: "Turn ended" })
const failed = (): StatusView => ({ state: "error", msg: "Stopped with an error" })
const unclear = (): StatusView => ({ state: "error", msg: "Ended, check the result" })

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** The view of a `completed` turn. An absent stop reason is not a success. */
function completedView(stopReason: unknown): StatusView {
  if (CLEAN_STOPS.has(stopReason)) return { state: "done", msg: "Finished" }
  if (PROVIDER_STOPS.has(stopReason)) return { state: "error", msg: "Stopped by the provider" }
  return stopReason === undefined ? neutral() : unclear()
}

/** The view of a turn that the user did not stop. */
function endView(end: Record<string, unknown>): StatusView {
  switch (end.outcome) {
    case "completed":
      return completedView(end.stopReason)
    case "truncated":
      return { state: "error", msg: "Stopped before the reply was complete" }
    case "failed":
    case "waiting":
      return failed()
    case undefined:
      // An older core: only `ok` is there, and it does not prove a success.
      return end.ok === false ? failed() : neutral()
    default:
      return unclear()
  }
}

function isUpkeep(source: unknown): boolean {
  return typeof source === "string" && (source === "memory-summary" || source.startsWith("cron:"))
}

/** Read the payload of a turn end. It accepts each value and never throws. */
export function readTurnEnd(payload: unknown): TurnEnd {
  if (!isRecord(payload)) return { view: neutral(), quick: false, upkeepSuccess: false }
  // `aborted` wins over each outcome: a wrap-up is `aborted` and `truncated`.
  if (payload.aborted === true || payload.outcome === "aborted") {
    return { view: { state: "idle", msg: "Ready" }, quick: true, upkeepSuccess: false }
  }
  const view = endView(payload)
  const success = view.state === "done" || (payload.outcome === undefined && payload.ok === true)
  return { view, quick: false, upkeepSuccess: success && isUpkeep(payload.source) }
}
