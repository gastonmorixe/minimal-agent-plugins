/**
 * The retries of an Anthropic reply that closes cleanly with no `message_stop`
 * and no text. After an event of the reply, each request can be billed, so the
 * turn stops `waiting` after a few retries. A fault of the connection or of
 * the server keeps its retries with no limit.
 *
 * The real adapter, transport and agent loop run. The network and the clock
 * are fake: the run is aborted after 24 h of waits.
 *
 * @module tests/anthropic-cut-limit.test
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test"

import { AgentCore } from "@minimal-agent/core/sdk/agent-core"

import { anthropicAdapter, bootstrapAnthropic } from "../ma-llm-anthropic-plugin/adapter.ts"
import { makeTestRegistry } from "../ma-llm-openai-plugin/lib/test-registry.ts"
import {
  registerModel,
  registerProvider,
} from "../node_modules/@minimal-agent/core/src/llm/model-registry.ts"
import { canonicalAttemptFn } from "../node_modules/@minimal-agent/core/src/llm/transport/canonical-send.ts"
import {
  MAX_UNKNOWN_PROVIDER_CODE_RETRIES,
  SYSTEM_CLOCK,
} from "../node_modules/@minimal-agent/core/src/llm/transport/retry-policy.ts"
import { resetStreamDeltaAccumulator } from "../node_modules/@minimal-agent/core/src/llm/transport/stream-delta.ts"
import { NetworkClient } from "../node_modules/@minimal-agent/core/src/network/client.ts"
import { NetworkResponse } from "../node_modules/@minimal-agent/core/src/network/index.ts"
import type { AgentEvent } from "../node_modules/@minimal-agent/core/src/sdk/events.ts"

import { frame } from "./support/open-reply.ts"

const PROVIDER = "anthropic-cut-limit"
const DAY_MS = 86_400_000
const LIMIT = MAX_UNKNOWN_PROVIDER_CODE_RETRIES

const block = (index: number, content_block: object, ...deltas: object[]): string =>
  frame({ type: "content_block_start", index, content_block }) +
  deltas.map((delta) => frame({ type: "content_block_delta", index, delta })).join("")
const stop = (index: number): string => frame({ type: "content_block_stop", index })
const end = (stop_reason: string): string =>
  frame({ type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 7 } }) +
  frame({ type: "message_stop" })

const PING = frame({ type: "ping" })
const START = frame({
  type: "message_start",
  message: { id: "m", model: "m", usage: { input_tokens: 3, output_tokens: 1 } },
})
const THINKING = block(
  0,
  { type: "thinking", thinking: "" },
  { type: "thinking_delta", thinking: "plan" },
)
const CLOSED_THINKING =
  THINKING +
  frame({
    type: "content_block_delta",
    index: 0,
    delta: { type: "signature_delta", signature: "signed" },
  }) +
  stop(0)
const text = (index: number, value: string): string =>
  block(index, { type: "text", text: "" }, { type: "text_delta", text: value })
const call = (json: string): string =>
  block(
    0,
    { type: "tool_use", id: "toolu_1", name: "Probe", input: {} },
    { type: "input_json_delta", partial_json: json },
  )

const CUT = START
const GOOD = START + text(0, "done") + stop(0) + end("end_turn")
const TOOL_ROUND = START + call('{"n":1}') + stop(0) + end("tool_use")

/** What the fake server does with one request. */
type Reply = string | (() => NetworkResponse)

const response = (status: number, body: ReadableStream<Uint8Array>, type: string) =>
  new NetworkResponse({
    status,
    headers: { "content-type": type },
    transport: { id: "fake", endIsSure: true },
    body,
  })
const httpError = (status: number, type: string) => () =>
  response(
    status,
    new Blob([JSON.stringify({ type: "error", error: { type, message: "busy" } })]).stream(),
    "application/json",
  )
const fault = (tag: string) => Object.assign(new Error(tag), { streamErrorType: tag })
/** The reply starts, and then the connection fails. This is not a clean close. */
const broken = (tag: string) => () => {
  let started = false
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (started) return controller.error(fault(tag))
      started = true
      controller.enqueue(new TextEncoder().encode(START))
    },
  })
  return response(200, body, "text/event-stream")
}

beforeAll(() => {
  const models: Array<{ id: string; surfaceId: string }> = []
  const reg = makeTestRegistry()
  bootstrapAnthropic({
    models: { ...reg.models, register: (m: (typeof models)[number]) => void models.push(m) },
    providers: reg.providers,
  } as never)
  const model = models.find((m) => m.surfaceId === "anthropic-messages")
  registerProvider({ ...anthropicAdapter, id: PROVIDER } as never)
  registerModel({ ...model, id: "cut-model", providerId: PROVIDER } as never)
})

