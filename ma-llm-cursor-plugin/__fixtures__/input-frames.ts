/**
 * Test helper: tool input as wire bytes, also damaged bytes, and a run of an
 * exec request on the bidi path with a server that waits for the reply.
 *
 * @module __fixtures__/input-frames
 */

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"

import { runCursorBidi } from "../bidi-run.ts"
import { connectFrameProto, parseConnectFrames } from "../connect/stream.ts"
import { resetCursorBidiSessionsForTests } from "../cursor-bidi-session.ts"
import type { NetworkClient, NetworkResponse } from "../lib/net-types.ts"
import {
  concat,
  encKey,
  encMsg,
  encString,
  encVarint,
  encVarintField,
  getFirstMsg,
  getFirstVarint,
} from "../proto/wire.ts"

import { assemble, frame, TURN_ENDED, text } from "./overlap-frames.ts"

export const bytes = (...values: number[]) => new Uint8Array(values)

/** A google.protobuf.Value, as a protobuf library writes it. */
export function value(v: unknown): Uint8Array {
  if (v === null) return bytes(0x08, 0)
  if (typeof v === "string") return encString(3, v)
  if (typeof v === "boolean") return bytes(0x20, v ? 1 : 0)
  if (typeof v === "number") {
    const out = new Uint8Array(9)
    out[0] = 0x11
    new DataView(out.buffer).setFloat64(1, v, true)
    return out
  }
  if (Array.isArray(v)) return encMsg(6, concat(...v.map((item) => encMsg(1, value(item)))))
  return encMsg(5, concat(...Object.entries(v as object).map(([k, x]) => entry(k, value(x), 1))))
}

/** One map entry. `field` is 2 for the arguments of a call, and 1 in a Struct. */
export const entry = (key: string, body: Uint8Array, field = 2) =>
  encMsg(field, concat(encString(1, key), encMsg(2, body)))
export const entries = (input: Record<string, unknown>) =>
  concat(...Object.entries(input).map(([key, v]) => entry(key, value(v))))

/** A length-delimited field with a length that is wrong by `delta`. */
export const wrongLength = (field: number, body: Uint8Array, delta: number) =>
  concat(encKey(field, 2), encVarint(body.length + delta), body)

/** McpArgs with these bytes as its arguments. */
export const mcpArgs = (args: Uint8Array, n = "A") =>
  concat(args, encString(3, `call_${n}`), encString(4, "minimal-agent"), encString(5, `Demo${n}`))
export const update = (field: 2 | 3, args: Uint8Array, n = "A") =>
  encMsg(
    field,
    concat(encString(1, `call_${n}`), encMsg(2, encMsg(15, encMsg(1, mcpArgs(args, n))))),
  )
export const execBody = (args: Uint8Array, n = "A") =>
  concat(encVarintField(1, 7), encMsg(11, mcpArgs(args, n)))
export const exec = (args: Uint8Array, n = "A") => encMsg(2, execBody(args, n))

const request: CanonicalRequest = {
  modelId: "cursor-auto",
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  tools: ["DemoA", "DemoB"].map((name) => ({
    name,
    description: name,
    inputSchema: { type: "object", properties: {} },
  })),
}

/**
 * Run one payload on the bidi path. The server ends the turn after the client
 * closes an exec. `replies` has the exec number of each result on the wire, and
 * if it is an error. `idle` is true when the client neither ran nor replied.
 */
export async function runBidi(payload: Uint8Array) {
  const replies: Array<{ id: number | undefined; isError: boolean }> = []
  let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined
  const end = () => {
    ctrl?.enqueue(connectFrameProto(frame(text("after"), TURN_ENDED)))
    ctrl?.close()
    ctrl = undefined
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller
      controller.enqueue(connectFrameProto(payload))
    },
  })
  const response: NetworkResponse = {
    status: 200,
    headers: new Headers({ "content-type": "application/connect+proto" }),
    body,
    transport: { id: "test", protocol: "h2" },
    ok: true,
    text: async () => "",
    json: async <T>() => ({}) as T,
    writeRequestBody(chunk) {
      for (const { payload: sent } of parseConnectFrames(chunk)) {
        const result = getFirstMsg(sent, 2)
        if (result) {
          const mcp = getFirstMsg(result, 11)
          const isError = mcp ? getFirstMsg(mcp, 2) !== undefined : true
          replies.push({ id: getFirstVarint(result, 1), isError })
        }
        const control = getFirstMsg(sent, 5)
        const thrown = control && getFirstMsg(control, 2)
        if (thrown) replies.push({ id: getFirstVarint(thrown, 1), isError: true })
        if (control) end()
      }
    },
    endRequestBody() {},
  }
  const client: NetworkClient = { request: async () => response }
  let idle = false
  const timer = setTimeout(() => {
    idle = ctrl !== undefined
    end()
  }, 60)
  const events: CanonicalEvent[] = []
  try {
    for await (const ev of runCursorBidi(request, { id: "cursor-auto" } as never, {
      url: "https://example.test/agent.v1.AgentService/Run",
      headers: {},
      initialRunBody: bytes(0),
      sessionId: "input-fault",
      modelId: "cursor-auto",
      networkClient: client,
    })) {
      events.push(ev)
    }
  } finally {
    clearTimeout(timer)
    resetCursorBidiSessionsForTests()
  }
  const failure = events.find((ev) => ev.type === "stream_error")
  const ran = failure ? [] : (await assemble(events)).blocks.filter((b) => b.type === "tool_use")
  return { ran, replies, failure, idle, started: events.some((ev) => ev.type === "tool_use_start") }
}
