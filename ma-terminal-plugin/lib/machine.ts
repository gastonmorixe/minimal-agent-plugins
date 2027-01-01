/**
 * The state machine of the terminal status (SPEC 5.1 and 5.2).
 *
 * `step` takes the facts, one event and the time, and gives the new facts.
 * `view` gives the status to show. Both are pure. An event that changes
 * nothing gives the same facts object.
 *
 * The caller must call `step` synchronously for each event, and must send a
 * `tick` at `holdUntil`. An event of a bus that waits before `step` can pass
 * the turn end, and the result is then lost.
 *
 * @module lib/machine
 */

import { readTurnEnd } from "./end-state.ts"
import type { Facts, MachineEvent, StatusView } from "./types.ts"

/** The hold after work with no result, or after a user stop. */
export const QUICK_HOLD_MS = 250

/** The hold after a result. It covers one background heartbeat of a second. */
export const RESULT_HOLD_MS = 1_500

const READY: StatusView = Object.freeze({ state: "idle", msg: "Ready" })
const WORKING: StatusView = Object.freeze({ state: "working", msg: "Working" })

/** The facts at connect: nothing runs, and the status is `Ready`. */
export function initialFacts(): Facts {
  return {
    workId: null,
    submitted: false,
    waits: new Map(),
    waking: new Map(),
    pending: null,
    resting: READY,
    holdUntil: null,
  }
}

/** The number of background items that will start a new turn. */
function wakingCount(facts: Facts): number {
  let sum = 0
  for (const count of facts.waking.values()) sum += count
  return sum
}

function startWork(facts: Facts, workId: number): Facts {
  // A new id means that the end of the old work was lost. Its waits are gone.
  const waits = facts.workId === workId ? facts.waits : new Map<string, string>()
  return { ...facts, workId, waits, submitted: false, holdUntil: null }
}

function endWork(facts: Facts, workId: number, now: number): Facts {
  if (facts.workId !== workId) return facts
  const quick = facts.pending === null || facts.pending.quick
  const holdUntil = now + (quick ? QUICK_HOLD_MS : RESULT_HOLD_MS)
  return { ...facts, workId: null, waits: new Map(), holdUntil }
}

function openWait(facts: Facts, waitId: string, kind: string): Facts {
  if (facts.workId === null || facts.waits.get(waitId) === kind) return facts
  return { ...facts, waits: new Map(facts.waits).set(waitId, kind) }
}

function closeWait(facts: Facts, waitId: string): Facts {
  if (!facts.waits.has(waitId)) return facts
  const waits = new Map(facts.waits)
  waits.delete(waitId)
  return { ...facts, waits }
}

function setBackground(facts: Facts, source: string, count: number, now: number): Facts {
  // A count that is not a number tells nothing. Keep the last good one.
  if (!Number.isFinite(count)) return facts
  const next = Math.max(0, Math.trunc(count))
  if (next === (facts.waking.get(source) ?? 0)) return facts
  const waking = new Map(facts.waking)
  if (next === 0) waking.delete(source)
  else waking.set(source, next)
  const stored = { ...facts, waking }
  const resting = facts.workId === null && facts.holdUntil === null
  // The last item ended and normally starts a new turn. Hold, to show no gap.
  return wakingCount(stored) === 0 && resting && facts.resting.state !== "error"
    ? { ...stored, holdUntil: now + RESULT_HOLD_MS }
    : stored
}

function endTurn(facts: Facts, payload: unknown): Facts {
  if (facts.workId === null) return facts
  const end = readTurnEnd(payload)
  // Upkeep must not hide a result that the user did not see. But a line that
  // the user submitted can join this turn, and then the end is theirs.
  if (end.upkeepSuccess && !facts.submitted) return facts
  return { ...facts, pending: { view: end.view, quick: end.quick } }
}

/** The user saw the result: a `done` or an `error` goes away. */
function seen(facts: Facts): Facts {
  const { state } = facts.resting
  return state === "done" || state === "error" ? { ...facts, resting: READY } : facts
}

function submit(facts: Facts): Facts {
  const next = seen(facts)
  if (next.workId !== null) return next.submitted ? next : { ...next, submitted: true }
  return next.holdUntil === null && next.pending !== null ? { ...next, pending: null } : next
}

function tick(facts: Facts, now: number): Facts {
  if (facts.holdUntil === null || now < facts.holdUntil) return facts
  const { pending } = facts
  if (pending === null) return { ...facts, holdUntil: null }
  // No success while background work runs. An error shows at once.
  if (pending.view.state !== "error" && wakingCount(facts) > 0) {
    return { ...facts, holdUntil: null, resting: READY }
  }
  return { ...facts, holdUntil: null, resting: pending.view, pending: null }
}

/** Apply one event. `now` is in ms, from a clock that does not go back. */
export function step(facts: Facts, event: MachineEvent, now: number): Facts {
  switch (event.type) {
    case "work":
      return event.state === "active"
        ? startWork(facts, event.workId)
        : endWork(facts, event.workId, now)
    case "wait":
      return event.state === "open"
        ? openWait(facts, event.waitId, event.kind)
        : closeWait(facts, event.waitId)
    case "background":
      return setBackground(facts, event.source, event.waking, now)
    case "turnEnd":
      return endTurn(facts, event.payload)
    case "edit":
      return seen(facts)
    case "submit":
      return submit(facts)
    case "tick":
      return tick(facts, now)
  }
}

function blockedView(kind: string): StatusView {
  switch (kind) {
    case "question":
      return { state: "blocked", kind, msg: "Needs your answer" }
    case "permission":
      return { state: "blocked", kind, msg: "Needs your approval" }
    case "auth":
      return { state: "blocked", kind, msg: "Needs you to log in" }
    default:
      return { state: "blocked", msg: "Needs you" }
  }
}

/** The status to show for these facts. The first wait gives the text. */
export function view(facts: Facts): StatusView {
  if (facts.workId !== null) {
    const [firstWait] = facts.waits.values()
    return firstWait === undefined ? WORKING : blockedView(firstWait)
  }
  if (facts.holdUntil !== null) return WORKING
  if (facts.resting.state === "error") return facts.resting
  const count = wakingCount(facts)
  if (count === 0) return facts.resting
  const tasks = count === 1 ? "task" : "tasks"
  return { state: "working", msg: `Waiting for ${count} background ${tasks}` }
}
