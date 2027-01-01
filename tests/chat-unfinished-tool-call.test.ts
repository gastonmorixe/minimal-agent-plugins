/**
 * Tool calls that the stream did not finish, from the Chat wire bytes through
 * the SSE parser, the translator, the assembler and the real retry policy.
 *
 * Some Chat providers send no `finish_reason`. With the `[DONE]` mark the
 * calls run only when each call of the reply is complete. In all other cases no
 * call runs, and the request goes again at most 3 times.
 *
 * @module tests/chat-unfinished-tool-call.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import {
  type OpenAIChatChunk,
  translateOpenAIChatStream,
} from "@minimal-agent/core/plugin-api/llm/openai-chat"
import { chatReplyComplete, parseSse } from "@minimal-agent/core/plugin-api/utils/sse-parser"
import { AgentCore, type TurnResult } from "@minimal-agent/core/sdk/agent-core"

import { assembleStreamedResponse } from "../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"
import { withRetry } from "../node_modules/@minimal-agent/core/src/llm/transport/retry.ts"
import type { RetryClock } from "../node_modules/@minimal-agent/core/src/llm/transport/retry-policy.ts"
import { resetStreamDeltaAccumulator } from "../node_modules/@minimal-agent/core/src/llm/transport/stream-delta.ts"

type SendFn = NonNullable<ConstructorParameters<typeof AgentCore>[0]["sendFn"]>

afterEach(() => resetStreamDeltaAccumulator())

const DONE = "data: [DONE]\n\n"
const frame = (value: object) => `data: ${JSON.stringify(value)}\n\n`
const chunk = (delta: object, finish_reason: string | null = null) =>
  frame({ id: "c", model: "m", choices: [{ index: 0, delta, finish_reason }] })
/** One tool call chunk. A field that is absent stays absent on the wire. */
const tool = (index: number | undefined, id?: string, name?: string, args?: string) =>
  chunk({ tool_calls: [{ index, id, type: "function", function: { name, arguments: args } }] })
const say = (content: string) => chunk({ content })
const GOOD = tool(0, "call_a", "Demo", '{"n":0}')
/** A second call whose JSON is damaged on the wire. */
const BROKEN = 'data: {"id":"c","choices":[{"index":0,"delta":{"tool_calls":[{"index":1,\n\n'
/** The same frames with no space after the colon, which SSE permits. */
const noSpace = (sse: string) => sse.replaceAll("data: ", "data:")
const END = say("end") + chunk({}, "stop") + DONE

function chat(sse: string): AsyncIterable<CanonicalEvent> {
  const body = new Response(sse).body as ReadableStream<Uint8Array>
  return translateOpenAIChatStream(
    parseSse<OpenAIChatChunk>(body, { stopAfter: chatReplyComplete }),
  )
}

async function assemble(sse: string) {
  const gen = assembleStreamedResponse(chat(sse))
  let next = await gen.next()
  while (!next.done) next = await gen.next()
  return next.value
}

function fakeClock(): RetryClock {
  let now = 1_000_000
  return { now: () => now, sleep: async (ms) => void (now += ms) }
}

/** An agent that gets `replies` in order. The last one repeats. */
function agent(...replies: Array<string | (() => AsyncIterable<CanonicalEvent>)>) {
  const inputs: unknown[] = []
  const stopper = new AbortController()
  let calls = 0
  const sendFn: SendFn = async function* () {
    const reply = replies[Math.min(calls, replies.length - 1)] ?? END
    if (++calls >= 20) stopper.abort()
    return yield* assembleStreamedResponse(typeof reply === "string" ? chat(reply) : reply())
  }
  const core = new AgentCore({
    auth: { type: "api-key", token: "test-token" },
    model: "test-model",
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: {
      execute: async ({ input }) => {
        inputs.push(input)
        return { content: "ok", isError: false }
      },
    },
    eventSink: { emit: () => {} },
    sendFn,
    retry: { clock: fakeClock(), random: () => 0 },
  })
  const turn = async (): Promise<TurnResult> => {
    const gen = core.run("go", { signal: stopper.signal })
    for (;;) {
      const step = await gen.next()
      if (step.done) return step.value
    }
  }
  return { core, turn, inputs, calls: () => calls }
}

