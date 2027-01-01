import { describe, expect, test } from "bun:test"

import { initialFacts, QUICK_HOLD_MS, RESULT_HOLD_MS, step, view } from "./machine.ts"
import type { Facts, MachineEvent, StatusView } from "./types.ts"

const CLEAN = { ok: true, outcome: "completed", stopReason: "end_turn" }
const FAILED = { ok: false, outcome: "failed" }
const STOPPED = { ok: false, aborted: true }

const READY: StatusView = { state: "idle", msg: "Ready" }
const WORKING: StatusView = { state: "working", msg: "Working" }
const DONE: StatusView = { state: "done", msg: "Finished" }
const ERROR: StatusView = { state: "error", msg: "Stopped with an error" }

/** Drives the machine as the runtime does: it sends a tick at the end of each hold. */
class Driver {
  facts: Facts = initialFacts()
  now = 0
  private lastWork = 0

  send(event: MachineEvent): this {
    this.facts = step(this.facts, event, this.now)
    return this
  }
  start(): this {
    this.lastWork += 1
    return this.send({ type: "work", state: "active", workId: this.lastWork })
  }
  stop(workId = this.lastWork): this {
    return this.send({ type: "work", state: "idle", workId })
  }
  end(payload: unknown): this {
    return this.send({ type: "turnEnd", payload })
  }
  turn(payload: unknown): this {
    return this.start().end(payload).stop()
  }
  open(waitId: string, kind = "question"): this {
    return this.send({ type: "wait", state: "open", waitId, kind })
  }
  close(waitId: string): this {
    return this.send({ type: "wait", state: "closed", waitId, kind: "question" })
  }
  background(waking: number, source = "sub-agents"): this {
    return this.send({ type: "background", source, waking })
  }
  submit(): this {
    return this.send({ type: "submit" })
  }
  edit(): this {
    return this.send({ type: "edit" })
  }
  wait(ms = 2_000): this {
    const until = this.now + ms
    while (this.facts.holdUntil !== null && this.facts.holdUntil <= until) {
      this.now = this.facts.holdUntil
      this.send({ type: "tick" })
    }
    this.now = until
    return this
  }
  get shown(): StatusView {
    return view(this.facts)
  }
}

const driver = (): Driver => new Driver()

/** Check that the event changes nothing: the same object comes back. */
function expectNoChange(d: Driver, act: (d: Driver) => void): void {
  const before = d.facts
  act(d)
  expect(d.facts).toBe(before)
}

