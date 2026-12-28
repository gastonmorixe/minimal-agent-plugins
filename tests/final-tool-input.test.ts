/**
 * The final tool input and lost frames, from the wire bytes of Chat, the Chat
 * delta codec, Ollama, Gemini and Anthropic through the assembler. A call runs
 * only with arguments that the server sent, and no call runs when a frame of
 * the reply is lost.
 *
 * @module tests/final-tool-input.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import {
  type AnthropicStreamEvent,
  translateAnthropicStream,
} from "@minimal-agent/core/plugin-api/llm/anthropic-stream"
import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import { splitDeltaSseStream } from "@minimal-agent/core/plugin-api/llm/delta-proxy"
import {
  type OpenAIChatChunk,
  translateOpenAIChatStream,
} from "@minimal-agent/core/plugin-api/llm/openai-chat"
import {
  CHAT_REPLY_GRACE_MS,
  chatReplyComplete,
  parseSse,
} from "@minimal-agent/core/plugin-api/utils/sse-parser"

import {
  type GeminiSseFrame,
  translateAntigravityStream,
} from "../ma-llm-antigravity-plugin/response-stream.ts"
import { translateDeltaStream } from "../ma-llm-generic-endpoint-plugin/delta-codec.ts"
import {
  type OllamaChatChunk,
  parseNdjson,
  translateOllamaStream,
} from "../ma-llm-ollama-plugin/response-stream.ts"
import { assembleStreamedResponse } from "../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"
import { resetStreamDeltaAccumulator } from "../node_modules/@minimal-agent/core/src/llm/transport/stream-delta.ts"

afterEach(() => resetStreamDeltaAccumulator())

const bytes = (text: string) => new Response(text).body as ReadableStream<Uint8Array>
const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`

/** Each call as its input or `fault: <what>`, or `cut` / `lost` when no call of the reply runs. */
async function read(events: AsyncIterable<CanonicalEvent>) {
  const gen = assembleStreamedResponse(events)
  try {
    let next = await gen.next()
    while (!next.done) next = await gen.next()
    const { blocks, toolInputFaults, truncatedToolBatch } = next.value
    if (truncatedToolBatch) return "cut"
    return blocks.flatMap((b) => {
      if (b.type !== "tool_use") return []
      const fault = toolInputFaults?.find((f) => f.id === b.id)
      return [fault ? `fault: ${fault.got}` : b.input]
    })
  } catch (err) {
    expect(err).toMatchObject({ code: "unfinished_tool_call" })
    return "lost"
  }
}

/** The stop events, to see the source that a translator gives. */
async function stops(events: AsyncIterable<CanonicalEvent>) {
  const out: unknown[] = []
  for await (const ev of events) {
    if (ev.type === "tool_use_stop") out.push([ev.input, ev.inputSource])
  }
  return out
}

const chunk = (delta: object, finish_reason: string | null = null) =>
  frame({ id: "c", model: "m", choices: [{ index: 0, delta, finish_reason }] })
const NONE = Symbol("absent")
/** One fragment of call `index`. The first fragment has the id and the name. */
const part = (index: number, value: unknown, first = false) =>
  chunk({
    tool_calls: [
      {
        index,
        ...(first ? { id: `call_${index}` } : {}),
        function: {
          ...(first ? { name: "Probe" } : {}),
          ...(value === NONE ? {} : { arguments: value }),
        },
      },
    ],
  })
const call = (index: number, ...values: unknown[]) =>
  values.map((value, i) => part(index, value, i === 0)).join("")
const DONE = "data: [DONE]\n\n"
const DELTA_DONE = frame({ type: "delta.done", turn_id: "t", prefix_len: 1 })

const chat = (body: ReadableStream<Uint8Array>) =>
  translateOpenAIChatStream(
    parseSse<OpenAIChatChunk>(body, {
      stopAfter: chatReplyComplete,
      stopGraceMs: CHAT_REPLY_GRACE_MS,
    }),
  )
