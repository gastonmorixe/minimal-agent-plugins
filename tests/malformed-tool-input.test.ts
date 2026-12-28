/**
 * Tool arguments that are not a JSON object, for each wire format but Anthropic
 * (`anthropic-tool-input.test.ts`). No tool runs with an input that the model did not send.
 *
 * Chat, the Chat delta codec, Ollama and Gemini: the block has the input `{}` and the
 * response names the call in `toolInputFaults`, so core gives the model an
 * error result. Responses: the translator refuses the full reply.
 *
 * @module tests/malformed-tool-input.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import {
  type OpenAIChatChunk,
  translateOpenAIChatStream,
} from "@minimal-agent/core/plugin-api/llm/openai-chat"
import { chatReplyComplete, parseSse } from "@minimal-agent/core/plugin-api/utils/sse-parser"

import {
  type GeminiSseFrame,
  translateAntigravityStream,
} from "../ma-llm-antigravity-plugin/response-stream.ts"
import { translateDeltaStream } from "../ma-llm-generic-endpoint-plugin/delta-codec.ts"
import {
  type OllamaChatChunk,
  translateOllamaStream,
} from "../ma-llm-ollama-plugin/response-stream.ts"
import { translateOpenAIResponsesStream as translateOpenAI } from "../ma-llm-openai-plugin/responses/response-stream.ts"
import { assembleStreamedResponse } from "../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"
import { resetStreamDeltaAccumulator } from "../node_modules/@minimal-agent/core/src/llm/transport/stream-delta.ts"

import { TRANSLATORS } from "./responses-copies/copies.ts"

afterEach(() => resetStreamDeltaAccumulator())

async function* list<T>(items: readonly T[]): AsyncIterable<T> {
  yield* items
}

async function assemble(events: AsyncIterable<CanonicalEvent>) {
  const gen = assembleStreamedResponse(events)
  let next = await gen.next()
  while (!next.done) next = await gen.next()
  return next.value
}

const ollama = (...args: unknown[]) =>
  translateOllamaStream(
    list([
      {
        model: "m",
        message: {
          role: "assistant",
          content: "",
          tool_calls: args.map((value) => ({ function: { name: "Probe", arguments: value } })),
        },
        done: true,
        done_reason: "stop",
      },
    ] as unknown as OllamaChatChunk[]),
  )

const gemini = (...args: unknown[]) =>
  translateAntigravityStream(
    list([
      {
        response: {
          candidates: [
            {
              content: {
                parts: args.map((value) => ({ functionCall: { name: "Probe", args: value } })),
              },
              finishReason: "STOP",
            },
          ],
        },
      },
    ] as unknown as GeminiSseFrame[]),
    { modelId: "m" },
  )

const inputs = (response: Awaited<ReturnType<typeof assemble>>) =>
  response.blocks.flatMap((b) => (b.type === "tool_use" ? [b.input] : []))
const faults = (response: Awaited<ReturnType<typeof assemble>>) =>
  response.toolInputFaults?.map((f) => f.got)

/** The wire bytes of a Chat reply with one call for each entry of `args`. */
const chatBytes = (args: readonly string[], finish = "tool_calls") => {
  const chunk = (delta: object, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({ id: "c", model: "m", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
  const calls = args.map((value, index) =>
    chunk({
      tool_calls: [{ index, id: `call_${index}`, function: { name: "Probe", arguments: value } }],
    }),
  )
  return new Response(`${calls.join("")}${chunk({}, finish)}data: [DONE]\n\n`).body
}

const plainChat = (args: readonly string[], finish?: string) =>
  translateOpenAIChatStream(
    parseSse<OpenAIChatChunk>(chatBytes(args, finish) as ReadableStream<Uint8Array>, {
      stopAfter: chatReplyComplete,
    }),
  )

const deltaChat = (args: readonly string[], finish?: string) =>
  translateDeltaStream({
    body: chatBytes(args, finish),
    response: { headers: new Headers() },
    req: { model: "m", messages: [] },
    model: { id: "m" },
    ctx: { sessionId: "malformed" },
  } as unknown as Parameters<typeof translateDeltaStream>[0])

for (const [name, chat] of [
  ["Chat", plainChat],
  ["Chat delta codec", deltaChat],
] as const) {
  describe(`${name} arguments`, () => {
    for (const [value, got] of [
      ['{"x":', "invalid JSON"],
      ["null", "null"],
      ["[1]", "array"],
      ['"a"', "string"],
      ["3", "number"],
    ] as const) {
      it(`${value} is a fault, and the valid call is not`, async () => {
        const response = await assemble(chat([value, '{"n":1}']))
        expect(inputs(response)).toEqual([{}, { n: 1 }])
        expect(faults(response)).toEqual([got])
        const cut = await assemble(chat(['{"n":1}', value], "length"))
        expect(cut.truncatedToolBatch).toBe(true)
      })
    }

    it("empty arguments are {}", async () => {
      const response = await assemble(chat(["", " "]))
      expect(inputs(response)).toEqual([{}, {}])
      expect(response.toolInputFaults).toBeUndefined()
    })
  })
}

describe("Ollama arguments", () => {
  for (const [value, got] of [
    ['{"x":', "invalid JSON"],
    ["null", "null"],
    ["[1]", "array"],
    ['"a"', "string"],
    ["3", "number"],
    [[1], "array"],
    [3, "number"],
  ] as const) {
    it(`${JSON.stringify(value)} is a fault, and the valid call is not`, async () => {
      const response = await assemble(ollama(value, { n: 1 }))
      expect(inputs(response)).toEqual([{}, { n: 1 }])
      expect(faults(response)).toEqual([got])
    })
  }

  it("no arguments are {}, and an object as text is read", async () => {
    const response = await assemble(ollama(undefined, null, "", " ", {}, '{"n":1}'))
    expect(inputs(response)).toEqual([{}, {}, {}, {}, {}, { n: 1 }])
    expect(response.toolInputFaults).toBeUndefined()
  })
})

describe("Gemini arguments", () => {
  for (const [value, got] of [
    [[1], "array"],
    ['{"x":', "string"],
    [3, "number"],
  ] as const) {
    it(`${JSON.stringify(value)} is a fault, and the valid call is not`, async () => {
      const response = await assemble(gemini(value, { n: 1 }))
      expect(inputs(response)).toEqual([{}, { n: 1 }])
      expect(faults(response)).toEqual([got])
    })
  }

  it("no arguments are {}", async () => {
    const response = await assemble(gemini(undefined, {}))
    expect(inputs(response)).toEqual([{}, {}])
    expect(response.toolInputFaults).toBeUndefined()
  })
})

describe("Responses arguments", () => {
  const item = (value: string) => ({
    type: "function_call",
    id: "fc",
    call_id: "call_0",
    name: "Probe",
    arguments: value,
    status: "completed",
  })
  const reply = (value: string, last: object) =>
    list([
      { type: "response.created", response: { id: "r", model: "m" } },
      { type: "response.output_item.added", output_index: 0, item: item("") },
      { type: "response.output_item.done", output_index: 0, item: item(value) },
      last,
    ] as Array<{ type: string }>)
  const completed = { type: "response.completed", response: { id: "r", status: "completed" } }
  const capped = {
    type: "response.incomplete",
    response: {
      id: "r",
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
    },
  }

  for (const [provider, translate] of [["openai", translateOpenAI], ...TRANSLATORS] as const) {
    it(`${provider}: a broken call ends the reply with an error, and none runs`, async () => {
      for (const value of ['{"x":', "null", "[1]", '"a"', "3"]) {
        await expect(assemble(translate(reply(value, completed)))).rejects.toThrow(
          "invalid tool input",
        )
        const cut = await assemble(translate(reply(value, capped)))
        expect(cut.truncatedToolBatch).toBe(true)
      }
    })

    it(`${provider}: empty arguments are {}`, async () => {
      const response = await assemble(translate(reply("", completed)))
      expect(inputs(response)).toEqual([{}])
      expect(response.toolInputFaults).toBeUndefined()
    })
  }
})
