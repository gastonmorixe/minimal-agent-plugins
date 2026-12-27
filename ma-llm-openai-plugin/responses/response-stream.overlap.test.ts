/**
 * Overlapping function calls, from the wire events to the assembled response:
 * each call must run with its own arguments.
 *
 * @module ma-llm-openai-plugin/responses/response-stream.overlap.test
 */

import { describe, expect, it } from "bun:test"

import {
  type AnthropicStreamEvent,
  translateAnthropicStream,
} from "@minimal-agent/core/plugin-api/llm/anthropic-stream"
import {
  type OpenAIChatChunk,
  translateOpenAIChatStream,
} from "@minimal-agent/core/plugin-api/llm/openai-chat"

import { assembleStreamedResponse } from "../../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"

import { type OpenAIResponsesEvent, translateOpenAIResponsesStream } from "./response-stream.ts"

async function* from<T>(events: readonly object[]): AsyncIterable<T> {
  for (const e of events) yield e as T
}

async function assemble(events: Parameters<typeof assembleStreamedResponse>[0]) {
  const gen = assembleStreamedResponse(events)
  let next = await gen.next()
  while (!next.done) next = await gen.next()
  return next.value
}

const CREATED = { type: "response.created", response: { id: "r", model: "m" } }
const COMPLETED = { type: "response.completed", response: { id: "r", status: "completed" } }
const item = (n: number) => ({
  type: "function_call",
  id: `fc_${n}`,
  call_id: `call_${n}`,
  name: `Demo${n}`,
})
const added = (n: number) => ({
  type: "response.output_item.added",
  output_index: n,
  item: { ...item(n), arguments: "" },
})
const delta = (n: number, text: string) => ({
  type: "response.function_call_arguments.delta",
  output_index: n,
  item_id: `fc_${n}`,
  delta: text,
})
const done = (n: number) => ({
  type: "response.output_item.done",
  output_index: n,
  item: { ...item(n), status: "completed", arguments: `{"n":${n}}` },
})
const EXPECTED = [0, 1].map((n) => ({
  type: "tool_use" as const,
  id: `call_${n}`,
  name: `Demo${n}`,
  input: { n },
}))

describe("overlapping function calls keep their own arguments", () => {
  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    const name = `done order ${order.join(", ")}`

    it(`Responses, arguments on the done item only, ${name}`, async () => {
      const wire = [CREATED, added(0), added(1), ...order.map(done), COMPLETED]
      const response = await assemble(
        translateOpenAIResponsesStream(from<OpenAIResponsesEvent>(wire)),
      )
      expect(response.stopReason).toBe("tool_use")
      expect(response.blocks).toEqual(EXPECTED)
    })

    it(`Responses, interleaved deltas, ${name}`, async () => {
      const wire = [
        CREATED,
        added(0),
        delta(0, '{"n"'),
        added(1),
        delta(1, '{"n":'),
        delta(0, ":0}"),
        delta(1, "1}"),
        ...order.map(done),
        COMPLETED,
      ]
      const response = await assemble(
        translateOpenAIResponsesStream(from<OpenAIResponsesEvent>(wire)),
      )
      expect(response.blocks).toEqual(EXPECTED)
    })

    it(`Responses, strict tools, ${name}`, async () => {
      const schema = { type: "object", properties: { n: { type: "number" } }, required: ["n"] }
      const strict = new Map([0, 1].map((n) => [`Demo${n}`, schema]))
      const wire = [
        CREATED,
        added(0),
        added(1),
        delta(1, '{"n":1}'),
        delta(0, '{"n":0}'),
        ...order.map(done),
        COMPLETED,
      ]
      const response = await assemble(
        translateOpenAIResponsesStream(from<OpenAIResponsesEvent>(wire), strict),
      )
      expect(response.blocks).toEqual(EXPECTED)
    })
  }
})

