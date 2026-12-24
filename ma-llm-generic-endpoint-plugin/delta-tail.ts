/**
 * Content of a delta reply that comes after its `finish_reason` or `[DONE]`.
 *
 * The user must see it, and the committed session state must agree with it. So
 * it goes through the translator of the reply. This module makes the chunks and
 * the `message_delta` that the translator needs for that.
 *
 * @module llm/providers/generic-endpoint/delta-tail
 */

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import {
  type OpenAIChatChunk,
  translateOpenAIChatStream,
} from "@minimal-agent/core/plugin-api/llm/openai-chat"

import type { StreamedToolCall } from "./delta-codec.ts"
import { one } from "./delta-sse.ts"

/** The canonical event with the stop reason and the usage. */
export type MessageDelta = Extract<CanonicalEvent, { type: "message_delta" }>

type Delta = NonNullable<OpenAIChatChunk["choices"]>[number]["delta"]

/** True when the arguments are complete JSON. A tool with no input can send none. */
function isCompleteJson(text: string): boolean {
  if (text.trim() === "") return true
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/** Follows the end of one reply. */
export class LateContent {
  /** True after the first `finish_reason` or `[DONE]`. */
  complete = false
  /** True when a chunk after that point had content, a finish reason or usage. */
  changed = false
  private last: OpenAIChatChunk | undefined
  private finish: string | null = null
  private usage: OpenAIChatChunk["usage"]
  private readonly lateTools = new Set<number>()

  /** Read one chunk of the reply. */
  observe(chunk: OpenAIChatChunk): void {
    this.last = chunk
    const choice = chunk.choices?.[0]
    if (chunk.usage) this.usage = chunk.usage
    if (this.complete) {
      if (choice || chunk.usage) this.changed = true
      for (const tc of choice?.delta?.tool_calls ?? []) this.lateTools.add(tc.index ?? 0)
    }
    if (choice?.finish_reason) {
      this.finish = choice.finish_reason
      this.complete = true
    }
  }

  /** A chunk of this reply with no choice, or with one choice. */
  chunk(delta?: Delta, finishReason: string | null = null): OpenAIChatChunk {
    return {
      id: this.last?.id ?? "",
      object: "chat.completion.chunk",
      created: this.last?.created ?? 0,
      model: this.last?.model ?? "",
      choices: delta ? [{ index: 0, delta, finish_reason: finishReason }] : [],
    }
  }

  /** The `message_delta` of the reply up to now, before the translator ends. */
  async messageDelta(calls: ReadonlyMap<number, StreamedToolCall>): Promise<MessageDelta> {
    const toolCalls = [...calls.values()].map(({ index, id }) => ({ index, id }))
    const finish = this.lateTools.size > 0 && this.finish === "stop" ? "tool_calls" : this.finish
    const chunk = { ...this.chunk({ tool_calls: toolCalls }, finish), usage: this.usage }
    for await (const event of translateOpenAIChatStream(one(chunk))) {
      if (event.type === "message_delta") return event
    }
    throw new Error("the chat translator gave no message_delta")
  }

  /**
   * The chunk that closes the late blocks, or `undefined` when there is none. A
   * late tool call gives the reason `tool_calls`. If its arguments were cut, the
   * reason is `length`, so that core does not run it.
   */
  closingChunk(
    calls: ReadonlyMap<number, StreamedToolCall>,
    stored: boolean,
  ): OpenAIChatChunk | undefined {
    if (!this.changed) return undefined
    let reason = this.finish
    const canRun = reason === null ? stored : reason === "stop" || reason === "tool_calls"
    if (this.lateTools.size > 0 && canRun) {
      const whole = [...this.lateTools].every((i) => isCompleteJson(calls.get(i)?.arguments ?? ""))
      reason = whole ? "tool_calls" : "length"
    }
    return reason === null ? undefined : this.chunk({}, reason)
  }
}
