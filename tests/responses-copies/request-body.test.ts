/**
 * One matrix for the four Responses request builders: assistant text stays on
 * its side of each function call.
 *
 * @module tests/responses-copies/request-body.test
 */

import { describe, expect, it } from "bun:test"

import {
  type CanonicalBlock,
  type CanonicalMessage,
  userText,
} from "@minimal-agent/core/plugin-api/llm/canonical-messages"
import { defaultCapabilities } from "@minimal-agent/core/plugin-api/llm/capabilities"

import { BUILDERS } from "./copies.ts"

const model = {
  id: "m",
  providerId: "test",
  surfaceId: "openai-responses",
  displayName: "m",
  capabilities: defaultCapabilities(),
  pricing: { inputUSD: 0, outputUSD: 0, cacheWriteUSD: 0, cacheReadUSD: 0 },
}

const text = (value: string): CanonicalBlock => ({ type: "text", text: value })
const call = (id: string): CanonicalBlock => ({ type: "tool_use", id, name: "Read", input: {} })
const results = (...ids: string[]): CanonicalMessage =>
  ({
    role: "tool",
    content: ids.map((id) => ({ type: "tool_result", toolUseId: id, content: [text(`r ${id}`)] })),
  }) as CanonicalMessage

const wireText = (...values: string[]) => ({
  type: "message",
  role: "assistant",
  content: values.map((value) => ({ type: "output_text", text: value })),
})
const wireCall = (id: string) => ({
  type: "function_call",
  call_id: id,
  name: "Read",
  arguments: "{}",
})
const wireResult = (id: string) => ({
  type: "function_call_output",
  call_id: id,
  output: `r ${id}`,
})

for (const [provider, build] of BUILDERS) {
  const input = (...messages: CanonicalMessage[]) =>
    build({ modelId: "m", messages }, model as unknown as Parameters<typeof build>[1]).input
  const assistant = (...content: CanonicalBlock[]) =>
    ({ role: "assistant", content }) as CanonicalMessage

  describe(`${provider}: order of assistant text and calls`, () => {
    it("text before the calls", () => {
      expect(input(assistant(text("A"), call("a"), call("b")), results("a", "b"))).toEqual([
        wireText("A"),
        wireCall("a"),
        wireCall("b"),
        wireResult("a"),
        wireResult("b"),
      ] as never)
    })

    it("text before, between and after the calls", () => {
      const message = assistant(text("A"), call("a"), text("B"), text("C"), call("b"), text("D"))
      expect(input(message, results("a", "b"))).toEqual([
        wireText("A"),
        wireCall("a"),
        wireText("B", "C"),
        wireCall("b"),
        wireText("D"),
        wireResult("a"),
        wireResult("b"),
      ] as never)
    })

    it("text only after the call, and text with no call", () => {
      expect(input(assistant(call("a"), text("A")), results("a"))).toEqual([
        wireCall("a"),
        wireText("A"),
        wireResult("a"),
      ] as never)
      expect(input(userText("Q"), assistant(text("A"), text("B")))).toEqual([
        { type: "message", role: "user", content: [{ type: "input_text", text: "Q" }] },
        wireText("A", "B"),
      ] as never)
    })

    it("media of a tool result still follows all tool outputs", () => {
      const image = { type: "image", source: { kind: "url", url: "https://example.test/i.png" } }
      const tool = {
        role: "user",
        content: [
          { type: "tool_result", toolUseId: "a", content: [text("r a"), image] },
          { type: "tool_result", toolUseId: "b", content: [text("r b")] },
        ],
      } as CanonicalMessage
      const items = input(assistant(text("A"), call("a"), call("b")), tool)
      expect((items as Array<{ type: string }>).map((i) => i.type)).toEqual([
        "message",
        "function_call",
        "function_call",
        "function_call_output",
        "function_call_output",
        "message",
      ])
    })
  })
}
