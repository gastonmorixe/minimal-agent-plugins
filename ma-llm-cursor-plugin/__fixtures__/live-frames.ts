/**
 * Test helper: the wire frames of a recorded reply.
 *
 * @module __fixtures__/live-frames
 */

import { connectFrameProto } from "../connect/stream.ts"
import { concat, encMsg, encString, encVarintField } from "../proto/wire.ts"

const update = (field: number, body: Uint8Array) => encMsg(1, encMsg(field, body))

/** One event of a recording. The recordings have no private text and no real ids. */
export type LiveEvent = {
  t: number
  event: string
  id?: string | number
  tool?: string | null
  input?: Record<string, string> | null
  text?: string
  chars?: number
  error?: { code: string }
}

/** Make the wire frame of one recorded event again. */
export function liveFrame(ev: LiveEvent): Uint8Array {
  const args = concat(
    ...Object.entries(ev.input ?? {}).map(([k, v]) =>
      encMsg(2, concat(encString(1, k), encMsg(2, encString(3, v)))),
    ),
    encString(3, String(ev.id)),
    encString(4, "minimal-agent"),
    encString(5, ev.tool ?? ""),
  )
  const toolCall = ev.tool ? encMsg(15, encMsg(1, args)) : encMsg(44, encString(1, "x"))
  const tool = concat(encString(1, String(ev.id)), encMsg(2, toolCall))
  const numbered = /^(interaction|server_field)_(\d+)$/.exec(ev.event)
  if (numbered) {
    const body = encMsg(Number(numbered[2]), encString(1, "x"))
    return connectFrameProto(numbered[1] === "interaction" ? encMsg(1, body) : body)
  }
  switch (ev.event) {
    case "heartbeat":
      return connectFrameProto(update(13, new Uint8Array()))
    case "thinking_delta":
      return connectFrameProto(update(4, encString(1, "x".repeat(ev.chars ?? 1))))
    case "text_delta":
      return connectFrameProto(update(1, encString(1, ev.text ?? "")))
    case "token_delta":
      return connectFrameProto(update(8, encVarintField(1, 1)))
    case "turn_ended":
      return connectFrameProto(update(14, new Uint8Array()))
    case "tool_call_started":
      return connectFrameProto(update(2, tool))
    case "tool_call_completed":
      return connectFrameProto(update(3, tool))
    case "exec_request":
      return connectFrameProto(encMsg(2, concat(encVarintField(1, 1), encMsg(11, args))))
    case "exec_server_message":
      return connectFrameProto(encMsg(2, encMsg(36, encString(1, "minimal-agent"))))
    case "kv_set":
      return connectFrameProto(encMsg(4, encVarintField(1, 1)))
    case "conversation_checkpoint_update":
      return connectFrameProto(encMsg(3, new Uint8Array()))
    case "end_stream": {
      const error = { code: ev.error?.code, message: "KV stream closed" }
      const framed = connectFrameProto(new TextEncoder().encode(JSON.stringify({ error })))
      framed[0] = 2
      return framed
    }
    default:
      throw new Error(`no frame for ${ev.event}`)
  }
}