const codec = (body: ReadableStream<Uint8Array>) =>
  translateDeltaStream({
    body,
    response: { headers: new Headers() },
    req: { model: "m", messages: [] },
    model: { id: "m", capabilities: { effort: { levels: [] } } },
    ctx: { sessionId: "final-input" },
  } as unknown as Parameters<typeof translateDeltaStream>[0])
/** A native Chat provider behind the delta proxy. */
const split = (body: ReadableStream<Uint8Array>) =>
  chat(
    splitDeltaSseStream({
      rawBody: body,
      contentEncoding: null,
      isProxyResponse: true,
      onComplete: () => {},
    }).downstreamBody,
  )

for (const [name, translate] of [
  ["Chat", chat],
  ["Chat delta codec", codec],
  ["Chat behind the delta proxy", split],
] as const) {
  const reply = (calls: string, finish = "tool_calls") =>
    translate(bytes(calls + chunk({}, finish) + DONE))

  describe(`${name}: argument fragments`, () => {
    for (const [what, values, want] of [
      ["absent", [NONE], {}],
      ["empty", [""], {}],
      ["absent, then empty", [NONE, ""], {}],
      ["null, then text", [null, '{"n":', "1}"], { n: 1 }],
      ["text, then null", ['{"n":1}', null], { n: 1 }],
      ["null inside the text", ['{"n":', null, "1}"], { n: 1 }],
      ["null, then broken text", [null, '{"n":'], "fault: invalid JSON"],
      ["null", [null], "fault: null"],
      ["null, then empty", [null, ""], "fault: null"],
      ["empty, then null", ["", null], "fault: null"],
      ["false", [false], "fault: boolean"],
      ["0", [0], "fault: number"],
      ["[]", [[]], "fault: array"],
      ["an object", [{ n: 1 }], "fault: invalid JSON"],
      ["false, then text", [false, '{"n":1}'], "fault: boolean"],
      ["text, then 0", ['{"n":1}', 0], "fault: number"],
    ] as Array<[string, unknown[], unknown]>) {
      it(`${what}, next to a valid call`, async () => {
        const calls = call(0, ...values) + call(1, '{"n":2}')
        const all: unknown = await read(reply(calls))
        expect(all).toEqual([want, { n: 2 }])
      })
    }

    it("a bad fragment at the output limit cuts the batch", async () => {
      expect(await read(reply(call(0, false), "length"))).toBe("cut")
    })

    it("names a placeholder, and no other source", async () => {
      const got = await stops(reply(call(0, "") + call(1, "{}") + call(2, '{"n":1}')))
      const want: unknown[] = [
        [{}, "default"],
        [{}, undefined],
        [{ n: 1 }, undefined],
      ]
      expect(got).toEqual(want)
    })
  })

  describe(`${name}: a lost frame`, () => {
    const LOST = 'data: {"id":"c","choices":[{"index":0,"delta":{"tool_c'
    const A = call(0, '{"n":0}')
    const END = chunk({}, "tool_calls") + DONE
    for (const [what, sse] of [
      ["the arguments of the only call", `${call(0, NONE)}${LOST}\n\n${END}`],
      ["a call between two calls", `${A}${LOST}\n\n${call(2, '{"n":2}')}${END}`],
      ["the only call", `${LOST}\n\n${END}`],
      ["after the finish", `${A}${chunk({}, "tool_calls")}${LOST}\n\n${DONE}`],
      ["at the end of the body", `${A}${chunk({}, "tool_calls")}${LOST}`],
      ["a cut field name at the end", `${A}${chunk({}, "tool_calls")}dat`],
      ["a cut empty data line at the end", `${A}${chunk({}, "tool_calls")}data:`],
    ] as const) {
      it(`${what}: no call runs`, async () => {
        expect(await read(translate(bytes(sse)))).toBe("lost")
      })
    }

    it("at the output limit the batch is cut", async () => {
      const sse = `${A}${LOST}\n\n${chunk({}, "length")}${DONE}`
      expect(await read(translate(bytes(sse)))).toBe("cut")
    })

    it("with no call in the reply, the text stays", async () => {
      const sse = `${chunk({ content: "hi" })}${LOST}\n\n${chunk({}, "stop")}${DONE}`
      expect(await read(translate(bytes(sse)))).toEqual([])
    })
  })
}

