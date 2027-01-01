/**
 * A damaged exec request that `mcp-exec-guard` does not answer: a native one,
 * and one with a damaged exec number or call id.
 *
 * @module ma-llm-cursor-plugin/bidi-input-fault.test
 */

import { describe, expect, test } from "bun:test"

import {
  bytes,
  entries,
  exec,
  execBody,
  runBidi,
  wrongLength,
} from "./__fixtures__/input-frames.ts"
import { useNoCarryFiles } from "./__fixtures__/no-carry-files.ts"
import type { HostCall } from "./bidi-turn.ts"
import { concat, encMsg, encString, encVarintField } from "./proto/wire.ts"
import { CursorBidiEnvelopeTranslator } from "./response-stream-bidi.ts"

useNoCarryFiles()

const envelope = (payload: Uint8Array) => ({
  flags: 0,
  compressed: false,
  endStream: false,
  payload,
  rawPayload: payload,
})
const BAD = encMsg(2, bytes(0xff))
const cutShell = (field: number) =>
  encMsg(field, concat(encString(4, "call_S"), wrongLength(1, encString(1, "ls").subarray(2), 5)))

test("a damaged native exec gets an error on its number, and no call starts", async () => {
  for (const field of [2, 14]) {
    const run = await runBidi(encMsg(2, concat(encVarintField(1, 7), cutShell(field))))
    expect(run).toEqual({
      ran: [],
      started: false,
      failure: undefined,
      idle: false,
      replies: [{ id: 7, isError: true }],
    })
  }
})

test("a damaged exec number or call id stops the reply, and nothing is sent", async () => {
  const args = execBody(entries({ v: "a" })).subarray(2)
  const lostId = encMsg(11, concat(BAD, bytes(0x1a, 1, 0xff)))
  for (const body of [concat(encString(1, "7"), args), concat(encVarintField(1, 7), lostId)]) {
    const run = await runBidi(encMsg(2, body))
    expect(run).toMatchObject({ ran: [], started: false, idle: false, replies: [] })
    expect(run.failure).toMatchObject({
      retryable: false,
      upstreamType: "cursor_tool_call_mismatch",
      cause: { errorClass: "permanent" },
    })
  }
})

test("the turn has no record of the damaged call, so the same id can run after it", () => {
  const turnCalls: HostCall[] = []
  const translator = new CursorBidiEnvelopeTranslator({ modelId: "m", turnCalls })
  const damaged = translator.push(envelope(exec(BAD)))
  expect(damaged).toMatchObject({ events: [], streamEnded: false, pauseForToolUse: false })
  expect(damaged.reply).toMatchObject({ exec: { id: 7 }, result: { isError: true } })
  expect(turnCalls).toEqual([])
  const again = concat(encVarintField(1, 8), execBody(entries({ v: "a" })).subarray(2))
  const valid = translator.push(envelope(encMsg(2, again)))
  expect(valid.pauseForToolUse).toBe(true)
  expect(turnCalls).toHaveLength(1)
})

test("a damaged exec with the number of a call that ran stops the reply", () => {
  const translator = new CursorBidiEnvelopeTranslator({ modelId: "m", turnCalls: [] })
  translator.push(envelope(exec(entries({ v: "a" }))))
  translator.recordResult({ text: "done", isError: false })
  translator.clearAfterMcpReply()
  const { events, reply, streamEnded } = translator.push(envelope(exec(BAD)))
  expect([reply, streamEnded]).toEqual([undefined, true])
  expect(events).toMatchObject([{ upstreamType: "cursor_exec_number_reused" }])
})

describe("an exec number that a damaged request used", () => {
  const VALID = exec(entries({ v: "a" }))
  /** An MCP request, a native one, and one with a wrong type. */
  const DAMAGED: Array<[string, Uint8Array]> = [
    ["MCP", exec(BAD)],
    ["shell", encMsg(2, concat(encVarintField(1, 7), cutShell(2)))],
    ["the body 08 07 10 01", encMsg(2, bytes(8, 7, 0x10, 1))],
  ]
  for (const [name, damaged] of DAMAGED) {
    test(`${name}, then a valid request with that number: it does not run`, () => {
      const turnCalls: HostCall[] = []
      const translator = new CursorBidiEnvelopeTranslator({ modelId: "m", turnCalls })
      expect(translator.push(envelope(damaged)).reply?.exec.id).toBe(7)
      const next = translator.push(envelope(VALID))
      expect(next).toMatchObject({
        events: [{ type: "stream_error", upstreamType: "cursor_exec_number_reused" }],
        streamEnded: true,
        pauseForToolUse: false,
      })
      expect(turnCalls).toEqual([])
    })

    test(`${name}, two times: each one gets the same error reply`, () => {
      const translator = new CursorBidiEnvelopeTranslator({ modelId: "m", turnCalls: [] })
      const first = translator.push(envelope(damaged)).reply
      const second = translator.push(envelope(damaged))
      expect(first?.result.isError).toBe(true)
      expect(second.reply?.result).toEqual(first!.result)
      expect(second.reply?.exec.id).toBe(7)
      expect([second.events, second.streamEnded]).toEqual([[], false])
    })
  }
})

test("each native kind with a wrong type gets a reply, and the turn goes on", async () => {
  for (const no of [2, 3, 4, 5, 7, 8, 9, 14, 20]) {
    const run = await runBidi(encMsg(2, concat(encVarintField(1, 7), encVarintField(no, 1))))
    expect(run, `${no}`).toMatchObject({
      ran: [],
      started: false,
      failure: undefined,
      idle: false,
      replies: [{ id: 7, isError: true }],
    })
  }
})

test("a native request with damage after it gets an error, and nothing runs", async () => {
  for (const no of [2, 3, 4, 5, 7, 8, 9, 14, 20]) {
    const valid = encMsg(2, concat(encVarintField(1, 7), encMsg(no, encString(1, "x"))))
    for (const tail of [bytes(0xff), bytes(0x9a), bytes(0x9a, 6), bytes(0x9a, 6, 5, 1)]) {
      const run = await runBidi(concat(valid, tail))
      expect(run, `${no}`).toMatchObject({
        ran: [],
        started: false,
        failure: undefined,
        idle: false,
        replies: [{ id: 7, isError: true }],
      })
    }
  }
})

test("lost bytes after a state request, a KV or a query stop the reply", async () => {
  const state = encMsg(2, concat(encVarintField(1, 7), encMsg(36, encString(1, "x"))))
  const kv = encMsg(4, concat(encVarintField(1, 3), encMsg(2, encString(1, "blob"))))
  const query = encMsg(7, concat(encVarintField(1, 3), encMsg(2, new Uint8Array())))
  for (const message of [state, kv, query]) {
    const run = await runBidi(concat(message, bytes(0xff)))
    expect(run).toMatchObject({ ran: [], started: false, idle: false, replies: [] })
    expect(run.failure).toMatchObject({ upstreamType: "cursor_tool_call_mismatch" })
  }
})