const savedGzip = process.env.MINIMAL_AGENT_NO_REQUEST_GZIP

// The tests read the request body as text. Another test file can leave a long
// system prompt, and the adapter compresses a large body.
beforeEach(() => {
  process.env.MINIMAL_AGENT_NO_REQUEST_GZIP = "1"
})

afterEach(() => {
  if (savedGzip === undefined) delete process.env.MINIMAL_AGENT_NO_REQUEST_GZIP
  else process.env.MINIMAL_AGENT_NO_REQUEST_GZIP = savedGzip
  resetStreamDeltaAccumulator()
})

/** Run one turn for each prompt. The last reply repeats for 24 h, or up to `max` requests. */
async function run(
  replies: Reply[],
  opts: { max?: number; prompts?: string[]; jitter?: number; abortInWait?: boolean } = {},
) {
  const requests: string[] = []
  const events: AgentEvent[] = []
  const waits: number[] = []
  const user = new AbortController()
  let toolRuns = 0
  let now = 1_000_000
  const endsAt = now + DAY_MS
  const networkClient = new NetworkClient({
    primary: {
      id: "fake",
      request: async (req: { body?: unknown }) => {
        const reply = replies[Math.min(requests.length, replies.length - 1)] ?? ""
        requests.push(String(req.body))
        if (requests.length >= (opts.max ?? Number.POSITIVE_INFINITY)) user.abort()
        if (typeof reply !== "string") return reply()
        return response(200, new Blob([reply]).stream(), "text/event-stream")
      },
    } as never,
  })
  const core = new AgentCore({
    auth: { type: "provider", auth: { kind: "api-key", key: "test" } },
    model: "cut-model",
    providerId: PROVIDER,
    systemPrompt: "",
    maxTokens: 4096,
    // The same types, but TypeScript sees them through two paths.
    networkClient: networkClient as never,
    syntheticTextResolver: { resolve: (kind) => `text of ${kind}` },
    toolRegistry: { list: () => [] },
    toolExecutor: {
      execute: async () => {
        toolRuns++
        return { content: "ok", isError: false }
      },
    },
    eventSink: { emit: (event) => void events.push(event) },
    sendFn: canonicalAttemptFn as never,
    retry: {
      clock: {
        now: () => now,
        sleep: async (ms: number, signal?: AbortSignal) => {
          waits.push(ms)
          if (opts.abortInWait) {
            setTimeout(() => user.abort(), 5)
            return SYSTEM_CLOCK.sleep(ms, signal)
          }
          now += ms
          if (now > endsAt) user.abort()
        },
      },
      random: () => opts.jitter ?? 0.5,
    },
  })
  const outcomes: string[] = []
  try {
    for (const prompt of opts.prompts ?? ["go"]) {
      const gen = core.run(prompt, { signal: user.signal })
      let step = await gen.next()
      while (!step.done) step = await gen.next()
      outcomes.push(step.value.outcome)
    }
  } catch (err) {
    if (!user.signal.aborted) throw err
    outcomes.push("aborted")
  }
  const retries = events.flatMap((e) =>
    e.type === "status" && e.phase === "retrying" && !e.heartbeat
      ? [{ nextDelayMs: e.nextDelayMs ?? 0, detail: e.detail }]
      : [],
  )
  // The abort of the test also gives an `error` event. It is not a stop of the loop.
  const errors = events.filter((e) => e.type === "error" && e.message !== "aborted")
  return { outcomes, requests, waits, toolRuns, retries, errors }
}