/** Replies in which no call can run. */
const REJECTED: Record<string, string> = {
  "no [DONE], complete JSON": GOOD,
  "no [DONE], two complete calls": GOOD + tool(1, "call_b", "Demo", '{"n":1}'),
  ...Object.fromEntries(
    ["", '{"n":', " ", "null", "[1]", "3", '"x"'].flatMap((args) => [
      [`[DONE], arguments ${JSON.stringify(args)}`, tool(0, "call_a", "Demo", args) + DONE],
      [
        `[DONE], a complete call, then arguments ${JSON.stringify(args)}`,
        GOOD + tool(1, "call_b", "Demo", args) + DONE,
      ],
    ]),
  ),
  "[DONE], a duplicate id": GOOD + tool(1, "call_a", "Demo", '{"n":1}') + DONE,
  "[DONE], two ids for one index":
    tool(0, "call_a", "Demo") + tool(0, "call_b", "Demo", "{}") + DONE,
  "[DONE], two names for one index":
    tool(0, "call_a", "Demo") + tool(0, "call_a", "B", "{}") + DONE,
  "[DONE], no name": GOOD + tool(1, "call_b", undefined, "{}") + DONE,
  "[DONE], a late name": tool(0, "call_a") + tool(0, undefined, "Demo", "{}") + DONE,
  "[DONE], no id": GOOD + tool(1, undefined, "Demo", "{}") + DONE,
  "[DONE], no index": tool(undefined, "call_a", "Demo", "{}") + DONE,
  "an error, then [DONE]": GOOD + frame({ error: { message: "x" } }) + DONE,
  "an error with no space after data:, then [DONE]":
    tool(0, "a", "A", "{}") + 'data:{"error":{"message":"failed"}}\n\n' + DONE,
  "a malformed frame before the first call": BROKEN + GOOD + DONE,
  "a malformed frame between two calls":
    GOOD + BROKEN + tool(1, "call_b", "Demo", '{"n":1}') + DONE,
  "a malformed frame after the last call": GOOD + BROKEN + DONE,
  "a malformed frame with no space after data:": GOOD + noSpace(BROKEN) + DONE,
}

describe("Chat with no finish_reason: the calls that do not run", () => {
  for (const [name, reply] of Object.entries(REJECTED)) {
    it(`${name}: 3 retries, then waiting`, async () => {
      const a = agent(reply)
      const result = await a.turn()
      expect(result.outcome).toBe("waiting")
      expect(a.calls()).toBe(4)
      expect(a.inputs).toEqual([])
      expect(JSON.stringify(a.core.history())).not.toContain("tool_use")
    })
  }

  it("the side-send path has the same limit, and names the cause", async () => {
    for (const reply of [GOOD, GOOD + tool(1, "call_b", "Demo", '{"secret":') + DONE]) {
      let calls = 0
      const gen = withRetry(
        async function* () {
          if (++calls >= 20) throw new Error("no limit")
          return yield* assembleStreamedResponse(chat(reply))
        },
        { clock: fakeClock(), random: () => 0 },
      )
      const err = await gen.next().then(
        () => undefined,
        (e: unknown) => e as Error & { code?: string },
      )
      expect(calls).toBe(4)
      expect(err?.code).toBe("unfinished_tool_call")
      expect(err?.message).not.toContain("secret")
    }
  })

  it("a good reply on a retry completes the turn", async () => {
    const a = agent(GOOD, GOOD, GOOD, END)
    expect((await a.turn()).outcome).toBe("completed")
    expect(a.calls()).toBe(4)
    expect(a.inputs).toEqual([])
  })

  it("a new request has a new limit", async () => {
    const a = agent(GOOD)
    expect((await a.turn()).outcome).toBe("waiting")
    expect((await a.turn()).outcome).toBe("waiting")
    expect(a.calls()).toBe(8)
  })

  it("a Responses stream that is cut with an open call has no limit", async () => {
    const a = agent(async function* (): AsyncIterable<CanonicalEvent> {
      const usage = { inputTokens: 1, outputTokens: 1 }
      yield { type: "message_start", messageId: "r", modelId: "m", initialUsage: usage }
      yield { type: "tool_use_start", index: 0, id: "call_a", name: "Demo" }
      yield {
        type: "stream_error",
        retryable: true,
        category: "api",
        upstreamType: "stream_closed_without_terminal",
      }
    })
    await a.turn().catch(() => {})
    expect(a.calls()).toBe(20)
  })
})

