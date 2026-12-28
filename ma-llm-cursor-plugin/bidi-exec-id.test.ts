/**
 * Exec requests that do not name one call: a blank call id, a call id of a
 * different call, and an exec number that comes again. Such a call must not
 * run, and its reply must not answer a valid call.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import {
  completed,
  errorOf,
  exec,
  FakeCursorServer,
  FakeHost,
  otherExec,
  type Step,
  started,
  text,
  textOf,
  turnEnded,
} from "./__fixtures__/bidi-server.ts"
import type { HostCall } from "./bidi-turn.ts"
import { parseConnectFrames } from "./connect/stream.ts"
import {
  cursorBidiSessionKeysForTests,
  resetCursorBidiSessionsForTests,
} from "./cursor-bidi-session.ts"
import { CursorBidiEnvelopeTranslator } from "./response-stream-bidi.ts"

const A = { file_path: "/work/a.txt" }
const B = { file_path: "/work/b.txt" }
const C = { file_path: "/work/c.txt" }
const echo = (run: { input: unknown }) => ({ text: `content of ${JSON.stringify(run.input)}` })
const echoed = (input: object) => `content of ${JSON.stringify(input)}`
const none: Step = { frames: [] }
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

function start(steps: Step[], ...more: Step[][]) {
  const server = new FakeCursorServer([steps, ...more])
  const host = new FakeHost(server, "exec-id", echo)
  host.prompt("go")
  return { server, host }
}

/** Each tool_use of the history has one result, and each result has its tool_use. */
function expectCompletePairs(host: FakeHost): void {
  const uses: string[] = []
  const results: string[] = []
  for (const block of host.messages.flatMap((m) => m.content)) {
    if (block.type === "tool_use") uses.push(block.id)
    if (block.type === "tool_result") results.push(block.toolUseId)
  }
  expect(results).toEqual(uses)
  expect(new Set(uses).size).toBe(uses.length)
}

describe("bidi: the error reply for a call id of a different call", () => {
  test("it goes to the exec that asked, and the calls around it get their own result", async () => {
    const { server, host } = start([
      { frames: [exec(1, "a", "Read", A), exec(2, "a", "Write", B), exec(3, "c", "Read", C)] },
      none,
      none,
      { frames: [exec(4, "a", "Read", A)] },
      done,
    ])
    expect(textOf(await host.turn())).toBe("done")
    expect(host.toolRuns.map((r) => [r.id, r.name])).toEqual([
      ["a", "Read"],
      ["c", "Read"],
    ])
    expect(server.replies.map((r) => [r.exec, r.isError])).toEqual([
      [1, false],
      [2, true],
      [3, false],
      [4, false],
    ])
    // The error is not the recorded result of `a`.
    expect(server.replies[3]!.text).toBe(echoed(A))
    expectCompletePairs(host)
    expect(JSON.stringify(host.messages)).not.toContain("did not run")
  })
})

describe("bidi: a blank call id", () => {
  for (const id of [" ", "\n", "\t \r\n", "\0", "\n\0 "]) {
    test(`${JSON.stringify(id)}: an error reply, and the call never runs`, async () => {
      const { server, host } = start([
        { frames: [exec(1, id, "Write", A), exec(2, id, "Write", A), exec(3, "b", "Read", B)] },
        none,
        none,
        done,
      ])
      expect(textOf(await host.turn())).toBe("done")
      expect(host.toolRuns.map((r) => r.id)).toEqual(["b"])
      expect(server.replies.map((r) => [r.exec, r.isError])).toEqual([
        [1, true],
        [2, true],
        [3, false],
      ])
      expectCompletePairs(host)
    })
  }
})

describe("bidi: an exec number that comes again", () => {
  for (const [what, second] of [
    ["a different call", exec(1, "b", "Write", B)],
    ["the call id with different input", exec(1, "a", "Read", B)],
    ["a blank call id", exec(1, "\n", "Read", A)],
  ] as const) {
    test(`${what}: a permanent error, no second run, no second reply`, async () => {
      const { server, host } = start([{ frames: [exec(1, "a", "Read", A), second] }, none], [done])
      const last = await host.turn()
      expect(errorOf(last)).toMatchObject({
        retryable: false,
        upstreamType: "cursor_exec_number_reused",
        cause: { errorClass: "permanent" },
      })
      expect(host.toolRuns.map((r) => r.id)).toEqual(["a"])
      expect(server.replies).toEqual([{ exec: 1, text: echoed(A), isError: false }])
      expect(cursorBidiSessionKeysForTests()).toEqual([])
      expectCompletePairs(host)
      // The next prompt works, with the result of A in the history.
      host.prompt("next")
      expect(textOf(await host.turn())).toBe("done")
      expect(server.runs[1]).toContain("content of ")
    })
  }

  test("the same call with the same number gets its result again", async () => {
    const { server, host } = start([
      { frames: [exec(1, "a", "Read", A), exec(1, "a", "Read", A)] },
      none,
      done,
    ])
    expect(textOf(await host.turn())).toBe("done")
    expect(host.toolRuns).toHaveLength(1)
    expect(server.replies.map((r) => r.text)).toEqual([echoed(A), echoed(A)])
  })
})

type Call = [id: string, tool: string, input: { file_path: string }]

