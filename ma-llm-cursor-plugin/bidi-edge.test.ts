/**
 * Edges of the bidi path: a connection that closes before `turn_ended`, a call
 * id that comes two times, call ids that become one host id, and an abort.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import {
  completed,
  endStream,
  errorOf,
  exec,
  FakeCursorServer,
  FakeHost,
  type Step,
  started,
  text,
  textOf,
  thinking,
  turnEnded,
} from "./__fixtures__/bidi-server.ts"
import {
  cursorBidiSessionKeysForTests,
  resetCursorBidiSessionsForTests,
} from "./cursor-bidi-session.ts"

const A = { file_path: "/work/a.txt" }
const B = { file_path: "/work/b.txt" }
const echo = (run: { input: unknown }) => ({ text: `content of ${JSON.stringify(run.input)}` })
const echoed = (input: object) => `content of ${JSON.stringify(input)}`
const done: Step = { frames: [text("done"), turnEnded()] }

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

/** A host that sent the result of A. The server then plays `afterA`. */
function afterResultA(afterA: Step, secondRun: Step[] = []) {
  const server = new FakeCursorServer([
    [{ frames: [started("a", "Read", A), exec(1, "a", "Read", A)] }, afterA],
    secondRun,
  ])
  const host = new FakeHost(server, "close", echo)
  host.prompt("go")
  return { server, host }
}

describe("bidi: the connection closes after a tool result", () => {
  test("B only started: a retryable stream error, not an empty reply", async () => {
    const { host } = afterResultA({
      frames: [completed("a", "Read", A), started("b", "Read", B)],
      close: true,
    })
    const last = await host.turn()
    expect(errorOf(last)).toMatchObject({
      retryable: true,
      upstreamType: "stream_closed_without_terminal",
    })
    expect(last.map((ev) => ev.type)).not.toContain("message_stop")
    expect(host.toolRuns).toHaveLength(1)
    expect(cursorBidiSessionKeysForTests()).toEqual([])
  })

  test("the retry opens a new Run with the result of A, and A does not run again", async () => {
    const { server, host } = afterResultA({ frames: [started("b", "Read", B)], close: true }, [
      done,
    ])
    expect(errorOf(await host.turn())).toBeDefined()
    expect(textOf(await host.turn())).toBe("done")
    expect(host.toolRuns).toHaveLength(1)
    expect(server.runs).toHaveLength(2)
    expect(server.runs[1]).toContain("content of ")
    expect(server.replies).toHaveLength(1)
  })

  test("after partial text: the text stays, then the error", async () => {
    const { host } = afterResultA({ frames: [text("half an ans")], close: true })
    const last = await host.turn()
    expect(last.map((ev) => ev.type)).toEqual([
      "text_start",
      "text_delta",
      "text_stop",
      "stream_error",
    ])
    expect(errorOf(last)?.upstreamType).toBe("stream_closed_without_terminal")
  })

  test("after thinking only: the error", async () => {
    const { host } = afterResultA({ frames: [thinking("hm")], close: true })
    expect(errorOf(await host.turn())?.retryable).toBe(true)
  })

  test("an end-stream frame with no output after the result: the error", async () => {
    const { host } = afterResultA({ frames: [started("b", "Read", B), endStream()], close: true })
    expect(errorOf(await host.turn())?.retryable).toBe(true)
  })

  test("valid: a close after turn_ended is a success", async () => {
    const { host } = afterResultA({ ...done, close: true })
    const last = await host.turn()
    expect(textOf(last)).toBe("done")
    expect(errorOf(last)).toBeUndefined()
    expect(last.at(-1)?.type).toBe("message_stop")
  })

  test("valid: turn_ended with no text is a success", async () => {
    const { host } = afterResultA({ frames: [turnEnded()], close: true })
    const last = await host.turn()
    expect(errorOf(last)).toBeUndefined()
    expect(last.at(-1)?.type).toBe("message_stop")
  })
})

/** Two execs of one reply, then the end of the turn. */
async function twoExecs(
  first: Parameters<typeof exec>,
  second: Parameters<typeof exec>,
  answer: ConstructorParameters<typeof FakeHost>[2] = echo,
) {
  const server = new FakeCursorServer([
    [{ frames: [exec(...first), exec(...second)] }, { frames: [] }, done],
  ])
  const host = new FakeHost(server, "ids", answer)
  host.prompt("go")
  const last = await host.turn()
  // No idle guard, no error: the server got a reply for each exec.
  expect(errorOf(last)).toBeUndefined()
  expect(textOf(last)).toBe("done")
  expect(server.replies.map((r) => r.exec)).toEqual([first[0], second[0]])
  return { host, second: server.replies[1]! }
}

