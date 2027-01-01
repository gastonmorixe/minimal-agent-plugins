/**
 * How an Ollama stream ends, from the wire bytes through the real adapter, the
 * core assembler and the agent loop. A stream with no `done: true` is cut: it
 * must not end the run as "completed" (https://docs.ollama.com/api/errors).
 *
 * The network client is a fake in memory, and the clock is a fake.
 *
 * @module llm/providers/ollama/stream-end.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import { AgentCore } from "@minimal-agent/core/sdk/agent-core"
import type { AgentEvent } from "@minimal-agent/core/sdk/events"

import { sendOptionsToCanonical } from "../node_modules/@minimal-agent/core/src/llm/codec/request-codec.ts"
import { assembleStreamedResponse } from "../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"
import { resetStreamDeltaAccumulator } from "../node_modules/@minimal-agent/core/src/llm/transport/stream-delta.ts"
import { runTurn } from "../tests/support/open-reply.ts"
import { pluginSideband } from "../tests/support/sideband.ts"

import { ollamaAdapter } from "./adapter.ts"
import { ollamaCaps } from "./capabilities.ts"
import { type OllamaChatChunk, translateOllamaStream } from "./response-stream.ts"

type SendFn = NonNullable<ConstructorParameters<typeof AgentCore>[0]["sendFn"]>

const MODEL = {
  id: "m",
  providerId: "ollama",
  surfaceId: "custom",
  displayName: "m",
  capabilities: ollamaCaps({ contextWindow: 128_000 }),
}

/** The run is aborted at this request: an error with no retry limit gets here. */
const REQUEST_LIMIT = 12

afterEach(() => resetStreamDeltaAccumulator())

const line = (message: object, more: object = {}) =>
  `${JSON.stringify({ model: "m", message: { role: "assistant", content: "", ...message }, done: false, ...more })}\n`
const say = (content: string) => line({ content })
const think = (thinking: string) => line({ thinking })
const call = (n: number, args: unknown = { n }) =>
  line({ tool_calls: [{ function: { name: "Demo", arguments: args } }] })
const done = (done_reason?: string) => line({}, { done: true, done_reason })
const END = say("end") + done("stop")

/** The body of one reply. A function makes a new stream for each request. */
type Reply = string | (() => ReadableStream<Uint8Array>)

/** Run one turn. The model request `n` gets `replies[n]`. The last one repeats. */
async function run(...replies: Reply[]) {
  const inputs: unknown[] = []
  /** The messages that core gives to each request. */
  const sent: string[] = []
  const errors: Array<Extract<AgentEvent, { type: "error" }>> = []
  /** The waits before a retry, in ms. */
  const waits: number[] = []
  const details = new Set<string | undefined>()
  const stopper = new AbortController()
  let requests = 0
  let now = 1_000_000
  const networkClient = {
    async request(): Promise<Response> {
      const reply = replies[Math.min(requests, replies.length - 1)] ?? ""
      if (++requests >= REQUEST_LIMIT) stopper.abort()
      return new Response(typeof reply === "string" ? reply : reply())
    },
  }
  const sendFn: SendFn = async function* (opts) {
    sent.push(JSON.stringify(opts.messages))
    const events = ollamaAdapter.run(
      { ...sendOptionsToCanonical(opts as never), modelId: "m" },
      MODEL as never,
      { auth: { kind: "api-key", key: "test" }, sessionId: "stream-end", networkClient } as never,
    )
    return yield* assembleStreamedResponse(events)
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
    eventSink: {
      emit: (event) => {
        if (event.type === "error") errors.push(event)
        if (event.type === "status" && event.phase === "retrying" && !event.heartbeat) {
          waits.push(event.nextDelayMs ?? 0)
          details.add(event.detail)
        }
      },
    },
    sendFn,
    // Core has no text of its own: with none, a cut text ends the turn.
    syntheticTextProviders: [
      {
        kinds: ["continue.stream_interrupted", "assistant.placeholder"],
        text: (kind) => (kind === "assistant.placeholder" ? "PLACEHOLDER" : "NUDGE"),
      },
    ],
    sideband: await pluginSideband(),
    retry: {
      clock: { now: () => now, sleep: async (ms) => void (now += ms) },
      random: () => 0.5,
    },
  })
  const turn = core.run("go", { signal: stopper.signal })
  let outcome = "aborted"
  let error: unknown
  try {
    let step = await turn.next()
    while (!step.done) step = await turn.next()
    outcome = step.value.outcome
    error = step.value.error
  } catch (err) {
    if (!stopper.signal.aborted) throw err
  }
  const history = JSON.stringify(core.history())
  return { outcome, requests, inputs, sent, error, errors, waits, details: [...details], history }
}

/** How many times `part` is in `text`. */
const times = (text: string, part: string) => text.split(part).length - 1

