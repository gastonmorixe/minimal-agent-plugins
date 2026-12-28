/**
 * The Cursor adapter in the real core loop (session, retry policy, stream
 * assembler), with a fake server: an abort of the session, and the input that
 * the assembler keeps.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { assembleStreamedResponse } from "../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"

import {
  exec,
  FakeCursorServer,
  FakeHost,
  started,
  text,
  turnEnded,
} from "./__fixtures__/bidi-server.ts"
import { openSession } from "./__fixtures__/core-loop.ts"
import { useOfflineFetch } from "./__fixtures__/offline-fetch.ts"
import {
  cursorBidiSessionKeysForTests,
  resetCursorBidiSessionsForTests,
} from "./cursor-bidi-session.ts"

const A = { file_path: "/work/a.txt" }
const B = { file_path: "/work/b.txt" }
const done = { frames: [text("done"), turnEnded()] }

const env = { ...process.env }
beforeEach(() => {
  process.env.MA_CURSOR_BIDI_HEARTBEAT_MS = "0"
  process.env.MA_CURSOR_BIDI_CONTINUE_IDLE_MS = "30"
  process.env.MA_CURSOR_CARRY_DIR = ""
})
afterEach(() => {
  process.env = { ...env }
  resetCursorBidiSessionsForTests()
})

describe("cursor in the core loop: the session aborts during tool A", () => {
  useOfflineFetch()

  test("the waiting call B never runs, and the next prompt opens a new Run", async () => {
    const server = new FakeCursorServer([
      [{ frames: [exec(1, "a", "Read", A), exec(2, "b", "Write", B)] }, { frames: [text("old")] }],
      [done],
    ])
    let abort = () => {}
    const s = openSession(server, async () => {
      abort()
      return "tool stopped"
    })
    // As the web server does: no text mark for the next prompt.
    abort = () => s.session.abort("aborted")
    expect((await s.run("first task")).outcome).toBe("aborted")
    expect(cursorBidiSessionKeysForTests()).toEqual([])
    expect((await s.run("second task")).outcome).toBe("completed")
    expect(s.tools).toEqual(["a"])
    expect(server.replies).toEqual([])
    expect(server.runs).toHaveLength(2)
    expect(server.runs[1]).toContain("first task")
    expect(server.runs[1]).toContain("second task")
  })
})

describe("cursor in the core loop: an abort between two frames of one chunk", () => {
  useOfflineFetch()

  for (const [what, type] of [
    ["at the text before the call", "text_delta"],
    ["at the end of the text, in the frame of the call", "block_stopped"],
  ] as const) {
    test(`${what}: no tool event leaves the plugin, and no tool runs`, async () => {
      const frames = [text("I write now."), exec(1, "w", "Write", B)]
      const server = new FakeCursorServer([[{ frames, oneChunk: true }], [done]])
      const s = openSession(server)
      const off = s.session.subscribe((entry) => {
        if (entry.ch !== "event" || entry.data.type !== type) return
        s.events.push("abort")
        s.session.abort("stop")
      })
      expect((await s.run("go")).outcome).toBe("aborted")
      off()
      expect(s.events).toContain("abort")
      const after = s.events.slice(s.events.indexOf("abort"))
      expect(after.filter((event) => event.startsWith("tool_use"))).toEqual([])
      expect(s.tools).toEqual([])
      expect(cursorBidiSessionKeysForTests()).toEqual([])
      expect((await s.run("next")).outcome).toBe("completed")
      expect(server.runs).toHaveLength(2)
    })
  }
})

test("the host stops only the attempt between two frames: no tool event", async () => {
  const server = new FakeCursorServer([
    [{ frames: [text("now"), exec(1, "w", "Write", B)], oneChunk: true }],
  ])
  const host = new FakeHost(server, "attempt-abort", () => ({ text: "ok" }))
  host.turnSignal = new AbortController().signal
  host.prompt("go")
  const attempt = new AbortController()
  const events = await host.attempt(attempt.signal, (ev) => {
    if (ev.type === "text_delta") attempt.abort()
  })
  expect(events.map((ev) => ev.type)).not.toContain("tool_use_start")
  expect(cursorBidiSessionKeysForTests()).toEqual([])
})

test("the core assembler keeps the exec input, not the input of the start frame", async () => {
  const server = new FakeCursorServer([
    [{ frames: [started("a", "Read", A), exec(1, "a", "Read", B)] }, done],
  ])
  const host = new FakeHost(server, "assembler", () => ({ text: "ok" }))
  host.prompt("go")
  const events = await host.attempt()
  const gen = assembleStreamedResponse(
    (async function* () {
      yield* events
    })(),
  )
  let next = await gen.next()
  while (!next.done) next = await gen.next()
  expect(next.value.blocks).toEqual([{ type: "tool_use", id: "a", name: "Read", input: B }])
  await host.answer(events)
  expect(host.toolRuns).toEqual([{ id: "a", name: "Read", input: B }])
})
