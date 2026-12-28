/**
 * Two or more tool calls of one reply that overlap on the bidi wire. The
 * plugin gives them to the host one at a time, and each result goes to its own
 * exec number. The order of the frames is from a live reply (`live-bidi.json`).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import {
  completed,
  exec,
  FakeCursorServer,
  FakeHost,
  liveFrame,
  started,
  text,
  textOf,
  turnEnded,
} from "./__fixtures__/bidi-server.ts"
import live from "./__fixtures__/live-bidi.json" with { type: "json" }
import {
  cursorBidiSessionKeysForTests,
  resetCursorBidiSessionsForTests,
} from "./cursor-bidi-session.ts"

const A = { file_path: "/work/a.txt" }
const B = { file_path: "/work/b.txt" }
const C = { file_path: "/work/c.txt" }

/** The tool answer names the input, so a wrong match is visible. */
const echo = (run: { input: unknown }) => ({ text: `content of ${JSON.stringify(run.input)}` })
const echoed = (input: object) => `content of ${JSON.stringify(input)}`

describe("bidi: tool calls that overlap", () => {
  const env = { ...process.env }
  beforeEach(() => {
    process.env.MA_CURSOR_BIDI_HEARTBEAT_MS = "0"
    process.env.MA_CURSOR_BIDI_CONTINUE_IDLE_MS = "500"
    process.env.MA_CURSOR_CARRY_DIR = ""
  })
  afterEach(() => {
    process.env = { ...env }
    resetCursorBidiSessionsForTests()
  })

  test("the live order: start and exec A, start and exec B, completion A, completion B", async () => {
    const events = live.requests[0]!.events as Parameters<typeof liveFrame>[0][]
    const doneA = events.findIndex((e) => e.event === "tool_call_completed" && e.id === "call_2")
    const doneB = events.findIndex((e) => e.event === "tool_call_completed" && e.id === "call_3")
    expect(doneA).toBeGreaterThan(events.findLastIndex((e) => e.event === "exec_request"))
    const server = new FakeCursorServer([
      [
        { frames: events.slice(0, doneA).map(liveFrame) },
        { frames: events.slice(doneA, doneB).map(liveFrame) },
        { frames: events.slice(doneB).map(liveFrame), close: true },
      ],
    ])
    const host = new FakeHost(server, "live", echo)
    host.prompt("read a and b")
    const last = await host.turn()

    expect(host.toolRuns).toEqual([
      { id: "call_2", name: "Read", input: A },
      { id: "call_3", name: "Read", input: B },
    ])
    expect(server.replies).toEqual([
      { exec: 1, text: echoed(A), isError: false },
      { exec: 2, text: echoed(B), isError: false },
    ])
    expect(textOf(last)).toBe("alpha 111\nbeta 222")
    expect(last.at(-1)?.type).toBe("message_stop")
    expect(server.runs).toHaveLength(1)
    expect(cursorBidiSessionKeysForTests()).toEqual([])
  })

  test("two execs in one chunk", async () => {
    const frames = [
      started("a", "Read", A),
      exec(1, "a", "Read", A),
      started("b", "Write", B),
      exec(2, "b", "Write", B),
    ]
    const server = new FakeCursorServer([
      [
        { frames, oneChunk: true },
        { frames: [completed("a", "Read", A)] },
        { frames: [completed("b", "Write", B), text("done"), turnEnded()], oneChunk: true },
      ],
    ])
    const host = new FakeHost(server, "chunk", echo)
    host.prompt("go")
    expect(textOf(await host.turn())).toBe("done")
    expect(host.toolRuns.map((r) => [r.id, r.name])).toEqual([
      ["a", "Read"],
      ["b", "Write"],
    ])
    expect(server.replies.map((r) => [r.exec, r.text])).toEqual([
      [1, echoed(A)],
      [2, echoed(B)],
    ])
  })

  test("three calls of the same tool with different input", async () => {
    const server = new FakeCursorServer([
      [
        {
          frames: [exec(1, "a", "Read", A), exec(2, "b", "Read", B), exec(3, "c", "Read", C)],
        },
        { frames: [completed("a", "Read", A)] },
        { frames: [completed("b", "Read", B)] },
        { frames: [completed("c", "Read", C), text("done"), turnEnded()] },
      ],
    ])
    const host = new FakeHost(server, "three", echo)
    host.prompt("go")
    expect(textOf(await host.turn())).toBe("done")
    expect(host.toolRuns.map((r) => r.input)).toEqual([A, B, C])
    expect(server.replies.map((r) => [r.exec, r.text])).toEqual([
      [1, echoed(A)],
      [2, echoed(B)],
      [3, echoed(C)],
    ])
  })

  test("a slow A: B starts only after the result of A was sent", async () => {
    const log: string[] = []
    const server = new FakeCursorServer([
      [
        { frames: [exec(1, "a", "Read", A), exec(2, "b", "Read", B)] },
        { frames: [] },
        { frames: [text("done"), turnEnded()] },
      ],
    ])
    const host = new FakeHost(server, "slow", async (run) => {
      log.push(`start ${run.id}, replies ${server.replies.length}`)
      if (run.id === "a") await Bun.sleep(50)
      log.push(`end ${run.id}`)
      return echo(run)
    })
    host.prompt("go")
    expect(textOf(await host.turn())).toBe("done")
    expect(log).toEqual(["start a, replies 0", "end a", "start b, replies 1", "end b"])
  })

  test("a failed A: its error goes to A only, and B runs", async () => {
    const server = new FakeCursorServer([
      [
        { frames: [exec(1, "a", "Read", A), exec(2, "b", "Read", B)] },
        { frames: [] },
        { frames: [text("done"), turnEnded()] },
      ],
    ])
    const host = new FakeHost(server, "failed", (run) =>
      run.id === "a" ? { text: "no such file", isError: true } : echo(run),
    )
    host.prompt("go")
    expect(textOf(await host.turn())).toBe("done")
    expect(server.replies).toEqual([
      { exec: 1, text: "no such file", isError: true },
      { exec: 2, text: echoed(B), isError: false },
    ])
  })
})