describe("a stop reason that comes two times", () => {
  /** The codec with a pause after the first `finish_reason`, so its early end goes out first. */
  const slow = (text: string) => {
    const at = text.indexOf("\n\n", text.indexOf('"finish_reason":"')) + 2
    return codec(
      new ReadableStream<Uint8Array>({
        async start(c) {
          c.enqueue(new TextEncoder().encode(text.slice(0, at)))
          await Bun.sleep(120)
          c.enqueue(new TextEncoder().encode(text.slice(at)))
          c.close()
        },
      }),
    )
  }
  const USAGE = frame({ id: "c", model: "m", choices: [], usage: { prompt_tokens: 1 } })
  const reasons = async (events: AsyncIterable<CanonicalEvent>) => {
    const out: unknown[] = []
    for await (const ev of events) {
      if (ev.type === "message_delta") out.push([ev.stopReason, ev.truncatedToolBatch === true])
    }
    return out
  }

  for (const [name, translate] of [
    ["Chat", (text: string) => chat(bytes(text))],
    ["Chat delta codec", (text: string) => codec(bytes(text))],
    ["Chat delta codec, late", slow],
    ["Chat behind the delta proxy", (text: string) => split(bytes(text))],
  ] as const) {
    for (const later of ["stop", "tool_calls", "content_filter"]) {
      it(`${name}: ${later} does not replace a length that closed a call`, async () => {
        for (const args of ["{}", '{"n":0}', ""]) {
          const sse = call(0, args) + chunk({}, "length") + chunk({}, later) + DONE
          expect(await read(translate(sse))).toBe("cut")
          // Each end event says it: the stream can stop after the first one.
          const ends = await reasons(translate(sse))
          expect(ends.length).toBeGreaterThan(0)
          for (const end of ends) expect(end).toEqual(["max_tokens", true])
        }
      })
    }

    it(`${name}: other ends stay as they are`, async () => {
      const text = chunk({ content: "hi" })
      const last = async (sse: string) => (await reasons(translate(sse + DONE))).at(-1)
      expect(await last(text + chunk({}, "stop") + USAGE)).toEqual(["end_turn", false])
      expect(await last(text + chunk({}, "length"))).toEqual(["max_tokens", false])
      expect(await last(text + chunk({}, "length") + chunk({}, "stop"))).toEqual([
        "end_turn",
        false,
      ])
      const done = call(0, '{"n":0}') + chunk({}, "tool_calls")
      expect(await read(translate(done + chunk({}) + USAGE + DONE))).toEqual([{ n: 0 }])
    })
  }
})

describe("Chat with no finish_reason", () => {
  it("a bad fragment gives no call a stop", async () => {
    const sse = call(0, '{"n":0}') + call(1, false, '{"n":1}') + DONE
    expect(await read(chat(bytes(sse)))).toBe("lost")
  })
  it("null before the text is valid", async () => {
    expect(await read(chat(bytes(call(0, null, '{"n":0}') + DONE)))).toEqual([{ n: 0 }])
  })
})

describe("the delta codec after the end mark", () => {
  it("a lost frame before delta.done stops the calls", async () => {
    const sse = `${call(0, '{"n":0}')}${chunk({}, "tool_calls")}${DONE}data: {"x\n\n${DELTA_DONE}`
    expect(await read(codec(bytes(sse)))).toBe("lost")
  })
})

