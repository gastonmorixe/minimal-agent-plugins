/** No reflex key runs an act: an `Enter` must come 250 ms after the last one, or after the open. */
import { describe, expect, test } from "bun:test"

import {
  asList,
  asStaged,
  CLOSED,
  FACTS,
  fail,
  key,
  lines,
  NEWEST_REMOVED,
  sample,
  TURN,
} from "./machine.fixture.ts"
import { step } from "./machine.ts"
import type { Event, State } from "./rewind-types.ts"

/** The machine with a clock and an editor. `at` gives one event at a time in ms. */
class Timed {
  state: State = CLOSED
  buffer = ""
  /** The act lines, with the time of each one. */
  readonly ran: [now: number, line: string][] = []

  constructor(readonly facts = FACTS) {}

  at(now: number, event: Event | string): this {
    const real = typeof event === "string" ? key(event, this.buffer) : event
    const done = step(this.state, real, this.facts, now)
    this.state = done.state
    for (const effect of done.effects) if (effect.do === "buffer") this.buffer = effect.text
    for (const line of lines(done.effects)) this.ran.push([now, line])
    return this
  }

  /** `/undo` with its `Enter` at time 0. The list shows at `shown`. */
  undo(shown = 10): this {
    return this.at(0, "Enter")
      .at(0, { type: "command", name: "undo" })
      .at(shown, { type: "loaded", index: sample(9, 3) })
  }

  /** `Esc Esc` at time 0. The list shows at 10 ms. */
  open(): this {
    return this.at(0, "EscapeEscape").at(10, { type: "loaded", index: sample(9, 3) })
  }
}

describe("a reflex Enter runs no act", () => {
  test("/undo, Enter, and a second Enter 10 ms after the list shows: nothing", () => {
    const run = new Timed().undo().at(20, "Enter")
    expect(run.ran).toEqual([])
    expect(asList(run.state).selectedId).toBe(NEWEST_REMOVED)
  })

  test("the time starts when the list shows, also after a slow read", () => {
    const run = new Timed().undo(900).at(910, "Enter")
    expect(run.ran).toEqual([])
    expect(new Timed().undo(900).at(1149, "Enter").ran).toEqual([])
    expect(new Timed().undo(900).at(1150, "Enter").ran).toHaveLength(1)
  })

  test("Esc Esc Enter Enter Enter at 30 ms steps: the question stays, and nothing is cut", () => {
    const run = new Timed().open().at(40, "Enter").at(70, "Enter").at(100, "Enter")
    expect(run.ran).toEqual([])
    expect(asStaged(run.state).question).toBe("same")
  })

  test("a held Enter at 30 ms steps for 2 seconds: no act, from each open", () => {
    for (const facts of [FACTS, TURN]) {
      for (const start of [new Timed(facts).undo(), new Timed(facts).open()]) {
        for (let now = 40; now <= 2040; now += 30) start.at(now, "Enter")
        expect(start.ran).toEqual([])
      }
    }
  })

  test("a held Enter on Rewind and stop: no act", () => {
    const run = new Timed().open().at(400, "ArrowRight").at(500, "ArrowDown")
    run.at(600, "Enter")
    expect(run.ran).toEqual([[600, "/history-edit commit 600 stop"]])
    const held = new Timed().open().at(20, "ArrowRight").at(30, "ArrowDown")
    for (let now = 40; now <= 2040; now += 30) held.at(now, "Enter")
    expect(held.ran).toEqual([])
  })

  test("a fast Enter on a changed text: no send", () => {
    const run = new Timed().open().at(40, "Enter").at(60, key("x", "prompt 9x"))
    run.buffer = "prompt 9x"
    expect(run.at(200, "Enter").ran).toEqual([])
    expect(run.at(500, "Enter").ran).toEqual([[500, "/history-edit commit 500"]])
  })

  test("the time counts through an act: a held Enter does not try again after a failure", () => {
    const run = new Timed().undo().at(300, "Enter")
    expect(run.ran).toHaveLength(1)
    run.at(330, "Enter").at(340, fail("busy")).at(360, "Enter")
    expect(run.ran).toHaveLength(1)
    expect(run.at(660, "Enter").ran).toHaveLength(2)
  })

  test("a fast answer does nothing, also when the next step is one more question", () => {
    const run = new Timed().open().at(40, "Enter").at(70, "Enter")
    const asked = asStaged(run.state)
    const done = step(asked, key("Enter", run.buffer), TURN, 100)
    expect(asStaged(done.state).question).toBe("same")
    expect(done.effects).toEqual([{ do: "halt" }])
  })
})

describe("the normal path", () => {
  test("300 ms between the keys: each act runs", () => {
    const undo = new Timed().undo().at(310, "Enter")
    expect(undo.ran).toEqual([[310, `/history-edit undo 310 ${NEWEST_REMOVED}`]])
    const send = new Timed().open().at(310, "Enter").at(610, "Enter").at(910, "Enter")
    expect(send.ran).toEqual([[910, "/history-edit commit 910"]])
  })

  test("an early Enter still puts the prompt in the editor at once", () => {
    const run = new Timed().open().at(11, "Enter")
    expect(asStaged(run.state).targetId).toBe("u9")
    expect(run.buffer).toBe("prompt 9")
  })

  test("the Enter that an act ignores is taken from the editor", () => {
    const list = new Timed().undo().state
    expect(step(list, key("Enter"), FACTS, 20).effects).toEqual([{ do: "halt" }])
  })
})
