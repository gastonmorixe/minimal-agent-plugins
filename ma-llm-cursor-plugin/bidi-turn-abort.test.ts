/**
 * The user aborts a turn while a tool runs and the Cursor connection is open.
 * No attempt is in flight then, so only the turn signal tells the plugin. The
 * text mark of core (`turn-aborted`) is the fallback for a core with no signal.
 */

import { getEventListeners } from "node:events"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import {
  exec,
  FakeCursorServer,
  FakeHost,
  type Step,
  text,
  textOf,
  turnEnded,
} from "./__fixtures__/bidi-server.ts"
import {
  cursorBidiSessionKeysForTests,
  resetCursorBidiSessionsForTests,
} from "./cursor-bidi-session.ts"

const A = { file_path: "/work/a.txt" }
const B = { file_path: "/work/b.txt" }
const echo = (run: { input: unknown }) => ({ text: `content of ${JSON.stringify(run.input)}` })
const done: Step = { frames: [text("done"), turnEnded()] }
const listeners = (signal: AbortSignal) => getEventListeners(signal, "abort").length

const env = { ...process.env }
beforeEach(() => {
  process.env.MA_CURSOR_BIDI_HEARTBEAT_MS = "0"
  process.env.MA_CURSOR_BIDI_CONTINUE_IDLE_MS = "300"
  process.env.MA_CURSOR_CARRY_DIR = ""
})
afterEach(() => {
  process.env = { ...env }
  resetCursorBidiSessionsForTests()
})

describe("bidi: the user aborts during tool A", () => {
  for (const [what, signal, mark] of [
    ["the signal, no text mark", true, false],
    ["the text mark, no signal (older core)", false, true],
    ["the signal and the text mark", true, true],
  ] as const) {
    for (const waiting of [true, false]) {
      test(`${what}, ${waiting ? "B waits" : "no call waits"}: a new Run with the history`, async () => {
        const turn = new AbortController()
        const server = new FakeCursorServer([
          [
            { frames: [exec(1, "a", "Read", A), ...(waiting ? [exec(2, "b", "Write", B)] : [])] },
            { frames: [text("old reply"), turnEnded()] },
          ],
          [done],
        ])
        const host = new FakeHost(server, "abort", () => {
          turn.abort()
          return { text: "tool stopped", isError: true }
        })
        if (signal) host.turnSignal = turn.signal
        host.prompt("first task")
        await host.answer(await host.attempt())
        if (signal) expect(cursorBidiSessionKeysForTests()).toEqual([])

        if (signal) host.turnSignal = new AbortController().signal
        if (mark) host.promptAfterAbort("second task")
        else host.prompt("second task")
        expect(textOf(await host.turn())).toBe("done")
        expect(host.toolRuns.map((r) => r.id)).toEqual(["a"])
        expect(server.replies).toEqual([])
        expect(server.runs).toHaveLength(2)
        for (const part of ["first task", "tool stopped", "second task"]) {
          expect(server.runs[1]).toContain(part)
        }
        expect(listeners(turn.signal)).toBe(0)
      })
    }
  }

  test("a signal that aborted before the attempt: an abort error, no open session", async () => {
    const server = new FakeCursorServer([[{ frames: [exec(1, "a", "Read", A)] }]])
    const host = new FakeHost(server, "before", echo)
    host.turnSignal = AbortSignal.abort()
    host.prompt("go")
    await expect(host.attempt()).rejects.toMatchObject({ name: "AbortError" })
    expect(cursorBidiSessionKeysForTests()).toEqual([])
  })

  test("only the session of the aborted turn closes", async () => {
    const script: Step[][] = [[{ frames: [exec(1, "a", "Read", A)] }, done]]
    const [one, two] = [new AbortController(), new AbortController()]
    const first = new FakeHost(new FakeCursorServer(script), "one", echo)
    const second = new FakeHost(new FakeCursorServer(script), "two", echo)
    first.turnSignal = one.signal
    second.turnSignal = two.signal
    for (const host of [first, second]) {
      host.prompt("go")
      await host.answer(await host.attempt())
    }
    one.abort()
    expect(cursorBidiSessionKeysForTests()).toEqual(["two"])
    expect(textOf(await second.turn())).toBe("done")
  })
})

describe("bidi: turns with no abort", () => {
  /** A turn that stops after tool A: its session stays open for the next prompt. */
  async function stoppedAfterA() {
    const server = new FakeCursorServer([
      [{ frames: [exec(1, "a", "Read", A), exec(2, "b", "Read", B)] }, { frames: [] }, done],
    ])
    const host = new FakeHost(server, "two-turns", echo)
    const [one, two] = [new AbortController(), new AbortController()]
    host.turnSignal = one.signal
    host.prompt("go")
    await host.answer(await host.attempt())
    host.turnSignal = two.signal
    host.prompt("continue")
    return { server, host, one, two }
  }

  test("the next turn uses the open session again", async () => {
    const { server, host, one, two } = await stoppedAfterA()
    expect(textOf(await host.turn())).toBe("done")
    expect(host.toolRuns.map((r) => r.id)).toEqual(["a", "b"])
    expect(server.runs).toHaveLength(1)
    expect([listeners(one.signal), listeners(two.signal)]).toEqual([0, 0])
  })

  test("a late abort of the first turn does not close the session of the second", async () => {
    const { server, host, one } = await stoppedAfterA()
    await host.answer(await host.attempt())
    one.abort()
    expect(cursorBidiSessionKeysForTests()).toEqual(["two-turns"])
    expect(textOf(await host.turn())).toBe("done")
    expect(server.runs).toHaveLength(1)
  })

  test("an abort after the turn ended does nothing", async () => {
    const server = new FakeCursorServer([[{ frames: [exec(1, "a", "Read", A)] }, done], [done]])
    const host = new FakeHost(server, "late", echo)
    const turn = new AbortController()
    host.turnSignal = turn.signal
    host.prompt("go")
    expect(textOf(await host.turn())).toBe("done")
    turn.abort()
    host.turnSignal = new AbortController().signal
    host.prompt("next")
    expect(textOf(await host.turn())).toBe("done")
    expect(server.runs).toHaveLength(2)
  })

  test("100 turns on one signal leave no listener, and one listener during a tool", async () => {
    const server = new FakeCursorServer(() => [
      { frames: [exec(1, crypto.randomUUID(), "Read", A)] },
      done,
    ])
    const turn = new AbortController()
    let during = 0
    const host = new FakeHost(server, "many", (run) => {
      during = Math.max(during, listeners(turn.signal))
      return echo(run)
    })
    host.turnSignal = turn.signal
    for (let i = 0; i < 100; i++) {
      host.prompt(`prompt ${i}`)
      await host.turn()
    }
    expect(during).toBe(1)
    expect(listeners(turn.signal)).toBe(0)
    expect(server.runs).toHaveLength(100)
  })
})