describe("Ollama", () => {
  const line = (message: object, more: object = {}) =>
    `${JSON.stringify({ model: "m", message: { role: "assistant", content: "", ...message }, ...more })}\n`
  const tool = (value?: unknown) =>
    line({ tool_calls: [{ function: { name: "Probe", arguments: value } }] })
  const end = (done_reason = "stop") => line({}, { done: true, done_reason })
  const run = (text: string) => {
    let lost = false
    const chunks = parseNdjson<OllamaChatChunk>(bytes(text), {
      stopAfter: (c) => c.done === true,
      onMalformed: () => {
        lost = true
      },
    })
    return translateOllamaStream(chunks, { frameLost: () => lost })
  }

  it("a lost line between two calls: no call runs", async () => {
    const sse = `${tool({ n: 0 })}{"model":"m","mess\n${tool({ n: 2 })}${end()}`
    expect(await read(run(sse))).toBe("lost")
    expect(await read(run(`${tool({ n: 0 })}{"model":"m","mess`))).toBe("lost")
    expect(await read(run(tool({ n: 0 }) + end()))).toEqual([{ n: 0 }])
  })

  it("a complete last line with no newline is not lost", async () => {
    expect(await read(run((tool({ n: 0 }) + end()).trimEnd()))).toEqual([{ n: 0 }])
  })

  it("the output limit stays, and a broken call cuts the batch", async () => {
    expect(await read(run(tool('{"n":') + end("length")))).toBe("cut")
    expect(await read(run(tool({ n: 1 }) + end("length")))).toEqual([{ n: 1 }])
    const reasons: unknown[] = []
    for await (const ev of run(tool({ n: 1 }) + end("length"))) {
      if (ev.type === "message_delta") reasons.push(ev.stopReason)
    }
    expect(reasons).toEqual(["max_tokens"])
  })

  it("names the source of the input", async () => {
    expect(await stops(run(tool() + tool({}) + tool('{"n":1}') + tool("{") + end()))).toEqual([
      [{}, "default"],
      [{}, "final"],
      [{ n: 1 }, "final"],
      [undefined, undefined],
    ])
  })
})

describe("Gemini", () => {
  const tool = (args?: unknown, finishReason?: string) =>
    frame({
      response: {
        candidates: [
          { content: { parts: [{ functionCall: { name: "Probe", args } }] }, finishReason },
        ],
      },
    })
  const run = (text: string) => {
    let lost = false
    const frames = parseSse<GeminiSseFrame>(bytes(text), {
      onMalformed: () => {
        lost = true
      },
    })
    return translateAntigravityStream(frames, { modelId: "m", frameLost: () => lost })
  }

  it("a lost frame between two calls, or at the end: no call runs", async () => {
    const lost = 'data: {"response":{"cand'
    expect(await read(run(`${tool({ n: 0 })}${lost}\n\n${tool({ n: 2 }, "STOP")}`))).toBe("lost")
    expect(await read(run(`${tool({ n: 0 })}${lost}`))).toBe("lost")
    expect(await read(run(`${tool({ n: 0 })}${lost}\n\n${tool({ n: 2 }, "MAX_TOKENS")}`))).toBe(
      "cut",
    )
    expect(await read(run(tool({ n: 0 }) + tool({ n: 2 }, "STOP")))).toEqual([{ n: 0 }, { n: 2 }])
  })

  it("names the source of the input", async () => {
    expect(await stops(run(tool() + tool({}) + tool({ n: 1 }, "STOP")))).toEqual([
      [{}, "default"],
      [{}, "final"],
      [{ n: 1 }, "final"],
    ])
  })
})

describe("Anthropic", () => {
  const start = (index: number, input?: unknown) =>
    frame({
      type: "content_block_start",
      index,
      content_block: { type: "tool_use", id: `call_${index}`, name: "Probe", input },
    })
  const args = (index: number, partial_json: string) =>
    frame({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } })
  const stop = (index: number) => frame({ type: "content_block_stop", index })

  it("names only a placeholder", async () => {
    const sse = [
      start(0, {}) + stop(0),
      start(1) + stop(1),
      start(2, {}) + args(2, " ") + stop(2),
      start(3, { n: 3 }) + stop(3),
      start(4, {}) + args(4, '{"n":4}') + stop(4),
      start(5, {}) + args(5, "{}") + stop(5),
    ]
    const events = parseSse<AnthropicStreamEvent>(bytes(sse.join("")))
    expect(await stops(translateAnthropicStream(events))).toEqual([
      [{}, "default"],
      [{}, "default"],
      [{}, "default"],
      [{ n: 3 }, undefined],
      [{ n: 4 }, undefined],
      [{}, undefined],
    ])
  })
})
