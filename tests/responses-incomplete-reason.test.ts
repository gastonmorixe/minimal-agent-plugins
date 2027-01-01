/**
 * `response.incomplete` in the five Responses parsers: an incomplete reply
 * with a new reason or no details is not the same as an unknown stop reason.
 *
 * @module tests/responses-incomplete-reason.test
 */

import { describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"

import { translateOpenAIResponsesStream as grok } from "../ma-llm-grok-plugin/responses/response-stream.ts"
import { translateOpenAIResponsesStream as meta } from "../ma-llm-meta-plugin/responses/response-stream.ts"
import { translateOpenAIResponsesStream as openai } from "../ma-llm-openai-plugin/responses/response-stream.ts"
import { translateOpenAIResponsesStream as go } from "../ma-llm-opencode-go-plugin/responses/response-stream.ts"
import { translateOpenAIResponsesStream as zen } from "../ma-llm-opencode-zen-plugin/responses/response-stream.ts"

type Translate = (source: AsyncIterable<never>) => AsyncIterable<CanonicalEvent>

const PARSERS = Object.entries({ openai, grok, meta, "opencode-go": go, "opencode-zen": zen })

async function end(translate: Translate, incomplete_details: unknown) {
  async function* source() {
    yield { type: "response.created", response: { id: "r", model: "m" } } as never
    yield {
      type: "response.incomplete",
      response: { id: "r", status: "incomplete", incomplete_details },
    } as never
  }
  const out: CanonicalEvent[] = []
  for await (const e of translate(source())) out.push(e)
  expect(out.at(-1)?.type).toBe("message_stop")
  const delta = out.find((e) => e.type === "message_delta")
  return [delta?.stopReason, delta?.stopDetails]
}

for (const [name, parser] of PARSERS) {
  const translate = parser as unknown as Translate
  describe(`${name}: response.incomplete`, () => {
    it("a new reason", async () => {
      expect(await end(translate, { reason: "new_limit" })).toEqual([
        "error",
        { type: "response_incomplete", message: "new_limit" },
      ])
    })

    it("no details", async () => {
      for (const details of [undefined, null, {}, { reason: null }]) {
        expect(await end(translate, details)).toEqual(["error", { type: "response_incomplete" }])
      }
    })

    it("control: the known reasons do not change", async () => {
      expect(await end(translate, { reason: "max_output_tokens" })).toEqual(["max_tokens", null])
      expect(await end(translate, { reason: "content_filter" })).toEqual(["refusal", null])
    })
  })
}