/** The canonical events of the wire lines. */
function events(reply: string): Promise<CanonicalEvent[]> {
  const chunks = reply
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as OllamaChatChunk)
  return Array.fromAsync(
    translateOllamaStream(
      (async function* () {
        yield* chunks
      })(),
    ),
  )
}

describe("no done:true and no answer", () => {
  for (const [name, reply] of [
    ["an empty body", ""],
    ["a line with no content", line({})],
    ["only a thought", think("hmm")],
  ] as const) {
    it(`${name}: the next good reply completes the run`, async () => {
      const r = await run(reply, END)
      expect(r).toMatchObject({ outcome: "completed", requests: 2, errors: [] })
      expect(times(r.history, '"end"')).toBe(1)
    })
  }

  it("only a thought, always: 3 retries, then waiting with a clear reason", async () => {
    const r = await run(think("hmm"))
    expect(r).toMatchObject({ outcome: "waiting", requests: 4, inputs: [] })
    expect(r.error).toMatchObject({ message: expect.stringContaining("done: true") })
    expect(r.errors).toMatchObject([
      { code: "no_answer", hint: expect.stringContaining("no answer") },
    ])
  })

  for (const [name, reply] of [
    ["a thought in a field that is not known", line({ reasoning: "hmm" })],
    ["output tokens and no text", line({}, { eval_count: 7 })],
    ["output tokens, then a keepalive", line({}, { eval_count: 7 }) + line({})],
    ["a message on many lines", JSON.stringify({ message: { content: "hi" } }, null, 2)],
    ["done: true on many lines", JSON.stringify({ done: true }, null, 2)],
  ] as const) {
    it(`${name}, always: 3 retries, then waiting`, async () => {
      const r = await run(reply)
      expect(r).toMatchObject({ outcome: "waiting", requests: 4, details: [undefined] })
      expect(r.errors).toMatchObject([{ code: "no_answer" }])
      expect(await run(reply, END)).toMatchObject({ outcome: "completed", requests: 2 })
    })
  }

  const ERRORS: unknown[] = [
    "rate limit exceeded",
    "503 server busy",
    { code: 429 },
    "model not found",
  ]

  it("an error on many lines: no limit, and no text of the server", async () => {
    const answer = { done: true, message: { content: "hi" } }
    for (const error of ERRORS) {
      for (const body of [{ error }, { error, ...answer }]) {
        const r = await run(JSON.stringify(body, null, 2))
        expect([body, r.requests, r.details]).toEqual([body, REQUEST_LIMIT, ["empty_reply"]])
        for (const text of ["rate limit", "503", "429", "not found"]) {
          expect(JSON.stringify(r.errors) + String(r.error)).not.toContain(text)
        }
      }
    }
  })

  it("an error on one line ends the run with its text, after 1 request", async () => {
    for (const error of ERRORS) {
      // A second request would complete the run.
      await expect(run(JSON.stringify({ error }), END)).rejects.toThrow(String(error))
    }
  })

  it("JSON that is not clearly an answer: no limit", async () => {
    const shapes: Record<string, unknown> = {
      "an error of vLLM": { object: "error", message: "x", type: "RateLimitError", code: 429 },
      "a code": { code: 429, msg: "x" },
      "a code and a message": { code: 503, message: "x" },
      "a list of messages": { statusCode: 429, message: ["x"] },
      "a status": { status: 429 },
      "a list of errors": { errors: [{ code: "rate_limit_exceeded" }] },
      "an error in a list": [{ error: { code: 429 } }],
      "a detail": { detail: "x" },
    }
    const bodies = Object.values(shapes).flatMap((v) => [
      JSON.stringify(v),
      JSON.stringify(v, null, 2),
    ])
    const cut = JSON.stringify({ message: { content: "hi" }, done: true }, null, 2).slice(0, -3)
    for (const body of [...bodies, cut, line({ tool_calls: [] })]) {
      const r = await run(body)
      expect([body, r.requests, r.details]).toEqual([body, REQUEST_LIMIT, ["empty_reply"]])
    }
  })

  // It looks the same as a server that restarts, so there is no maximum.
  for (const [name, reply] of [
    ["an empty body", ""],
    ["a line with no content", line({})],
  ] as const) {
    it(`${name}, always: retries with no limit, and the wait grows`, async () => {
      const r = await run(reply)
      expect(r).toMatchObject({ outcome: "aborted", requests: REQUEST_LIMIT })
      expect(r.waits.length).toBeGreaterThanOrEqual(REQUEST_LIMIT - 1)
      expect(r.waits).toEqual(r.waits.toSorted((a, b) => a - b))
      expect(r.waits[0]).toBeGreaterThanOrEqual(2000)
      expect(r.details).toEqual(["empty_reply"])
      expect(r.waits.at(-1)).toBeGreaterThan(20_000)
      expect(r.waits.at(-1)).toBeLessThanOrEqual(60_000)
      const last = (await events(reply)).at(-1)
      const cause = last?.type === "stream_error" ? (last.cause as Error) : undefined
      expect(cause?.message).toBe("The server sent an empty reply")
      expect(cause).not.toHaveProperty("unknownProviderCode")
    })

    it(`${name}, 10 times, then a good reply: completed`, async () => {
      const r = await run(...Array.from({ length: 10 }, () => reply), END)
      expect(r).toMatchObject({ outcome: "completed", requests: 11, errors: [] })
    })
  }

  it("an empty body goes through the stream watchdog and the real retry", async () => {
    const r = await runTurn({
      adapter: ollamaAdapter as Parameters<typeof runTurn>[0]["adapter"],
      model: MODEL,
      scripts: [["END"], [END, "END"]],
    })
    expect(r.error).toBeUndefined()
    expect(r).toMatchObject({ requests: 2, response: { text: "end", stopReason: "end_turn" } })
  }, 30_000)

  it("a connection reset after a thought has no retry limit", async () => {
    const reset = () => {
      let sent = false
      return new ReadableStream<Uint8Array>({
        pull(c) {
          if (sent) c.error(Object.assign(new Error("socket reset"), { code: "ECONNRESET" }))
          else c.enqueue(new TextEncoder().encode(think("hmm")))
          sent = true
        },
      })
    }
    expect(await run(reset)).toMatchObject({ outcome: "aborted", requests: REQUEST_LIMIT })
  })
})