describe("transitions (SPEC 5.2)", () => {
  test("connect: Ready", () => {
    expect(driver().shown).toEqual(READY)
    expect(driver().facts.holdUntil).toBeNull()
  })

  test("work active: working at once, and pending and resting stay the same objects", () => {
    const d = driver().turn(CLEAN).wait().turn(FAILED)
    const { pending, resting } = d.facts
    d.start()
    expect(d.shown).toEqual(WORKING)
    expect(d.facts.holdUntil).toBeNull()
    expect(d.facts.submitted).toBe(false)
    expect(d.facts.pending).toBe(pending)
    expect(d.facts.resting).toBe(resting)
  })

  test("silence during work: no change, also after an hour of ticks", () => {
    const d = driver().start()
    expectNoChange(d, () => {
      for (let i = 0; i < 720; i += 1) {
        d.now += 5_000
        d.send({ type: "tick" })
      }
    })
    expect(d.shown).toEqual(WORKING)
  })

  test("wait open during work: blocked", () => {
    expect(driver().start().open("a").shown.state).toBe("blocked")
  })

  test("wait open with no work: no change, also during a hold", () => {
    expectNoChange(driver(), (d) => d.open("a"))
    expectNoChange(driver().turn(CLEAN), (d) => d.open("a"))
  })

  test("wait closed: working after the last one only", () => {
    const d = driver().start().open("a").open("b", "auth")
    expect(d.close("a").shown).toEqual({
      state: "blocked",
      kind: "auth",
      msg: "Needs you to log in",
    })
    expect(d.close("b").shown).toEqual(WORKING)
  })

  test("wait closed with an id that is not known: no change", () => {
    expectNoChange(driver().start().open("a"), (d) => d.close("old"))
  })

  test("turn end during work: stored, and nothing shows yet", () => {
    const d = driver().start().end(CLEAN)
    expect(d.facts.pending).toEqual({ view: DONE, quick: false })
    expect(d.shown).toEqual(WORKING)
  })

  test("a second turn end replaces the first one", () => {
    expect(driver().start().end(FAILED).end(CLEAN).stop().wait().shown).toEqual(DONE)
  })

  test("upkeep success with no submit: no change", () => {
    expectNoChange(driver().start(), (d) => d.end({ ...CLEAN, source: "cron:a" }))
  })

  test("upkeep success after a submit: stored", () => {
    const d = driver()
      .start()
      .submit()
      .end({ ...CLEAN, source: "cron:a" })
    expect(d.facts.pending?.view).toEqual(DONE)
  })

  test("bad end of upkeep: shows", () => {
    expect(
      driver()
        .turn({ ...FAILED, source: "cron:a" })
        .wait().shown,
    ).toEqual(ERROR)
  })

  test("turn end with no work: no change", () => {
    expectNoChange(driver(), (d) => d.end(CLEAN))
    expectNoChange(driver().turn(FAILED), (d) => d.end(CLEAN))
  })

  const HOLDS: [string, unknown, number][] = [
    ["no turn end", null, QUICK_HOLD_MS],
    ["a user stop", STOPPED, QUICK_HOLD_MS],
    ["a clean end", CLEAN, RESULT_HOLD_MS],
    ["an error", FAILED, RESULT_HOLD_MS],
    ["a neutral end", { ok: true }, RESULT_HOLD_MS],
  ]
  test.each(HOLDS)("work idle after %s: the hold shows working", (_name, payload, hold) => {
    const d = driver().start().open("a")
    if (payload !== null) d.end(payload)
    d.now = 10_000
    d.stop()
    expect(d.facts.workId).toBeNull()
    expect(d.facts.waits.size).toBe(0)
    expect(d.facts.holdUntil).toBe(10_000 + hold)
    expect(d.wait(hold - 1).shown).toEqual(WORKING)
    expect(d.wait(1).shown.state).not.toBe("working")
  })

  test("the hold times are 250 ms and 1,500 ms", () => {
    expect([QUICK_HOLD_MS, RESULT_HOLD_MS]).toEqual([250, 1_500])
  })

  test("work idle with a different id: no change", () => {
    expectNoChange(driver().start().start(), (d) => d.stop(1))
    expectNoChange(driver().turn(CLEAN), (d) => d.stop())
  })

  test("tick before the end of the hold: no change", () => {
    const d = driver().turn(CLEAN)
    d.now = RESULT_HOLD_MS - 1
    expectNoChange(d, () => d.send({ type: "tick" }))
  })

  test("hold over, error: commit the same object, also with background work", () => {
    const d = driver().start().background(2).end(FAILED).stop()
    const ended = d.facts.pending?.view
    d.wait()
    expect(d.shown).toEqual(ERROR)
    expect(d.facts.resting).toBe(ended as StatusView)
    expect(d.facts.pending).toBeNull()
  })

  test("hold over, no error, background 0: commit the same object", () => {
    const d = driver().turn(CLEAN)
    const ended = d.facts.pending?.view
    d.wait()
    expect(d.facts.resting).toBe(ended as StatusView)
    expect(d.facts.pending).toBeNull()
    expect(driver().turn({ ok: true }).wait().shown).toEqual({ state: "idle", msg: "Turn ended" })
  })

  test("hold over, no error, background more than 0: keep the end, show the count", () => {
    const d = driver().turn(FAILED).wait().start().background(1).end(CLEAN).stop().wait()
    expect(d.shown).toEqual({ state: "working", msg: "Waiting for 1 background task" })
    expect(d.facts.pending?.view).toEqual(DONE)
    expect(d.facts.resting).toEqual(READY)
  })

  test("hold over, no pending: resting stays, or the count shows", () => {
    const d = driver().turn(CLEAN).wait()
    const { resting } = d.facts
    expect(d.start().stop().wait().facts.resting).toBe(resting)
    expect(d.shown).toEqual(DONE)
    expect(d.start().background(3).stop().wait().shown).toEqual({
      state: "working",
      msg: "Waiting for 3 background tasks",
    })
  })

  test("background changes to 0 at rest: hold 1,500 ms, then commit", () => {
    const d = driver().start().background(1).end(CLEAN).stop().wait().background(0)
    expect(d.facts.holdUntil).toBe(d.now + RESULT_HOLD_MS)
    expect(d.wait(RESULT_HOLD_MS - 1).shown).toEqual(WORKING)
    expect(d.wait(1).shown).toEqual(DONE)
  })

  test("background changes to 0 during work, a hold or an error: no new hold", () => {
    expect(driver().start().background(1).background(0).facts.holdUntil).toBeNull()
    const held = driver().start().background(1).end(CLEAN).stop()
    const { holdUntil } = held.facts
    held.now += 100
    expect(held.background(0).facts.holdUntil).toBe(holdUntil)
    const failed = driver().start().background(1).end(FAILED).stop().wait().background(0)
    expect(failed.facts.holdUntil).toBeNull()
    expect(failed.shown).toEqual(ERROR)
  })

  test("background changes of more sources: the text shows the sum", () => {
    const d = driver().background(2, "a").background(1, "b")
    expect(d.shown.msg).toBe("Waiting for 3 background tasks")
    expect(d.background(0, "a").shown.msg).toBe("Waiting for 1 background task")
    expect(d.facts.holdUntil).toBeNull()
  })

  test("background with an equal or bad count: no change", () => {
    const d = driver().background(2)
    for (const count of [2, 2.9, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectNoChange(d, () => d.background(count))
    }
    expectNoChange(driver(), (e) => e.background(-3))
  })

  test.each(["edit", "submit"] as const)("%s at rest: done and error become Ready", (type) => {
    expect(driver().turn(CLEAN).wait().send({ type }).shown).toEqual(READY)
    expect(driver().turn(FAILED).wait().send({ type }).shown).toEqual(READY)
  })

  test("edit or submit after an error: the background count shows", () => {
    const d = driver().start().background(1).end(FAILED).stop().wait()
    expect(d.edit().shown.msg).toBe("Waiting for 1 background task")
  })

  test("edit during work: only the old result goes away", () => {
    const d = driver().turn(CLEAN).wait().start().end(FAILED).edit()
    expect(d.facts.resting).toEqual(READY)
    expect(d.shown).toEqual(WORKING)
    expect(d.stop().wait().shown).toEqual(ERROR)
  })

  test("edit never changes the pending end", () => {
    const d = driver().turn(FAILED)
    expectNoChange(d, () => d.edit())
    expect(d.wait().shown).toEqual(ERROR)
  })

  test("submit with no work and no hold: the pending end goes away", () => {
    const d = driver().start().background(1).end(CLEAN).stop().wait().submit()
    expect(d.facts.pending).toBeNull()
    expect(d.background(0).wait().shown).toEqual(READY)
  })

  test("submit during a hold: the pending end stays", () => {
    expect(driver().turn(CLEAN).submit().wait().shown).toEqual(DONE)
  })

  test("submit during work: submitted, and the next work clears it", () => {
    const d = driver().start().submit()
    expect(d.facts.submitted).toBe(true)
    expect(d.shown).toEqual(WORKING)
    expectNoChange(d, () => d.submit())
    expect(d.start().facts.submitted).toBe(false)
  })

  test("edit and submit with nothing to change: no change", () => {
    expectNoChange(driver(), (d) => d.edit().submit())
  })

  test("a new work id while the old one is open drops the old waits", () => {
    const d = driver().start().open("a")
    expect(d.send({ type: "work", state: "active", workId: 1 }).shown.state).toBe("blocked")
    expect(d.start().shown).toEqual(WORKING)
  })
})

describe("view", () => {
  const WAITS: [string, StatusView][] = [
    ["question", { state: "blocked", kind: "question", msg: "Needs your answer" }],
    ["permission", { state: "blocked", kind: "permission", msg: "Needs your approval" }],
    ["auth", { state: "blocked", kind: "auth", msg: "Needs you to log in" }],
    ["other", { state: "blocked", msg: "Needs you" }],
    ["constructor", { state: "blocked", msg: "Needs you" }],
    ["", { state: "blocked", msg: "Needs you" }],
  ]
  test.each(WAITS)("wait of kind '%s'", (kind, expected) => {
    expect(driver().start().open("a", kind).shown).toEqual(expected)
  })

  test("the first wait gives the text", () => {
    expect(driver().start().open("a", "auth").open("b").shown.kind).toBe("auth")
  })

  test("an error hides the count, and the count hides done", () => {
    expect(driver().turn(FAILED).wait().background(1).shown).toEqual(ERROR)
    expect(driver().turn(CLEAN).wait().background(1).shown.state).toBe("working")
  })
})

describe("named cases (SPEC 5.2)", () => {
  test("a hook halts the turn: idle after 250 ms, with no old result", () => {
    const d = driver().turn(CLEAN).wait().submit().start().stop()
    expect(d.wait(249).shown).toEqual(WORKING)
    expect(d.wait(1).shown).toEqual(READY)
  })

  test("ESC in a turn: idle after 250 ms", () => {
    expect(driver().turn(STOPPED).wait(250).shown).toEqual(READY)
  })

  test("Alt+M and a queued turn: working with no gap", () => {
    for (const [payload, gap] of [
      [STOPPED, 249],
      [CLEAN, 1_499],
    ] as const) {
      const d = driver().turn(payload)
      expect(d.wait(gap).shown).toEqual(WORKING)
      expect(d.start().wait(60_000).shown).toEqual(WORKING)
    }
  })

  test("context recovery fails: the error shows after the compact", () => {
    expect(driver().turn(FAILED).start().wait(60_000).stop().wait().shown).toEqual(ERROR)
  })

  test("/compact: working, then idle", () => {
    const d = driver().start()
    expect(d.shown).toEqual(WORKING)
    expect(d.stop().wait(250).shown).toEqual(READY)
  })

  test("a run that ends with an open wait does not stay blocked", () => {
    expect(driver().start().open("a").end(STOPPED).stop().wait(250).shown).toEqual(READY)
  })

  test("an upkeep turn keeps the same resting object", () => {
    for (const payload of [CLEAN, FAILED]) {
      const d = driver().turn(payload).wait()
      const { resting } = d.facts
      for (const source of ["cron:a", "memory-summary"]) {
        d.turn({ ...CLEAN, source }).wait()
        expect(d.facts.resting).toBe(resting)
        expect(d.shown).toBe(resting)
      }
    }
  })

  test("two equal results are two different objects", () => {
    const d = driver().turn(CLEAN).wait()
    const first = d.facts.resting
    d.turn(CLEAN).wait()
    expect(d.facts.resting).toEqual(first)
    expect(d.facts.resting).not.toBe(first)
  })

  test("step is synchronous", () => {
    expect(step(initialFacts(), { type: "tick" }, 0)).not.toHaveProperty("then")
  })
})

describe("regression sequences (SPEC 5.2)", () => {
  const upkeep = (source: string) => ({ ok: true, source })

  test("R1: an error, then an intercom turn with background work: error, count, done", () => {
    const d = driver().turn(FAILED).wait()
    expect(d.shown).toEqual(ERROR)
    d.start()
      .background(1)
      .end({ ...CLEAN, source: "intercom" })
      .stop()
      .wait()
    expect(d.shown).toEqual({ state: "working", msg: "Waiting for 1 background task" })
    expect(d.background(0).wait().shown).toEqual(DONE)
  })

  test("R2: a submit drops the kept end, and the work ends with no turn end: idle", () => {
    const d = driver().start().background(1).end(CLEAN).stop().wait()
    expect(d.submit().start().background(0).stop().wait().shown).toEqual(READY)
  })

  test("R3a: an error stays after a good cron turn of an older core: error", () => {
    expect(driver().turn(FAILED).wait().turn(upkeep("cron:a")).wait().shown).toEqual(ERROR)
  })

  test("R3b: a done stays after a good memory-summary turn of an older core: done", () => {
    expect(driver().turn(CLEAN).wait().turn(upkeep("memory-summary")).wait().shown).toEqual(DONE)
  })

  test("R4: the user submits during a cron turn: done", () => {
    const d = driver().start().submit()
    expect(
      d
        .end({ ...CLEAN, source: "cron:a" })
        .stop()
        .wait().shown,
    ).toEqual(DONE)
  })

  test("R5: a cron turn with no submit: idle", () => {
    expect(
      driver()
        .turn({ ...CLEAN, source: "cron:a" })
        .wait().shown,
    ).toEqual(READY)
  })

  test("R6: an error, a compact and a new clean turn: done, and never error", () => {
    const d = driver()
    const seen = new Set<string>()
    const look = (next: Driver): void => void seen.add(next.shown.state)
    look(d.turn(FAILED))
    look(d.start())
    look(d.wait(30_000).stop())
    look(d.wait(1_000).start())
    look(d.wait(30_000).end(CLEAN))
    look(d.stop())
    look(d.wait())
    expect(d.shown).toEqual(DONE)
    expect([...seen]).toEqual(["working", "done"])
  })
})
