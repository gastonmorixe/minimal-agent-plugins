/**
 * On the real bus, `turn.didEnd` and the end of the work come in the same
 * tick. A handler that waits before `step` lets the second event pass the
 * first one, and the result is lost.
 */

import { afterEach, describe, expect, test } from "bun:test"

import { Bench, type Handler } from "../__fixtures__/bench.ts"
import onTurnEnd from "../handlers/on_turn_end.ts"

const CLEAN = { ok: true, outcome: "completed", stopReason: "end_turn" }

let bench: Bench
afterEach(() => bench.close())

/** Start, then end the turn and the work in one tick. Gives the last status. */
async function lastStatus(
  channel: string,
  payload: unknown,
  handlers?: Record<string, Handler>,
): Promise<string | undefined> {
  bench = new Bench({ handlers })
  bench.attach({ status: "?" })
  await bench.start()
  await bench.finish(payload, channel)
  bench.clock.advance(2_000)
  return bench.status
}

describe("a turn end and the end of the work in the same tick", () => {
  test("a clean end shows", async () => {
    expect(await lastStatus("turn.didEnd", CLEAN)).toBe("done: Finished")
  })

  test("a throw on turn.aborted shows as an error", async () => {
    expect(await lastStatus("turn.aborted", { ok: false, error: "x" })).toBe(
      "error: Stopped with an error",
    )
  })

  test("a user stop shows as ready", async () => {
    expect(await lastStatus("turn.aborted", { ok: false, aborted: true })).toBe("idle: Ready")
  })

  test("a present core with no outcome shows a neutral end", async () => {
    expect(await lastStatus("turn.didEnd", { ok: true })).toBe("idle: Turn ended")
  })

  test("proof: a handler that waits before `step` loses the result", async () => {
    const waits: Handler = async (payload) => {
      await null
      onTurnEnd(payload)
    }
    expect(await lastStatus("turn.didEnd", CLEAN, { "turn.didEnd": waits })).toBe("idle: Ready")
  })
})

test("an end, a start, an end and a start in one tick show no gap", async () => {
  bench = new Bench()
  bench.attach({ status: "?" }).clear()
  const work = (state: string, workId: number): [string, unknown] => [
    "work.didChange",
    { sid: "s", state, workId },
  ]
  await bench.emit(
    work("active", 1),
    ["turn.didEnd", CLEAN],
    work("idle", 1),
    work("active", 2),
    ["turn.didEnd", { ok: false, outcome: "failed" }],
    work("idle", 2),
  )
  expect(bench.statuses).toEqual(["working: Working"])
  bench.clock.advance(2_000)
  expect(bench.statuses).toEqual(["working: Working", "error: Stopped with an error"])
})
