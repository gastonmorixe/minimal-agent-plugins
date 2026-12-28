/**
 * A damaged exec request on the bidi path, with the other checks around it. The
 * order is: the abort of the user, the damage, the number and the call id, the
 * recorded result, and then the run.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import {
  damagedExec,
  damagedShell,
  errorOf,
  exec,
  FakeCursorServer,
  FakeHost,
  rawExec,
  type Step,
  text,
  textOf,
  turnEnded,
} from "./__fixtures__/bidi-server.ts"
import { entries, exec as inputExec, runBidi, update } from "./__fixtures__/input-frames.ts"
import { call, frame, runWire, TURN_ENDED } from "./__fixtures__/overlap-frames.ts"
import {
  cursorBidiSessionKeysForTests,
  resetCursorBidiSessionsForTests,
} from "./cursor-bidi-session.ts"
import {
  concat,
  encMsg,
  encString,
  encVarintField,
  getFirstMsg,
  getFirstVarint,
} from "./proto/wire.ts"

const A = { file_path: "/work/a.txt" }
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

function start(...runs: Step[][]) {
  const server = new FakeCursorServer(runs)
  const host = new FakeHost(server, "damaged", () => ({ text: "content" }))
  host.turnSignal = new AbortController().signal
  host.prompt("go")
  return { server, host }
}

for (const [kind, damaged] of [
  ["an MCP exec", (number: number, id: string) => damagedExec(number, id, "Read")],
  ["a shell exec", damagedShell],
] as const) {
  describe(`bidi: ${kind} with damaged input`, () => {
    test("after an abort in the same chunk: no event and no reply", async () => {
      const { server, host } = start([
        { frames: [text("now"), damaged(7, "a")], oneChunk: true },
        done,
      ])
      const turn = new AbortController()
      host.turnSignal = turn.signal
      const after: string[] = []
      await host.attempt(undefined, (ev) => {
        if (turn.signal.aborted) after.push(ev.type)
        if (ev.type === "text_delta") turn.abort()
      })
      expect(after.filter((type) => /tool_use|error/.test(type))).toEqual([])
      expect(server.replies).toEqual([])
      expect(host.toolRuns).toEqual([])
      expect(cursorBidiSessionKeysForTests()).toEqual([])
    })

    test("then a valid exec with its number: nothing runs", async () => {
      const { host } = start([{ frames: [damaged(7, "a"), exec(7, "b", "Read", A)] }, none])
      expect(errorOf(await host.turn())).toMatchObject({
        retryable: false,
        upstreamType: "cursor_exec_number_reused",
      })
      expect(host.toolRuns).toEqual([])
    })

    test("then a valid exec with its call id: it runs one time, with its own result", async () => {
      const { server, host } = start([
        { frames: [damaged(1, "a"), exec(2, "a", "Read", A)] },
        none,
        done,
      ])
      expect(textOf(await host.turn())).toBe("done")
      expect(host.toolRuns).toEqual([{ id: "a", name: "Read", input: A }])
      expect(server.replies.at(-1)).toEqual({ exec: 2, text: "content", isError: false })
      expect(JSON.stringify(host.messages)).not.toContain("damaged")
    })

    test("then a reconnect and a valid exec with its call id: it runs one time", async () => {
      const { server, host } = start(
        [{ frames: [damaged(1, "a")] }, { frames: [], close: true }],
        [{ frames: [exec(1, "a", "Read", A)] }, done],
      )
      expect(errorOf(await host.turn())).toMatchObject({
        retryable: true,
        upstreamType: "stream_closed_without_terminal",
      })
      expect(host.messages).toHaveLength(1)
      expect(textOf(await host.turn())).toBe("done")
      expect(host.toolRuns).toEqual([{ id: "a", name: "Read", input: A }])
      expect(server.replies.at(-1)).toEqual({ exec: 1, text: "content", isError: false })
    })
  })
}

/** The number 7 and one more byte that is missing. */
const CUT_NUMBER = new Uint8Array([0x08, 0x87])
const EMPTY = new Uint8Array(0)

