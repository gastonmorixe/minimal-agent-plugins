/**
 * The title plugin and a reply that closed before its end. Only the error text
 * reaches the plugin. So this test takes the text from the real translators: a
 * new text must not make title calls with no limit.
 *
 * @module tests/title-cut-stream.test
 */

import { expect, it } from "bun:test"

import { translateAnthropicStream } from "@minimal-agent/core/plugin-api/llm/anthropic-stream"
import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import { translateOpenAIChatStream } from "@minimal-agent/core/plugin-api/llm/openai-chat"

import { translateAntigravityStream } from "../ma-llm-antigravity-plugin/response-stream.ts"
import { translateOpenAIResponsesStream } from "../ma-llm-openai-plugin/responses/response-stream.ts"
import { classifyFailure } from "../ma-title-plugin/lib/retry.ts"

async function* source(events: unknown[]): AsyncIterable<never> {
  for (const event of events) yield event as never
}

/** The class of a title call whose stream ended like this. */
async function classOf(stream: AsyncIterable<CanonicalEvent>) {
  let detail = ""
  for await (const ev of stream) {
    if (ev.type === "stream_error") detail = (ev.cause as Error).message
  }
  expect(detail).toMatch(/closed|empty reply/)
  return classifyFailure({ kind: "result", stopReason: "error", reason: "transport", detail })
}

const START = { type: "message_start", message: { id: "m", model: "m" } }
const CHAT_THOUGHT = { id: "c", choices: [{ index: 0, delta: { reasoning_content: "hmm" } }] }
const THOUGHT = { candidates: [{ content: { parts: [{ text: "hmm", thought: true }] } }] }

it("a cut uses an attempt, so the title stops after 2 requests", async () => {
  expect(await classOf(translateAnthropicStream(source([START])))).toBe("final")
  expect(await classOf(translateAnthropicStream(source([])))).toBe("final")
  expect(await classOf(translateOpenAIChatStream(source([CHAT_THOUGHT])))).toBe("final")
  expect(await classOf(translateOpenAIChatStream(source([])))).toBe("final")
  expect(
    await classOf(translateAntigravityStream(source([{ response: THOUGHT }]), { modelId: "m" })),
  ).toBe("final")
  expect(await classOf(translateAntigravityStream(source([]), { modelId: "m" }))).toBe("final")
})

it("control: a cut that always had the backoff keeps it", async () => {
  expect(await classOf(translateOpenAIResponsesStream(source([])))).toBe("transient")
  for (const detail of [
    "Delta proxy stream closed with no finish_reason and no delta.done",
    "HTTP/2 stream closed before end",
    // Only the start of the text counts: here the text of a server has it.
    "OpenAI API 503: Chat stream closed with an error",
  ]) {
    const failure = { kind: "result", stopReason: "error", reason: "transport", detail } as const
    expect(classifyFailure(failure)).toBe("transient")
  }
})