describe("bidi: a call id that comes again with a new exec number", () => {
  test("the same request gets the recorded result and does not run again", async () => {
    const { host, second } = await twoExecs([1, "a", "Read", A], [2, "a", "Read", A])
    expect(host.toolRuns).toHaveLength(1)
    expect(second).toEqual({ exec: 2, text: echoed(A), isError: false })
  })

  test("the same request after a failed run gets the recorded error", async () => {
    const { host, second } = await twoExecs([1, "a", "Read", A], [2, "a", "Read", A], () => ({
      text: "no such file",
      isError: true,
    }))
    expect(host.toolRuns).toHaveLength(1)
    expect(second).toEqual({ exec: 2, text: "no such file", isError: true })
  })

  test("the short form of a two-segment id is the same call", async () => {
    const { host, second } = await twoExecs([1, "a\nfc_1", "Read", A], [2, "a", "Read", A])
    expect(host.toolRuns).toHaveLength(1)
    expect(second.text).toBe(echoed(A))
  })

  for (const [what, tool, input] of [
    ["input", "Read", B],
    ["tool", "Write", A],
  ] as const) {
    test(`a different ${what} gets an error, not the old result`, async () => {
      const { host, second } = await twoExecs([1, "a", "Read", A], [2, "a", tool, input])
      expect(host.toolRuns).toHaveLength(1)
      expect(second.isError).toBe(true)
      expect(second.text).not.toContain("content of")
    })
  }
})

describe("bidi: different call ids that become one host id", () => {
  const long = "x".repeat(64)
  for (const [first, second] of [
    ["call:2", "call_2"],
    ["call_2", "call:2"],
    [`${long}1`, `${long}2`],
    ["a\nfc_1", "a\nfc_2"],
  ] as const) {
    // The same input on purpose: only the raw id tells that these are two calls.
    test(`${JSON.stringify(first)} then ${JSON.stringify(second)}: an error reply`, async () => {
      const run = await twoExecs([1, first, "Read", A], [2, second, "Read", A])
      expect(run.host.toolRuns).toHaveLength(1)
      expect(run.second.isError).toBe(true)
      expect(run.second.text).not.toContain("content of")
    })
  }

  test("a short id, its long form, then a different long form", async () => {
    const server = new FakeCursorServer([
      [
        {
          frames: [
            exec(1, "a", "Read", A),
            exec(2, "a\nfc_1", "Read", A),
            exec(3, "a\nfc_2", "Read", A),
          ],
        },
        { frames: [] },
        { frames: [] },
        done,
      ],
    ])
    const host = new FakeHost(server, "forms", echo)
    host.prompt("go")
    expect(textOf(await host.turn())).toBe("done")
    expect(host.toolRuns).toHaveLength(1)
    expect(server.replies.map((r) => r.isError)).toEqual([false, false, true])
  })

  test("a short form with empty segments does not hide a known segment", async () => {
    const server = new FakeCursorServer([
      [
        {
          frames: [
            exec(1, "x\nf", "Read", A),
            exec(2, "x\n\n\n", "Read", A),
            exec(3, "x\ng", "Read", A),
          ],
        },
        { frames: [] },
        { frames: [] },
        done,
      ],
    ])
    const host = new FakeHost(server, "segments", echo)
    host.prompt("go")
    expect(textOf(await host.turn())).toBe("done")
    expect(host.toolRuns).toHaveLength(1)
    expect(server.replies.map((r) => r.isError)).toEqual([false, false, true])
  })

  test("valid: two ids that share only the second segment both run", async () => {
    const { host, second } = await twoExecs([1, "a\nfc_1", "Read", A], [2, "b\nfc_1", "Read", B])
    expect(host.toolRuns.map((r) => r.id)).toEqual(["a", "b"])
    expect(second.text).toBe(echoed(B))
  })
})

test("bidi: an exec with no id gets an error, and the open call B keeps its input", async () => {
  const server = new FakeCursorServer([
    [
      { frames: [started("b", "Read", B), exec(1, "a", "Read", A)] },
      { frames: [completed("", "Read", A), exec(2, "", "Read", A), exec(3, "b", "Read", B)] },
      { frames: [] },
      done,
    ],
  ])
  const host = new FakeHost(server, "no-id", echo)
  host.prompt("go")
  expect(textOf(await host.turn())).toBe("done")
  expect(host.toolRuns.map((r) => [r.id, r.input])).toEqual([
    ["a", A],
    ["b", B],
  ])
  expect(server.replies.map((r) => r.exec)).toEqual([1, 3])
  expect(server.throws).toEqual([2])
})