describe("bidi: a call id of an earlier Run of the turn", () => {
  for (const [what, first, second] of [
    ["another tool and input", ["a", "Read", A], ["a", "Write", B]],
    ["another input", ["a", "Read", A], ["a", "Read", B]],
    ["another raw id with the same host id", ["call:2", "Read", A], ["call_2", "Read", A]],
    ["another second segment", ["a\nfc_1", "Read", A], ["a\nfc_2", "Read", A]],
  ] as [string, Call, Call][]) {
    test(`${what}: an error reply, no run, and a repeat still gets the result`, async () => {
      const { server, host } = start(
        [{ frames: [exec(1, ...first)] }, { frames: [], close: true }],
        [{ frames: [exec(1, ...second)] }, { frames: [exec(2, ...first)] }, done],
      )
      host.turnSignal = new AbortController().signal
      expect(errorOf(await host.turn())?.retryable).toBe(true)
      expect(textOf(await host.turn())).toBe("done")
      expect(host.toolRuns).toHaveLength(1)
      expect(server.replies.map((r) => [r.exec, r.isError])).toEqual([
        [1, false],
        [1, true],
        [2, false],
      ])
      expect(server.replies[2]!.text).toBe(echoed(A))
      expectCompletePairs(host)
      expect(JSON.stringify(host.messages)).not.toContain("did not run")
    })
  }
})

describe("bidi: the exec number of a request that is not a tool call", () => {
  const tool = exec(1, "a", "Read", A)
  for (const [what, frames, runs] of [
    ["mcp_state, then a tool", [otherExec(1), tool], 0],
    ["a tool, then mcp_state", [tool, otherExec(1)], 1],
    ["two different mcp_state requests", [otherExec(1), otherExec(1, 36, "other")], 0],
    ["mcp_state, then an exec with no handler", [otherExec(1), otherExec(1, 17)], 0],
    ["two different execs with no handler", [otherExec(1, 17), otherExec(1, 18)], 0],
  ] as const) {
    test(`${what} with the same number: a permanent error`, async () => {
      const { host } = start([{ frames: [...frames] }, none, none])
      expect(errorOf(await host.turn())).toMatchObject({
        retryable: false,
        upstreamType: "cursor_exec_number_reused",
      })
      expect(host.toolRuns).toHaveLength(runs)
      expect(cursorBidiSessionKeysForTests()).toEqual([])
      expectCompletePairs(host)
    })
  }

  test("valid: the same mcp_state request again, and different numbers", async () => {
    const { host } = start([
      { frames: [otherExec(1), otherExec(1), exec(2, "a", "Read", A)] },
      none,
      none,
      done,
    ])
    expect(textOf(await host.turn())).toBe("done")
    expect(host.toolRuns).toHaveLength(1)
  })
})

describe("bidi: exec A comes again after a retry in the same turn", () => {
  const again: Step[] = [
    { frames: [started("a", "Read", A), exec(1, "a", "Read", A)] },
    { frames: [completed("a", "Read", A), text("done"), turnEnded()] },
  ]
  for (const [what, afterA] of [
    ["a close", { frames: [], close: true } as Step],
    ["an idle connection", none],
  ] as const) {
    test(`after ${what}: the recorded result, no second run`, async () => {
      const { server, host } = start([{ frames: [exec(1, "a", "Read", A)] }, afterA], again)
      host.turnSignal = new AbortController().signal
      expect(errorOf(await host.turn())?.retryable).toBe(true)
      expect(textOf(await host.turn())).toBe("done")
      expect(host.toolRuns).toHaveLength(1)
      expect(server.replies.map((r) => r.text)).toEqual([echoed(A), echoed(A)])
      expect(server.runs).toHaveLength(2)
      expectCompletePairs(host)
    })
  }

  test("after a close while tool A ran: the recorded result, no second run", async () => {
    const { server, host } = start([{ frames: [exec(1, "a", "Read", A)], close: true }], again)
    host.turnSignal = new AbortController().signal
    expect(textOf(await host.turn())).toBe("done")
    expect(host.toolRuns).toHaveLength(1)
    expect(server.replies.map((r) => r.text)).toEqual([echoed(A)])
    expect(server.runs).toHaveLength(2)
  })

  test("valid: a new turn can use the call id again", async () => {
    const { host } = start([{ frames: [exec(1, "a", "Read", A)] }, done], again)
    host.turnSignal = new AbortController().signal
    await host.turn()
    host.turnSignal = new AbortController().signal
    host.prompt("read it again")
    expect(textOf(await host.turn())).toBe("done")
    expect(host.toolRuns).toHaveLength(2)
  })
})

describe("bidi: the aliases of one call", () => {
  /** Each Run has a new translator and the same calls of the turn. */
  function replay(calls: HostCall[], id: string, run: number) {
    const translator = new CursorBidiEnvelopeTranslator({ modelId: "m", turnCalls: calls })
    return { translator, push: translator.push(parseConnectFrames(exec(run, id, "Read", A))[0]!) }
  }
  function firstRun(id: string): HostCall[] {
    const calls: HostCall[] = []
    replay(calls, id, 1).translator.recordResult({ text: "ok", isError: false })
    return calls
  }

  test("1,000 replays of one call in new Runs keep one entry", () => {
    const calls = firstRun("a")
    for (let run = 2; run <= 1001; run++) {
      expect(replay(calls, "a", run).push.reply?.result.text).toBe("ok")
    }
    expect(calls).toHaveLength(1)
    expect(calls[0]!.rawIds).toEqual(["a"])
  })

  test("two different aliases of one call both match, and another long form does not", () => {
    const calls = firstRun("a")
    for (let run = 2; run <= 11; run++) {
      const id = run % 2 ? "a" : "a\nfc_1"
      expect(replay(calls, id, run).push.reply?.result.text).toBe("ok")
    }
    expect(calls[0]!.rawIds).toEqual(["a", "a\nfc_1"])
    expect(replay(calls, "a\nfc_2", 12).push.reply?.result.isError).toBe(true)
  })
})