/** One Chat Completions chunk. */
const chunk = (tool_calls: object[], finish_reason: string | null = null) => ({
  id: "c",
  model: "m",
  choices: [{ index: 0, delta: { tool_calls }, finish_reason }],
})
const chatStart = (n: number, text = "") =>
  chunk([
    {
      index: n,
      id: `call_${n}`,
      type: "function",
      function: { name: `Demo${n}`, arguments: text },
    },
  ])
const chatArgs = (n: number, text: string) => chunk([{ index: n, function: { arguments: text } }])
const chat = (...wire: object[]) => assemble(translateOpenAIChatStream(from<OpenAIChatChunk>(wire)))

describe("Chat Completions: all the stops come at the finish reason", () => {
  const finish = chunk([], "tool_calls")

  it("the usual order: one call after the other", async () => {
    const response = await chat(
      chatStart(0),
      chatArgs(0, '{"n":0}'),
      chatStart(1),
      chatArgs(1, '{"n":1}'),
      finish,
    )
    expect(response.blocks).toEqual(EXPECTED)
  })

  it("the usual order, and the last call has no arguments", async () => {
    const response = await chat(chatStart(0, '{"n":0}'), chatStart(1), finish)
    expect(response.blocks).toEqual([EXPECTED[0]!, { ...EXPECTED[1]!, input: {} }])
  })

  it("both starts first", async () => {
    const response = await chat(
      chatStart(0),
      chatStart(1),
      chatArgs(0, '{"n":0}'),
      chatArgs(1, '{"n":1}'),
      finish,
    )
    expect(response.blocks).toEqual(EXPECTED)
  })

  it("interleaved argument parts", async () => {
    const response = await chat(
      chatStart(0),
      chatStart(1),
      chatArgs(0, '{"n":'),
      chatArgs(1, '{"n"'),
      chatArgs(1, ":1}"),
      chatArgs(0, "0}"),
      finish,
    )
    expect(response.blocks).toEqual(EXPECTED)
  })

  for (const json of ['{"n":0}', '{"n":', ""]) {
    it(`no finish reason, arguments ${json || "(empty)"}: the call does not run`, async () => {
      await expect(chat(chatStart(0, json))).rejects.toMatchObject({
        streamErrorType: "stream_closed_without_terminal",
      })
    })
  }

  it("the output limit still marks the batch", async () => {
    const response = await chat(chatStart(0, '{"n":0}'), chunk([], "length"))
    expect(response.truncatedToolBatch).toBe(true)
  })
})

describe("Anthropic: each block has its own stop", () => {
  const block = (index: number) => ({
    type: "content_block_start",
    index,
    content_block: { type: "tool_use", id: `call_${index}`, name: `Demo${index}`, input: {} },
  })
  const args = (index: number) => ({
    type: "content_block_delta",
    index,
    delta: { type: "input_json_delta", partial_json: `{"n":${index}}` },
  })
  const stop = (index: number) => ({ type: "content_block_stop", index })
  const anthropic = (...wire: object[]) =>
    assemble(
      translateAnthropicStream(
        from<AnthropicStreamEvent>([
          { type: "message_start", message: { id: "m", model: "m", usage: {} } },
          ...wire,
          { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} },
          { type: "message_stop" },
        ]),
      ),
    )

  it("one call after the other", async () => {
    const response = await anthropic(block(0), args(0), stop(0), block(1), args(1), stop(1))
    expect(response.blocks).toEqual(EXPECTED)
  })

  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    it(`overlap, stop order ${order.join(", ")}`, async () => {
      const response = await anthropic(block(0), block(1), args(0), args(1), ...order.map(stop))
      expect(response.blocks).toEqual(EXPECTED)
    })
  }

  it("a call with no stop does not run", async () => {
    const response = await anthropic(block(0), args(0), block(1), args(1), stop(1))
    expect(response.blocks).toEqual([EXPECTED[1]!])
  })
})