describe("Chat with no finish_reason: complete calls and [DONE]", () => {
  it("one call runs one time", async () => {
    const a = agent(GOOD + DONE, END)
    expect((await a.turn()).outcome).toBe("completed")
    expect(a.calls()).toBe(2)
    expect(a.inputs).toEqual([{ n: 0 }])
  })

  it("one call runs with no space after data:", async () => {
    for (const reply of [GOOD + noSpace(DONE), noSpace(GOOD + DONE)]) {
      const a = agent(reply, END)
      expect((await a.turn()).outcome).toBe("completed")
      expect(a.inputs).toEqual([{ n: 0 }])
    }
  })

  it("an explicit finish_reason after a malformed frame: no call runs, and the reply is sent again", async () => {
    const a = agent(GOOD + BROKEN + chunk({}, "tool_calls") + DONE, END)
    expect((await a.turn()).outcome).toBe("completed")
    expect(a.calls()).toBe(2)
    expect(a.inputs).toEqual([])
  })

  for (const later of ["stop", "tool_calls"]) {
    it(`a later ${later} does not run a call that the output limit cut`, async () => {
      const cut = tool(0, "call_a", "Demo", "{}") + chunk({}, "length")
      const a = agent(cut + chunk({}, later) + DONE)
      // With no text provider, core ends the turn and does not continue it.
      expect((await a.turn()).outcome).toBe("truncated")
      expect(a.inputs).toEqual([])
      expect(JSON.stringify(a.core.history())).not.toContain("tool_use")
    })
  }

  it("two interleaved calls run, each with its own input", async () => {
    const reply =
      tool(0, "call_a", "Demo", '{"n":') +
      tool(1, "call_b", "Demo", '{"n"') +
      tool(0, undefined, undefined, "0}") +
      // Some providers send the id and the name again.
      tool(1, "call_b", "Demo", ":1}") +
      DONE
    const a = agent(reply, END)
    expect((await a.turn()).outcome).toBe("completed")
    expect(a.inputs).toEqual([{ n: 0 }, { n: 1 }])
  })

  it("an explicit finish_reason wins", async () => {
    const partial = tool(0, "call_a", "Demo", '{"n":')
    expect((await assemble(partial + chunk({}, "length") + DONE)).truncatedToolBatch).toBe(true)
    const ended = await assemble(tool(0, "call_a", "Demo") + chunk({}, "tool_calls") + DONE)
    expect(ended.stopReason).toBe("tool_use")
    expect(ended.blocks).toMatchObject([{ type: "tool_use", id: "call_a", input: {} }])
  })

  it("text with no finish_reason: the text stays, and without [DONE] it is cut", async () => {
    const blocks = [{ type: "text" as const, text: "hi" }]
    const done = await assemble(say("hi") + DONE)
    expect(done).toMatchObject({ stopReason: null, stopDetails: null, blocks })
    const cut = await assemble(say("hi"))
    expect(cut).toMatchObject({ stopDetails: { type: "stream_closed_without_terminal" }, blocks })
  })
})

const events = async (sse: string) => {
  const out: CanonicalEvent[] = []
  for await (const ev of chat(sse)) out.push(ev)
  return out
}

describe("Chat data: with and with no space", () => {
  it("gives the same events", async () => {
    const error = frame({ error: { message: "failed" } })
    const call = GOOD + chunk({}, "tool_calls") + DONE
    for (const sse of [
      END,
      call,
      GOOD + DONE,
      GOOD + error + DONE,
      error + DONE,
      say("a") + error,
    ]) {
      expect(await events(noSpace(sse))).toEqual(await events(sse))
    }
  })
})

describe("Chat text between tool calls", () => {
  it("each text block is stored in its place, with its own index", async () => {
    const reply =
      say("A") +
      tool(0, "call_a", "Demo", "{}") +
      say("B1") +
      say("B2") +
      tool(1, "call_b", "Demo", "{}") +
      chunk({}, "tool_calls") +
      DONE
    const response = await assemble(reply)
    expect(response.text).toBe("AB1B2")
    expect(response.blocks).toMatchObject([
      { type: "text", text: "A" },
      { type: "tool_use", id: "call_a" },
      { type: "text", text: "B1B2" },
      { type: "tool_use", id: "call_b" },
    ])
    const list = await events(reply)
    const starts = list.flatMap((e) =>
      e.type === "text_start" || e.type === "tool_use_start" ? [e.index] : [],
    )
    expect(starts).toEqual([0, 1, 2, 3])
    const stops = list.flatMap((e) => (e.type === "text_stop" ? [e.index] : []))
    expect(stops).toEqual([0, 2])
  })

  it("a reply with one text block does not change", async () => {
    const list = await events(say("A") + say("B") + chunk({}, "stop") + DONE)
    expect(list.map((e) => e.type)).toEqual([
      "message_start",
      "text_start",
      "text_delta",
      "text_delta",
      "text_stop",
      "message_delta",
      "message_stop",
    ])
  })
})

describe("an early end with an incomplete batch", () => {
  for (const [reason, outcome] of [
    ["refusal", "completed"],
    ["content_filter", "completed"],
    ["pause_turn", "truncated"],
    ["context_window_exceeded", "truncated"],
  ] as const) {
    it(`${reason}: no call runs, and none is in the history`, async () => {
      const usage = { inputTokens: 1, outputTokens: 1 }
      const a = agent(async function* (): AsyncIterable<CanonicalEvent> {
        yield { type: "message_start", messageId: "r", modelId: "m", initialUsage: usage }
        yield { type: "tool_use_start", index: 0, id: "call_a", name: "Demo" }
        yield { type: "tool_use_stop", index: 0, input: { n: 0 } }
        yield { type: "tool_use_start", index: 1, id: "call_b", name: "Demo" }
        yield { type: "message_delta", stopReason: reason, usage }
        yield { type: "message_stop" }
      })
      expect((await a.turn()).outcome).toBe(outcome)
      expect(a.calls()).toBe(1)
      expect(a.inputs).toEqual([])
      expect(JSON.stringify(a.core.history())).not.toContain("tool_use")
    })
  }
})
