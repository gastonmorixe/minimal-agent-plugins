/**
 * Test helper: wire frames of Cursor tool calls, and runs of them through the
 * translator and the core assembler.
 *
 * @module __fixtures__/overlap-frames
 */

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"

import { assembleStreamedResponse } from "../../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"
import { connectFrameProto } from "../connect/stream.ts"
import { concat, encMsg, encString, encVarintField } from "../proto/wire.ts"
import { translateCursorStream } from "../response-stream.ts"

export type Input = Record<string, unknown>

/** The entries of a protobuf map of Value, in the key order of the object. */
export const mapEntries = (field: number, input: Input): Uint8Array[] =>
  Object.entries(input).map(([key, v]) => {
    const value =
      typeof v === "string" ? encString(3, v) : encMsg(5, concat(...mapEntries(1, v as Input)))
    return encMsg(field, concat(encString(1, key), encMsg(2, value)))
  })

/** McpArgs: the argument map (2), the call id (3), the provider (4) and the tool (5). */
export function mcpArgs(
  n: string,
  value?: string | Input,
  id = `call_${n}`,
  provider = "minimal-agent",
): Uint8Array {
  const input = typeof value === "string" ? { v: value } : (value ?? {})
  return concat(
    ...mapEntries(2, input),
    encString(3, id),
    encString(4, provider),
    encString(5, `Demo${n}`),
  )
}

/** One InteractionUpdate field with a call id (1) and an MCP ToolCall (2). */
export const toolUpdate = (field: number, n: string, value?: string | Input, id = `call_${n}`) =>
  encMsg(field, concat(encString(1, id), encMsg(2, encMsg(15, encMsg(1, mcpArgs(n, value))))))
export const started = (n: string, value?: string) => toolUpdate(2, n, value)
export const completed = (n: string, value?: string) => toolUpdate(3, n, value)
export const text = (value: string) => encMsg(1, encString(1, value))
export const TURN_ENDED = encMsg(14, new Uint8Array())

/** AgentServerMessage: one interaction_update with all the updates. */
export const frame = (...updates: Uint8Array[]) => encMsg(1, concat(...updates))
/** AgentServerMessage: exec_server_message with mcp_args. */
export const exec = (n: string, value?: string | Input, id?: string, provider?: string) =>
  encMsg(2, concat(encVarintField(1, 7), encMsg(11, mcpArgs(n, value, id, provider))))

/** The canonical events of the payloads, each in its own chunk. */
export async function translate(payloads: Uint8Array[]): Promise<CanonicalEvent[]> {
  async function* chunks() {
    for (const payload of payloads) yield connectFrameProto(payload)
  }
  const out: CanonicalEvent[] = []
  for await (const ev of translateCursorStream(chunks(), { modelId: "m", messageId: "m" })) {
    out.push(ev)
  }
  return out
}

/** The response that the core makes from canonical events. */
export async function assemble(events: CanonicalEvent[]) {
  async function* source() {
    yield* events
  }
  const gen = assembleStreamedResponse(source())
  let next = await gen.next()
  while (!next.done) next = await gen.next()
  return next.value
}

export const run = async (...payloads: Uint8Array[]) => assemble(await translate(payloads))
export const call = (n: string, input: Record<string, unknown>) => ({
  type: "tool_use" as const,
  id: `call_${n}`,
  name: `Demo${n}`,
  input,
})
export const A = call("A", { v: "a" })
export const B = call("B", { v: "b" })

/** The same updates in one frame, and in one frame for each update. */
export const LAYOUTS: Array<[string, (...updates: Uint8Array[]) => Uint8Array[]]> = [
  ["one frame", (...updates) => [frame(...updates)]],
  ["separate frames", (...updates) => updates.map((u) => frame(u))],
]

export const MISMATCH = { streamErrorType: "cursor_tool_call_mismatch", errorClass: "permanent" }
/** A start or a completion with no call id. */
export const anonymous = (field: 2 | 3, n: string, value?: string | Input) =>
  toolUpdate(field, n, value, "")

/** Run the frames from a server that then waits: a further read is an error. */
export function runWaiting(...payloads: Uint8Array[]) {
  async function* chunks() {
    for (const payload of payloads) yield connectFrameProto(payload)
    throw new Error("read after the last frame")
  }
  return assembleStreamedResponse(translateCursorStream(chunks(), { modelId: "m" }))
}

/** The response of {@link runWaiting}. */
export async function resultWaiting(...payloads: Uint8Array[]) {
  const gen = runWaiting(...payloads)
  let next = await gen.next()
  while (!next.done) next = await gen.next()
  return next.value
}

/** The end frame of the server with a Connect error. */
export function errorTrailer(code: string): Uint8Array {
  const framed = connectFrameProto(new TextEncoder().encode(JSON.stringify({ error: { code } })))
  framed[0] = 2
  return framed
}

/** Run wire frames, each in its own chunk. `trailer` comes after them. */
export async function runWire(payloads: Uint8Array[], trailer?: Uint8Array) {
  async function* chunks() {
    for (const payload of payloads) yield connectFrameProto(payload)
    if (trailer) yield trailer
  }
  const gen = assembleStreamedResponse(translateCursorStream(chunks(), { modelId: "m" }))
  let next = await gen.next()
  while (!next.done) next = await gen.next()
  return next.value
}
