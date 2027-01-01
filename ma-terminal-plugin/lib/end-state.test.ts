import { describe, expect, test } from "bun:test"

import { readTurnEnd } from "./end-state.ts"

const NEUTRAL = ["idle", "Turn ended"] as const
const STOPPED = ["error", "Stopped with an error"] as const
const UNCLEAR = ["error", "Ended, check the result"] as const
const PROVIDER = ["error", "Stopped by the provider"] as const
const CUT = ["error", "Stopped before the reply was complete"] as const
const DONE = ["done", "Finished"] as const
const READY = ["idle", "Ready"] as const

const good = { ok: true, outcome: "completed" }

/** Each row of SPEC 5.3: name, payload, view, quick. */
const ROWS: [string, unknown, readonly [string, string], boolean][] = [
  ["aborted: true, no outcome", { ok: false, aborted: true }, READY, true],
  ["aborted: true, truncated", { ok: false, aborted: true, outcome: "truncated" }, READY, true],
  ["aborted: true, failed", { ok: false, aborted: true, outcome: "failed" }, READY, true],
  ["aborted: true, completed", { ...good, aborted: true, stopReason: "end_turn" }, READY, true],
  ["outcome aborted", { ok: false, outcome: "aborted" }, READY, true],
  ["completed, end_turn", { ...good, stopReason: "end_turn" }, DONE, false],
  ["completed, stop_sequence", { ...good, stopReason: "stop_sequence" }, DONE, false],
  ["completed, tool_use", { ...good, stopReason: "tool_use" }, DONE, false],
  ["completed, refusal", { ...good, stopReason: "refusal" }, PROVIDER, false],
  ["completed, content_filter", { ...good, stopReason: "content_filter" }, PROVIDER, false],
  ["completed, stopReason absent", good, NEUTRAL, false],
  ["completed, stopReason error", { ...good, stopReason: "error" }, UNCLEAR, false],
  ["completed, stopReason null", { ...good, stopReason: null }, UNCLEAR, false],
  ["completed, stopReason not known", { ...good, stopReason: "new_reason" }, UNCLEAR, false],
  ["completed, stopReason not text", { ...good, stopReason: ["end_turn"] }, UNCLEAR, false],
  ["truncated", { ok: true, outcome: "truncated", truncatedReason: "max_tokens" }, CUT, false],
  [
    "truncated with a clean stopReason",
    { ok: true, outcome: "truncated", stopReason: "end_turn" },
    CUT,
    false,
  ],
  ["failed", { ok: false, outcome: "failed" }, STOPPED, false],
  ["waiting", { ok: false, outcome: "waiting" }, STOPPED, false],
  ["outcome not known", { ok: true, outcome: "paused", stopReason: "end_turn" }, UNCLEAR, false],
  ["outcome null", { ok: true, outcome: null }, UNCLEAR, false],
  ["outcome of an object key", { ok: true, outcome: "constructor" }, UNCLEAR, false],
  ["no outcome, ok: true", { ok: true }, NEUTRAL, false],
  ["no outcome, ok: true, end_turn", { ok: true, stopReason: "end_turn" }, NEUTRAL, false],
  ["no outcome, ok: false", { ok: false }, STOPPED, false],
  ["a throw: ok: false, aborted: false", { ok: false, aborted: false }, STOPPED, false],
  ["aborted is not a boolean", { ok: false, aborted: "true" }, STOPPED, false],
  ["undefined", undefined, NEUTRAL, false],
  ["null", null, NEUTRAL, false],
  ["a text", "completed", NEUTRAL, false],
  ["a number", 1, NEUTRAL, false],
  ["an array", [], NEUTRAL, false],
  ["no ok", {}, NEUTRAL, false],
  ["ok is not a boolean", { ok: 0 }, NEUTRAL, false],
]

describe("turn end table (SPEC 5.3)", () => {
  test.each(ROWS)("%s", (_name, payload, [state, msg], quick) => {
    const end = readTurnEnd(payload)
    expect(end.view).toEqual({ state: state as never, msg })
    expect(end.quick).toBe(quick)
  })

  test("each call gives a new view object, because its identity is the result key", () => {
    for (const [, payload] of ROWS) {
      expect(readTurnEnd(payload).view).not.toBe(readTurnEnd(payload).view)
    }
  })
})

describe("upkeep success (SPEC 5.2)", () => {
  const clean = { ...good, stopReason: "end_turn" }
  const ROWS_UPKEEP: [string, unknown, boolean][] = [
    ["cron, clean", { ...clean, source: "cron:abc" }, true],
    ["memory-summary, clean", { ...clean, source: "memory-summary" }, true],
    ["cron, older core", { ok: true, source: "cron:abc" }, true],
    ["memory-summary, older core", { ok: true, source: "memory-summary" }, true],
    ["cron, completed with no stopReason", { ...good, source: "cron:abc" }, false],
    ["cron, refusal", { ...good, stopReason: "refusal", source: "cron:abc" }, false],
    ["cron, truncated", { ok: true, outcome: "truncated", source: "cron:abc" }, false],
    ["cron, failed", { ok: false, outcome: "failed", source: "cron:abc" }, false],
    ["cron, older core, failed", { ok: false, source: "cron:abc" }, false],
    ["cron, no ok", { source: "cron:abc" }, false],
    ["cron, user stop", { ok: true, aborted: true, source: "cron:abc" }, false],
    ["intercom", { ...clean, source: "intercom" }, false],
    ["cron with no colon", { ...clean, source: "cron" }, false],
    ["memory-summary with more text", { ...clean, source: "memory-summary-2" }, false],
    ["no source", clean, false],
    ["source is not text", { ...clean, source: 1 }, false],
  ]

  test.each(ROWS_UPKEEP)("%s", (_name, payload, expected) => {
    expect(readTurnEnd(payload).upkeepSuccess).toBe(expected)
  })
})