describe("content and then no done:true", () => {
  it("text: the run continues, and the history has the text one time", async () => {
    const r = await run(say("part one"), say("part two") + done("stop"))
    expect(r).toMatchObject({ outcome: "completed", requests: 2, errors: [] })
    expect(times(r.history, "part one")).toBe(1)
    expect(times(r.history, "part two")).toBe(1)
    expect(times(r.history, "NUDGE")).toBe(1)
  })

  it("text, always: one continuation, then truncated", async () => {
    expect(await run(think("hmm") + say("part"))).toMatchObject({
      outcome: "truncated",
      requests: 2,
    })
  })

  it("two complete calls: each runs one time, and the next request has the results", async () => {
    const r = await run(say("text") + call(0) + call(1), END)
    expect(r).toMatchObject({ outcome: "completed", requests: 2, inputs: [{ n: 0 }, { n: 1 }] })
    expect(times(r.sent[0] ?? "", '"type":"tool_result"')).toBe(0)
    expect(times(r.sent[1] ?? "", '"type":"tool_result"')).toBe(2)
  })

  it("a complete call, then a cut with no answer: the call does not run again", async () => {
    const r = await run(call(0), "", END)
    expect(r).toMatchObject({ outcome: "completed", requests: 3, inputs: [{ n: 0 }] })
    expect(times(r.sent[2] ?? "", '"type":"tool_result"')).toBe(1)
  })

  it("a call with broken arguments does not run", async () => {
    const r = await run(call(0, '{"n":'), END)
    expect(r).toMatchObject({ outcome: "completed", requests: 2, inputs: [] })
  })

  it("the events: the block closes, then one error, and no message_stop", async () => {
    const list = await events(think("hmm") + say("a"))
    expect(list.map((ev) => ev.type)).toEqual([
      "message_start",
      "thinking_start",
      "thinking_delta",
      "thinking_stop",
      "text_start",
      "text_delta",
      "text_stop",
      "stream_error",
    ])
    expect(list.at(-1)).toMatchObject({
      retryable: true,
      upstreamType: "stream_closed_without_terminal",
    })
  })

  it("an error line stays the only error", async () => {
    const list = await events(`${say("a")}{"error":"model failed"}\n`)
    expect(list.filter((ev) => ev.type === "stream_error")).toMatchObject([
      { upstreamType: "ollama_error" },
    ])
    expect(list.map((ev) => ev.type)).not.toContain("message_stop")
  })
})

describe("done:true is a normal end", () => {
  for (const reason of ["stop", "load", "unload", "", undefined]) {
    it(`done_reason ${JSON.stringify(reason)}`, async () => {
      for (const reply of [say("hi"), think("hmm"), ""]) {
        const r = await run(reply + done(reason))
        expect(r).toMatchObject({ outcome: "completed", requests: 1, errors: [] })
      }
      expect(await events(done(reason))).toContainEqual(
        expect.objectContaining({ type: "message_delta", stopReason: "end_turn" }),
      )
    })
  }

  it("with a tool call", async () => {
    const r = await run(call(0) + done("stop"), END)
    expect(r).toMatchObject({ outcome: "completed", requests: 2, inputs: [{ n: 0 }] })
  })

  it("an unknown done_reason is the stop reason error, and a call still runs", async () => {
    expect(await events(say("hi") + done("a_new_reason"))).toContainEqual(
      expect.objectContaining({ type: "message_delta", stopReason: "error" }),
    )
    expect(await events(call(0) + done("a_new_reason"))).toContainEqual(
      expect.objectContaining({ type: "message_delta", stopReason: "tool_use" }),
    )
  })
})