describe("bidi: a request with a damaged exec number gets no reply", () => {
  const number = encVarintField(1, 7)
  const args = concat(encString(3, "a"), encString(5, "Read"))
  for (const [what, body] of [
    ["mcp_state, a cut number", [encMsg(36, EMPTY), CUT_NUMBER]],
    ["mcp_state, two numbers", [number, encVarintField(1, 8), encMsg(36, EMPTY)]],
    ["mcp_state, a number that is a string", [encString(1, "7"), encMsg(36, EMPTY)]],
    ["mcp_state and an MCP call in one request", [number, encMsg(36, EMPTY), encMsg(11, args)]],
    ["a kind with no handler, a cut number", [encMsg(17, EMPTY), CUT_NUMBER]],
    ["an MCP call, a cut number", [encMsg(11, args), CUT_NUMBER]],
  ] as const) {
    test(`${what}: the reply stops, and nothing goes on the wire`, async () => {
      const { server, host } = start([{ frames: [rawExec(...body)] }, none])
      expect(errorOf(await host.turn())).toMatchObject({
        retryable: false,
        upstreamType: "cursor_tool_call_mismatch",
      })
      expect(server.writes).toEqual([])
      expect(host.toolRuns).toEqual([])
      expect(cursorBidiSessionKeysForTests()).toEqual([])
    })
  }

  test("a damaged mcp_state after a tool exec with number 7: only the tool gets a reply", async () => {
    const { server, host } = start([
      { frames: [exec(7, "a", "Read", A), rawExec(encMsg(36, EMPTY), CUT_NUMBER)] },
      none,
    ])
    expect(errorOf(await host.turn())?.upstreamType).toBe("cursor_tool_call_mismatch")
    expect(server.replies).toEqual([{ exec: 7, text: "content", isError: false }])
    // The result and the end of that exec.
    expect(server.writes).toHaveLength(2)
  })

  test("valid: mcp_state with a good number, also with an unknown field, gets its answer", async () => {
    const { server, host } = start([
      {
        frames: [
          rawExec(encVarintField(1, 7), encMsg(36, EMPTY)),
          rawExec(encVarintField(1, 8), encMsg(36, EMPTY), encVarintField(99, 1)),
        ],
      },
      none,
      done,
    ])
    expect(textOf(await host.turn())).toBe("done")
    const numbers = server.writes.flatMap((payload) => {
      const reply = getFirstMsg(payload, 2)
      return reply && getFirstMsg(reply, 36) ? [getFirstVarint(reply, 1)] : []
    })
    expect(numbers).toEqual([7, 8])
  })
})

test("a damaged exec with the call id of a call that ran: an error, and a repeat gets the result", async () => {
  const { server, host } = start([
    { frames: [exec(1, "a", "Read", A), damagedExec(2, "a", "Read"), exec(3, "a", "Read", A)] },
    none,
    none,
    done,
  ])
  expect(textOf(await host.turn())).toBe("done")
  expect(host.toolRuns).toHaveLength(1)
  expect(server.replies.map((r) => [r.exec, r.isError])).toEqual([
    [1, false],
    [2, true],
    [3, false],
  ])
  expect(server.replies[2]!.text).toBe("content")
})

test("valid lists and maps with many entries keep all of them on the two paths", async () => {
  const list = Array.from({ length: 1000 }, (_, i) => (i % 2 ? i : `item ${i}`))
  const map = Object.fromEntries(list.map((item, i) => [`key ${i}`, item]))
  const input = { list, map, ...map }
  const args = entries(input)
  const unary = await runWire([frame(update(3, args)), frame(TURN_ENDED)])
  expect(unary.blocks).toEqual([call("A", input)])
  expect((await runBidi(inputExec(args))).ran).toEqual([call("A", input)])
})
