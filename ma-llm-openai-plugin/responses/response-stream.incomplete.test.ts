import { describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"

import { type OpenAIResponsesEvent, translateOpenAIResponsesStream } from "./response-stream.ts"

const created = { type: "response.created", response: { id: "r", model: "m" } }
const completed = { type: "response.completed", response: { id: "r", status: "completed" } }
const capped = {
  type: "response.incomplete",
  response: { id: "r", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
}

function call(index: number, args: string, status = "completed") {
  const item = { id: `fc_${index}`, call_id: `call_${index}`, type: "function_call", name: "Test" }
  return [
    { type: "response.output_item.added", output_index: index, item },
    {
      type: "response.output_item.done",
      output_index: index,
      item: { ...item, arguments: args, status },
    },
  ]
}

async function replay(events: object[], strict: boolean) {
  async function* source() {
    for (const event of events) yield event as OpenAIResponsesEvent
  }
  const out: CanonicalEvent[] = []
  const schemas = strict ? new Map([["Test", { type: "object", properties: {} }]]) : undefined
  for await (const e of translateOpenAIResponsesStream(source(), schemas)) out.push(e)
  return out
}

for (const strict of [true, false]) {
  describe(`Responses interrupted tool batch, strict=${strict}`, () => {
    for (const [reason, args, status] of [
      ["cut JSON", '{"private":', "completed"],
      ["cut item", '{"private":1}', "incomplete"],
      ["not an object", '["private"]', "completed"],
    ] as const) {
      const items = [created, ...call(0, "{}"), ...call(1, args, status)]
      it(`${reason}: a token cap discards the batch even after a completed call`, async () => {
        const events = await replay([...items, capped], strict)
        expect(events.filter((e) => e.type === "tool_use_stop").map((e) => e.index)).toEqual([0])
        expect(events.find((e) => e.type === "message_delta")).toMatchObject({
          stopReason: "max_tokens",
          truncatedToolBatch: true,
        })
        expect(events.at(-1)?.type).toBe("message_stop")
      })
      it(`${reason}: a completed response reports one error without any argument text`, async () => {
        const events = await replay([...items, completed], strict)
        expect(events.filter((e) => e.type === "tool_use_stop").map((e) => e.index)).toEqual([0])
        expect(events.at(-1)).toMatchObject({ type: "stream_error", retryable: false })
        expect(events.some((e) => e.type === "message_stop")).toBe(false)
        const err = events.find((e) => e.type === "stream_error")
        expect(String(err?.cause)).toContain("not run")
        expect(String(err?.cause)).not.toContain("private")
      })
    }
    it("keeps a completed call at the token cap when no tool was cut", async () => {
      const events = await replay([created, ...call(0, "{}"), capped], strict)
      expect(events.filter((e) => e.type === "tool_use_stop")).toHaveLength(1)
      expect(events.find((e) => e.type === "message_delta")?.truncatedToolBatch).not.toBe(true)
    })
    it("does not treat an open call as complete on a completed response", async () => {
      const [added] = call(0, "{}")
      const events = await replay([created, added!, completed], strict)
      expect(events.at(-1)).toMatchObject({ type: "stream_error", retryable: false })
    })
    it("keeps the provider error when a cut item precedes response.failed", async () => {
      const failed = {
        type: "response.failed",
        response: { error: { code: "insufficient_quota" } },
      }
      const events = await replay([created, ...call(0, "{}", "incomplete"), failed], strict)
      expect(events.at(-1)).toMatchObject({ type: "stream_error", category: "billing" })
      expect(events.filter((e) => e.type === "stream_error")).toHaveLength(1)
    })
    it("never marks an incomplete call as executable on EOF", async () => {
      const events = await replay([created, ...call(0, "{}", "incomplete")], strict)
      expect(events.some((e) => e.type === "tool_use_stop")).toBe(false)
      expect(events.at(-1)?.type).toBe("stream_error")
    })
  })
}
