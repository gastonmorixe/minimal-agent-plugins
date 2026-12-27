import { expect, it } from "bun:test"

import { userText } from "@minimal-agent/core/plugin-api/llm/canonical-messages"
import { defaultCapabilities } from "@minimal-agent/core/plugin-api/llm/capabilities"

import type { ModelEntry } from "../lib/host-types.ts"

import { buildOpenAIResponsesBody } from "./request-body.ts"

const model = {
  id: "m",
  providerId: "openai",
  surfaceId: "openai-responses",
  displayName: "m",
  capabilities: defaultCapabilities(),
  pricing: { inputUSD: 0, outputUSD: 0, cacheWriteUSD: 0, cacheReadUSD: 0 },
} as ModelEntry

function call(id: string) {
  return { type: "tool_use" as const, id, name: "Read", input: {} }
}

function result(toolUseId: string) {
  return {
    type: "tool_result" as const,
    toolUseId,
    content: [{ type: "text" as const, text: `result ${toolUseId}` }],
  }
}

function wireCall(id: string) {
  return { type: "function_call" as const, call_id: id, name: "Read", arguments: "{}" }
}

it("keeps assistant text in order around consecutive calls and their results", () => {
  const body = buildOpenAIResponsesBody(
    {
      modelId: "m",
      messages: [
        {
          role: "assistant",
          content: [
            { type: "text", text: "First" },
            call("a"),
            call("b"),
            { type: "text", text: "Next" },
            call("c"),
          ],
        },
        { role: "tool", content: [result("a"), result("b"), result("c")] },
      ],
    },
    model,
  )
  expect(body.input).toEqual([
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "First" }] },
    wireCall("a"),
    wireCall("b"),
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Next" }] },
    wireCall("c"),
    { type: "function_call_output", call_id: "a", output: "result a" },
    { type: "function_call_output", call_id: "b", output: "result b" },
    { type: "function_call_output", call_id: "c", output: "result c" },
  ])
})

it("keeps adjacent assistant text in one message and preserves user and tool items", () => {
  const body = buildOpenAIResponsesBody(
    {
      modelId: "m",
      messages: [
        userText("Read"),
        { role: "assistant", content: [call("a")] },
        { role: "tool", content: [result("a")] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "One" },
            { type: "text", text: "Two" },
          ],
        },
      ],
    },
    model,
  )
  expect(body.input).toEqual([
    { type: "message", role: "user", content: [{ type: "input_text", text: "Read" }] },
    wireCall("a"),
    { type: "function_call_output", call_id: "a", output: "result a" },
    {
      type: "message",
      role: "assistant",
      content: [
        { type: "output_text", text: "One" },
        { type: "output_text", text: "Two" },
      ],
    },
  ])
})