test("bidi: the history has the input that ran, not the input of the start frame", async () => {
  const server = new FakeCursorServer([
    [
      { frames: [started("a", "Read", A), exec(1, "a", "Read", B)] },
      { frames: [completed("a", "Read", A), text("done"), turnEnded()] },
    ],
  ])
  const host = new FakeHost(server, "input", echo)
  host.prompt("go")
  const first = await host.attempt()
  expect(JSON.stringify(first)).not.toContain(A.file_path)
  await host.answer(first)
  expect(JSON.stringify(await host.turn())).not.toContain(A.file_path)
  expect(host.toolRuns.map((r) => r.input)).toEqual([B])
  expect(host.messages[1]!.content).toEqual([{ type: "tool_use", id: "a", name: "Read", input: B }])
})

test("bidi: an exec with no arguments runs with {}", async () => {
  const server = new FakeCursorServer([[{ frames: [exec(1, "a", "ModelInfo", {})] }, done]])
  const host = new FakeHost(server, "empty", echo)
  host.prompt("go")
  expect(textOf(await host.turn())).toBe("done")
  expect(host.toolRuns).toEqual([{ id: "a", name: "ModelInfo", input: {} }])
  expect(server.replies).toEqual([{ exec: 1, text: echoed({}), isError: false }])
})

describe("bidi: abort", () => {
  for (const [what, waiting] of [
    ["the old call B that waits does not run", [exec(2, "b", "Write", B)]],
    ["no other call waits", []],
  ] as const) {
    test(`during A, ${what}: the next prompt opens a new Run with the history`, async () => {
      const server = new FakeCursorServer([
        [{ frames: [exec(1, "a", "Read", A), ...waiting] }, { frames: [text("old reply")] }],
        [{ frames: [exec(1, "c", "Read", B)] }, done],
      ])
      const host = new FakeHost(server, "abort-tool", (run) =>
        run.id === "a" ? { text: "tool stopped", isError: true } : echo(run),
      )
      host.prompt("first task")
      await host.answer(await host.attempt())
      host.promptAfterAbort("second task")
      expect(textOf(await host.turn())).toBe("done")
      expect(host.toolRuns.map((r) => r.id)).toEqual(["a", "c"])
      expect(server.runs).toHaveLength(2)
      for (const part of ["first task", "tool stopped", "second task"]) {
        expect(server.runs[1]).toContain(part)
      }
      expect(server.replies).toEqual([{ exec: 1, text: echoed(B), isError: false }])
    })
  }

  test("valid: a queued follow-up is not an abort, so B runs on the same Run", async () => {
    const server = new FakeCursorServer([
      [{ frames: [exec(1, "a", "Read", A), exec(2, "b", "Read", B)] }, { frames: [] }, done],
    ])
    const host = new FakeHost(server, "follow-up", echo)
    host.prompt("go")
    await host.answer(await host.attempt())
    host.prompt("also do this")
    expect(textOf(await host.turn())).toBe("done")
    expect(host.toolRuns.map((r) => r.id)).toEqual(["a", "b"])
    expect(server.runs).toHaveLength(1)
  })

  test("the result of a different call does not go to the pending exec", async () => {
    const server = new FakeCursorServer([[{ frames: [exec(1, "a", "Read", A)] }], [done]])
    const host = new FakeHost(server, "other", echo)
    host.prompt("go")
    await host.attempt()
    // Another provider ran a tool in the same session.
    await host.answer([
      { type: "tool_use_start", index: 0, id: "other", name: "Read" },
      { type: "tool_use_stop", index: 0, input: B },
    ])
    expect(textOf(await host.turn())).toBe("done")
    expect(server.replies).toEqual([])
    expect(server.runs).toHaveLength(2)
  })

  test("an abort during the text after a tool: no stream error, and a new Run", async () => {
    const server = new FakeCursorServer([
      [{ frames: [exec(1, "a", "Read", A)] }, { frames: [text("half")] }],
      [done],
    ])
    const host = new FakeHost(server, "abort-text", echo)
    host.prompt("go")
    await host.answer(await host.attempt())
    const abort = new AbortController()
    const cut = await host.attempt(abort.signal, (ev) => {
      if (ev.type === "text_delta") abort.abort()
    })
    expect(errorOf(cut)).toBeUndefined()
    expect(textOf(cut)).toBe("half")
    expect(cut.at(-1)?.type).toBe("message_stop")
    host.prompt("something else")
    expect(textOf(await host.turn())).toBe("done")
    expect(server.runs).toHaveLength(2)
    expect(host.toolRuns).toHaveLength(1)
  })
})