describe("an Anthropic stream that always closes with no end and no text", () => {
  for (const [name, cut] of [
    ["only message_start", START],
    ["pings and message_start", PING + START + PING],
    ["in thinking", START + THINKING],
    ["after a closed thinking block", START + CLOSED_THINKING],
    ["in a tool call", START + call('{"n":')],
  ] as const) {
    it(`${name}: the same request, ${LIMIT} retries in 24 h, then waiting`, async () => {
      const r = await run([cut])
      expect(r.outcomes).toEqual(["waiting"])
      expect(r.requests).toHaveLength(1 + LIMIT)
      expect(new Set(r.requests).size).toBe(1)
      expect(r.toolRuns).toBe(0)
      expect(r.retries.map((e) => e.nextDelayMs)).toEqual([2000, 4000, 8000])
      expect(r.errors).toEqual([
        {
          type: "error",
          message: `Stopped after ${LIMIT} retries: the server closed the stream with no answer.`,
          code: "no_answer",
          hint: "The server closed the stream with no answer. Try again, or change the prompt.",
          recoverable: false,
        },
      ])
    })
  }

  for (const [name, cut] of [
    ["nothing at all", ""],
    ["only pings", PING + PING],
  ] as const) {
    it(`${name}: no limit in 24 h, a wait from 2 s to 60 s, and the status of an empty reply`, async () => {
      const r = await run([cut], { jitter: 1 })
      expect(r.outcomes).toEqual(["aborted"])
      expect(r.errors).toEqual([])
      expect(r.requests.length).toBeGreaterThan(1000)
      const delays = r.retries.map((e) => e.nextDelayMs)
      expect(delays[0]).toBe(2000)
      expect(delays).toEqual(delays.toSorted((a, b) => a - b))
      expect(delays.at(-1)).toBe(60_000)
      expect(new Set(r.retries.map((e) => e.detail))).toEqual(new Set(["empty_reply"]))
    })
  }
})

describe("the count of the cuts", () => {
  const cuts = Array.from({ length: LIMIT }, () => CUT)

  it("one cut, then a good reply: completed", async () => {
    const r = await run([CUT, GOOD])
    expect(r.outcomes).toEqual(["completed"])
    expect(r.requests).toHaveLength(2)
    expect(r.errors).toEqual([])
  })

  it("a completed tool call sets it back", async () => {
    const r = await run([...cuts, TOOL_ROUND, ...cuts, TOOL_ROUND, ...cuts, GOOD])
    expect(r.outcomes).toEqual(["completed"])
    expect(r.requests).toHaveLength(3 * LIMIT + 3)
    expect(r.toolRuns).toBe(2)
  })

  it("a completed reply sets it back", async () => {
    const r = await run([...cuts, GOOD, ...cuts, GOOD], { prompts: ["one", "two"] })
    expect(r.outcomes).toEqual(["completed", "completed"])
    expect(r.requests).toHaveLength(2 * LIMIT + 2)
  })

  it("a connection reset between the cuts is no progress", async () => {
    const r = await run([CUT, broken("network_error"), ...cuts])
    expect(r.outcomes).toEqual(["waiting"])
    expect(r.requests).toHaveLength(LIMIT + 2)
  })
})

it("an abort in the wait after a cut ends it at once, with no new request", async () => {
  const startedAt = performance.now()
  const r = await run([CUT, GOOD], { abortInWait: true })
  expect(r.outcomes).toEqual(["aborted"])
  expect(r.requests).toHaveLength(1)
  expect(r.waits).toEqual([2000])
  expect(performance.now() - startedAt).toBeLessThan(1000)
})

describe("a fault that is not a clean close has no limit", () => {
  for (const [name, reply] of [
    ["a reset after message_start", broken("network_error")],
    ["a stall", broken("stream_idle")],
    ["a timeout", broken("attempt_too_long")],
    ["HTTP 429", httpError(429, "rate_limit_error")],
    ["HTTP 529", httpError(529, "overloaded_error")],
    ["HTTP 500", httpError(500, "api_error")],
    ["HTTP 503", httpError(503, "api_error")],
    [
      "an overload frame after message_start",
      START + frame({ type: "error", error: { type: "overloaded_error", message: "busy" } }),
    ],
  ] as const) {
    it(name, async () => {
      const r = await run([reply], { max: 100 })
      expect(r.outcomes).toEqual(["aborted"])
      expect(r.requests).toHaveLength(100)
      expect(r.errors).toEqual([])
    })
  }
})

describe("a cut after text keeps its path", () => {
  it("the closed thinking block and the text go into the next request", async () => {
    const r = await run([START + CLOSED_THINKING + text(1, "part one"), GOOD])
    expect(r.outcomes).toEqual(["completed"])
    expect(r.requests).toHaveLength(2)
    expect(r.waits).toEqual([])
    const sent = JSON.parse(r.requests[1] ?? "") as { messages: unknown[] }
    expect(sent.messages[1]).toMatchObject({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "plan", signature: "signed" },
        { type: "text", text: "part one" },
      ],
    })
  })

  it("a complete tool call in a cut reply runs one time", async () => {
    const r = await run([START + call('{"n":1}') + stop(0), GOOD])
    expect(r.outcomes).toEqual(["completed"])
    expect(r.requests).toHaveLength(2)
    expect(r.toolRuns).toBe(1)
  })
})
