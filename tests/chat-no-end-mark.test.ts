/**
 * How a Chat Completions stream ends when an end mark is absent, from the wire
 * bytes through each adapter, the assembler and the agent loop. The end marks
 * are a `finish_reason` and `data: [DONE]`. The only fake is the network.
 *
 * With no mark, a named provider cut the reply. A generic endpoint can be a
 * server that never sends a mark, so its text is kept with a warning.
 *
 * @module tests/chat-no-end-mark.test
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test"

import { AgentCore } from "@minimal-agent/core/sdk/agent-core"

import { bootstrapClinepass, clinepassAdapter } from "../ma-llm-clinepass-plugin/adapter.ts"
import {
  bootstrapGenericEndpoint,
  genericEndpointAdapter,
} from "../ma-llm-generic-endpoint-plugin/adapter.ts"
import {
  clearDeltaSessions,
  DELTA_SURFACE_ID,
  openAIChatDeltaCodec,
} from "../ma-llm-generic-endpoint-plugin/delta-codec.ts"
import { bootstrapGrok, grokAdapter } from "../ma-llm-grok-plugin/adapter.ts"
import { grokChatCompletionsCodec } from "../ma-llm-grok-plugin/surface-codecs.ts"
import { bootstrapHuggingFace, huggingfaceAdapter } from "../ma-llm-huggingface-plugin/adapter.ts"
import { bootstrapMeta, metaAdapter } from "../ma-llm-meta-plugin/adapter.ts"
import { bootstrapOpenAI, openaiAdapter } from "../ma-llm-openai-plugin/adapter.ts"
import { makeTestRegistry } from "../ma-llm-openai-plugin/lib/test-registry.ts"
import { openAIChatCompletionsCodec } from "../ma-llm-openai-plugin/surface-codecs.ts"
import { bootstrapOpencode, opencodeAdapter } from "../ma-llm-opencode-go-plugin/adapter.ts"
import { bootstrapOpencodeZen, opencodeZenAdapter } from "../ma-llm-opencode-zen-plugin/adapter.ts"
import { bootstrapOpenRouter, openrouterAdapter } from "../ma-llm-openrouter-plugin/adapter.ts"
import { bootstrapWafer, waferAdapter } from "../ma-llm-wafer-plugin/adapter.ts"
import {
  registerModel,
  registerProvider,
} from "../node_modules/@minimal-agent/core/src/llm/model-registry.ts"
import { canonicalAttemptFn } from "../node_modules/@minimal-agent/core/src/llm/transport/canonical-send.ts"
import { SYSTEM_CLOCK } from "../node_modules/@minimal-agent/core/src/llm/transport/retry-policy.ts"
import { resetStreamDeltaAccumulator } from "../node_modules/@minimal-agent/core/src/llm/transport/stream-delta.ts"
import { NetworkClient } from "../node_modules/@minimal-agent/core/src/network/client.ts"
import { NetworkResponse } from "../node_modules/@minimal-agent/core/src/network/index.ts"

import { frame } from "./support/open-reply.ts"

type SendFn = NonNullable<ConstructorParameters<typeof AgentCore>[0]["sendFn"]>
type Spec = { id: string; surfaceId: string }

const CHAT = "openai-chat-completions"
const GENERIC = "generic-endpoint"

/** The first Chat model that a bootstrap registers. */
function chatModel(bootstrap: (ctx: never) => void): Spec {
  const specs: Spec[] = []
  const reg = makeTestRegistry()
  const models = { ...reg.models, register: (spec: Spec) => void specs.push(spec) }
  bootstrap({ models, providers: reg.providers } as never)
  const model = specs.find((m) => m.surfaceId === CHAT)
  if (!model) throw new Error("no Chat model")
  return model
}

const NAMED: ReadonlyArray<readonly [name: string, adapter: object, model: Spec]> = [
  ["openai", openaiAdapter, chatModel(bootstrapOpenAI)],
  ["openrouter", openrouterAdapter, chatModel(bootstrapOpenRouter)],
  ["opencode-go", opencodeAdapter, chatModel(bootstrapOpencode)],
  ["opencode-zen", opencodeZenAdapter, chatModel(bootstrapOpencodeZen)],
  ["grok", grokAdapter, chatModel(bootstrapGrok)],
  ["meta", metaAdapter, chatModel(bootstrapMeta)],
  ["huggingface", huggingfaceAdapter, chatModel(bootstrapHuggingFace)],
  ["clinepass", clinepassAdapter, chatModel(bootstrapClinepass)],
  ["wafer", waferAdapter, chatModel(bootstrapWafer)],
]
const GENERIC_MODEL = {
  id: "generic-chat",
  surfaceId: CHAT,
  displayName: "generic-chat",
  capabilities: openAIChatCompletionsCodec.defaultCapabilities,
  pricing: openAIChatCompletionsCodec.defaultPricing,
} as Spec
const PROVIDERS = [...NAMED, [GENERIC, genericEndpointAdapter, GENERIC_MODEL] as const]
const ALL = PROVIDERS.map(([name]) => name)

// Names of their own, so that no other test file sees a changed provider.
for (const [name, adapter, model] of PROVIDERS) {
  const providerId = `chat-no-end-mark-${name}`
  registerProvider({ ...adapter, id: providerId } as never)
  registerModel({ ...model, providerId } as never)
}

const ENV: Record<string, string> = {
  MINIMAL_AGENT_ENDPOINT: "http://generic.invalid/v1/chat/completions",
  MINIMAL_AGENT_FORMAT: CHAT,
}
const savedEnv: Record<string, string | undefined> = {}
/** The Chat codec that the generic endpoint finds. The last plugin to register wins. */
let chatCodec = openAIChatCompletionsCodec

beforeAll(() => {
  for (const [key, value] of Object.entries(ENV)) {
    savedEnv[key] = process.env[key]
    process.env[key] = value
  }
  const reg = makeTestRegistry()
  bootstrapGenericEndpoint({
    models: reg.models,
    providers: reg.providers,
    surfaceCodecs: {
      register() {},
      find: (id: string) => (id === DELTA_SURFACE_ID ? openAIChatDeltaCodec : chatCodec),
      list: () => [chatCodec, openAIChatDeltaCodec],
    },
  } as never)
})

afterAll(() => {
  for (const key of Object.keys(ENV)) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

afterEach(() => {
  resetStreamDeltaAccumulator()
  clearDeltaSessions()
  chatCodec = openAIChatCompletionsCodec
  abortInWaitAfter = undefined
  process.env.MINIMAL_AGENT_FORMAT = CHAT
})

const DONE = "data: [DONE]\n\n"
const COUNTS = { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 }
const chunk = (delta: object, finish_reason: string | null = null, more: object = {}) =>
  frame({ id: "c", model: "m", choices: [{ index: 0, delta, finish_reason }], ...more })
const say = (content: string, more: object = {}) => chunk({ content }, null, more)
const THINK = chunk({ reasoning_content: "hmm" })
/** The usage frame of the OpenAI format, and the form with an empty delta. */
const USAGE = frame({ id: "c", model: "m", choices: [], usage: COUNTS })
const USAGE_EMPTY_DELTA = chunk({ content: "" }, null, { usage: COUNTS })
const END = say("end") + chunk({}, "stop") + DONE
const CALL = chunk({
  tool_calls: [
    { index: 0, id: "call_a", type: "function", function: { name: "Demo", arguments: '{"n":1}' } },
  ],
})
/** A prompt count only: the server made no output. */
const USAGE_PROMPT = frame({ id: "c", choices: [], usage: { prompt_tokens: 5, total_tokens: 5 } })
/** The start of a data line that the end of the body cut. */
const CUT_LINE = 'data: {"id":"c","choices":[{"ind'
const DAMAGED = `${CUT_LINE}\n\n`

/** The run is aborted at this request: an error with no retry limit gets here. */
const REQUEST_LIMIT = 12

/** Set by a test: the user aborts in the real wait that comes after this request. */
let abortInWaitAfter: number | undefined

/** A reply: its bytes, or a function that makes a new body for each request. */
type Reply = string | (() => ReadableStream<Uint8Array>)

/** One turn that gets `replies` in order. The last one repeats. */
async function turn(provider: string, ...replies: Reply[]) {
  return await turnWithin({ requests: REQUEST_LIMIT }, provider, ...replies)
}

/** The same, and the user aborts at a number of requests or after a time on the fake clock. */
async function turnWithin(
  limit: { requests?: number; ms?: number },
  provider: string,
  ...replies: Reply[]
) {
  const model = PROVIDERS.find(([name]) => name === provider)?.[2]
  if (!model) throw new Error(`no provider ${provider}`)
  const ran: unknown[] = []
  const events: Array<{ type: string } & Record<string, unknown>> = []
  const stopper = new AbortController()
  let requests = 0
  let now = 1_000_000
  const networkClient = new NetworkClient({
    primary: {
      id: "fake",
      request: async (input: { method?: string }) => {
        if (input.method !== "POST") throw new Error("unexpected side request")
        const reply = replies[Math.min(requests, replies.length - 1)] ?? ""
        if (++requests >= (limit.requests ?? Number.POSITIVE_INFINITY)) stopper.abort()
        const body = typeof reply === "string" ? new Blob([reply]).stream() : reply()
        const headers = { "content-type": "text/event-stream" }
        return new NetworkResponse({
          status: 200,
          headers,
          transport: { id: "fake", endIsSure: true },
          body,
        })
      },
    } as never,
  })
  const core = new AgentCore({
    auth: { type: "provider", auth: { kind: "api-key", key: "test" } },
    model: model.id,
    providerId: `chat-no-end-mark-${provider}`,
    systemPrompt: "",
    maxTokens: 4096,
    networkClient: networkClient as never,
    toolRegistry: { list: () => [] },
    toolExecutor: {
      execute: async ({ input }) => {
        ran.push(input)
        return { content: "ok", isError: false }
      },
    },
    eventSink: { emit: (event) => void events.push(event as never) },
    sendFn: canonicalAttemptFn as SendFn,
    // Core has no text of its own: with none, a cut text ends the turn.
    syntheticTextProviders: [
      {
        kinds: ["continue.stream_interrupted", "assistant.placeholder"],
        text: (kind) => (kind === "assistant.placeholder" ? "PLACEHOLDER" : "NUDGE"),
      },
    ],
    retry: {
      clock: {
        now: () => now,
        sleep: async (ms, signal) => {
          if (requests !== abortInWaitAfter) {
            now += ms
            if (now - 1_000_000 > (limit.ms ?? Number.POSITIVE_INFINITY)) stopper.abort()
            return
          }
          AbortSignal.timeout(20).addEventListener("abort", () => stopper.abort())
          await SYSTEM_CLOCK.sleep(60_000, signal)
        },
      },
      random: () => 0.5,
    },
  })
  let outcome = "aborted"
  let error: unknown
  try {
    const gen = core.run("go", { signal: stopper.signal })
    let step = await gen.next()
    while (!step.done) step = await gen.next()
    outcome = step.value.outcome
    error = step.value.error
  } catch (err) {
    if (!stopper.signal.aborted) throw err
  }
  const waits = events.flatMap((e) =>
    e.type === "status" && e.phase === "retrying" && !e.heartbeat ? [Number(e.nextDelayMs)] : [],
  )
  /** The `detail` of the retry statuses, each value one time. */
  const details = [
    ...new Set(events.flatMap((e) => (e.phase === "retrying" ? [e.detail ?? "none"] : []))),
  ]
  const notices = events.flatMap((e) =>
    e.type === "notice" ? [(e.notice as { kind: string }).kind] : [],
  )
  const { code, hint } = (error ?? {}) as { code?: string; hint?: string }
  /** All that the user can read: the events and the last error. */
  const shown = JSON.stringify(events) + String(error)
  return {
    end: [outcome, requests, notices] as const,
    ran,
    waits,
    details,
    code,
    hint,
    shown,
    history: JSON.stringify(core.history()),
  }
}

const count = (text: string, part: string) => text.split(part).length - 1

const WARNED = ["completed", 1, ["stop_reason_unknown"]]
const CONTINUED = ["completed", 2, ["stream_interrupted_continuing"]]
const TRUNCATED = ["truncated", 2, ["stream_interrupted_continuing", "stream_interrupted_capped"]]
/** 3 retries, then the turn waits for the host. */
const LIMITED = ["waiting", 4, []]
const NO_LIMIT = ["aborted", REQUEST_LIMIT, []]

describe("Chat with no end mark: a named provider cut the reply", () => {
  for (const [provider] of NAMED) {
    it(`${provider}: text: one continuation, then truncated`, async () => {
      const good = await turn(provider, say("par"), END)
      expect(good.end).toEqual(CONTINUED as never)
      expect(count(good.history, '"par"')).toBe(1)
      const bad = await turn(provider, say("par"))
      expect(bad.end).toEqual(TRUNCATED as never)
    })

    it(`${provider}: only thinking: 3 retries, then waiting with a reason`, async () => {
      const bad = await turn(provider, THINK)
      expect(bad.end).toEqual(LIMITED as never)
      expect(bad.code).toBe("no_answer")
      expect(bad.hint).toContain("no answer")
      expect(bad.details).toEqual(["none"])
      expect((await turn(provider, THINK, END)).end).toEqual(["completed", 2, []])
    })

    it(`${provider}: a final usage frame: completed, with a warning`, async () => {
      for (const usage of [USAGE, USAGE_EMPTY_DELTA]) {
        for (const start of [say("hi"), THINK + say("hi"), THINK]) {
          expect((await turn(provider, start + usage)).end).toEqual(WARNED as never)
        }
      }
    })
  }
})

describe("Chat with no end mark: usage that is not a sign of an end", () => {
  const running = { usage: COUNTS }
  const CASES: Record<string, string> = {
    "a content frame with usage null": say("a", { usage: null }),
    "a content frame with a usage object": say("a", running),
    "a thinking frame, then text, each with usage":
      chunk({ reasoning_content: "hmm" }, null, running) + say("a", running),
    "usage null in a frame with no content": say("a") + chunk({}, null, { usage: null }),
    "usage in each content frame": say("a", running) + say("b", running),
    "usage in each frame, and a keepalive last": say("a", running) + USAGE_EMPTY_DELTA,
    "usage before the text": USAGE + say("a"),
    "usage before more text": say("a") + USAGE + say("b"),
    "usage before a keepalive": say("a") + USAGE + chunk({ content: "" }),
    "an empty usage": say("a") + frame({ id: "c", choices: [], usage: {} }),
  }
  for (const [name, reply] of Object.entries(CASES)) {
    it(`${name}: a cut`, async () => {
      expect((await turn("opencode-go", reply, END)).end).toEqual(CONTINUED as never)
    })
  }

  it("a last frame with usage and no choices is final, also after running counts", async () => {
    const starts = [say("a", running), say("a", { usage: null }), say("a") + USAGE + say("b")]
    for (const start of starts) {
      expect((await turn("opencode-go", start + USAGE)).end).toEqual(WARNED as never)
    }
  })
})

describe("Chat with [DONE] and no finish_reason", () => {
  for (const provider of ALL) {
    it(`${provider}: completed, with a warning`, async () => {
      for (const reply of [say("hi"), THINK + say("hi"), THINK, say("hi") + USAGE]) {
        expect((await turn(provider, reply + DONE)).end).toEqual(WARNED as never)
      }
    })
  }
})

/** The waits start at 2 s or more, and they grow to the ceiling of 60 s. */
function expectGrowingWaits(waits: number[]): void {
  expect(waits.length).toBeGreaterThanOrEqual(REQUEST_LIMIT - 1)
  expect(waits).toEqual(waits.toSorted((a, b) => a - b))
  expect(waits[0]).toBeGreaterThanOrEqual(2000)
  expect(waits.at(-1)).toBeGreaterThan(20_000)
  expect(waits.at(-1)).toBeLessThanOrEqual(60_000)
}

describe("Chat with nothing from the server is a connection fault", () => {
  const EMPTY: Record<string, string> = {
    "an empty body": "",
    "only a comment": ": keepalive\n\n",
    "only keepalives": chunk({ role: "assistant", content: "" }) + frame({ id: "c", choices: [] }),
    "only a prompt count": USAGE_PROMPT,
    "only a cut line": CUT_LINE,
  }
  for (const provider of ALL) {
    it(`${provider}: retries with no limit, and a good reply completes the turn`, async () => {
      for (const reply of Object.values(EMPTY)) {
        const r = await turn(provider, reply)
        expect(r.end).toEqual(NO_LIMIT as never)
        expectGrowingWaits(r.waits)
        expect(r.details).toEqual(["empty_reply"])
      }
      const down = Array.from({ length: 10 }, () => "")
      expect((await turn(provider, ...down, END)).end).toEqual(["completed", 11, []])
    })
  }

  it("a user abort ends the wait at once", async () => {
    for (const provider of ["openai", "opencode-go", GENERIC]) {
      abortInWaitAfter = 5
      const from = performance.now()
      expect((await turn(provider, "")).end).toEqual(["aborted", 5, []])
      expect(performance.now() - from).toBeLessThan(10_000)
    }
  })

  it("[DONE] alone is an answer with no content: 1 request and a warning", async () => {
    for (const provider of ALL) {
      expect((await turn(provider, DONE)).end).toEqual(WARNED as never)
    }
  })

  it("a text of only white space is no answer", async () => {
    for (const provider of ["openai", GENERIC]) {
      expect((await turn(provider, say(" \n"))).end[0]).toBe("truncated")
    }
  })
})

describe("generic-endpoint, plain Chat", () => {
  it("text with no mark: completed, with a warning and no retry", async () => {
    for (const codec of [openAIChatCompletionsCodec, grokChatCompletionsCodec]) {
      chatCodec = codec
      for (const reply of [say("hi"), THINK + say("hi"), say("hi") + USAGE, say("hi") + CUT_LINE]) {
        const r = await turn(GENERIC, reply)
        expect(r.end).toEqual(WARNED as never)
        expect(count(r.history, '"hi"')).toBe(1)
      }
    }
  })

  it("only thinking with no mark: 3 retries, then waiting", async () => {
    expect((await turn(GENERIC, THINK)).end).toEqual(LIMITED as never)
  })
})

describe("generic-endpoint, delta proxy", () => {
  const delta = (...replies: Reply[]) => {
    process.env.MINIMAL_AGENT_FORMAT = DELTA_SURFACE_ID
    return turn(GENERIC, ...replies)
  }
  const COMMITTED = frame({ type: "delta.done", prefix_len: 2, prefix_hash: "h1" })

  it("no answer and no mark: 3 retries, then waiting", async () => {
    for (const reply of [THINK, THINK + DONE, DONE]) {
      const r = await delta(reply)
      expect(r.end).toEqual(LIMITED as never)
      expect(r.code).toBe("no_answer")
      clearDeltaSessions()
    }
  })

  it("nothing from the server: retries with no limit, then a good reply", async () => {
    for (const reply of ["", ": keepalive\n\n", USAGE_PROMPT]) {
      const r = await delta(reply)
      expect(r.end).toEqual(NO_LIMIT as never)
      expectGrowingWaits(r.waits)
      expect(r.details).toEqual(["empty_reply"])
      clearDeltaSessions()
    }
    const down = Array.from({ length: 10 }, () => "")
    expect((await delta(...down, END)).end).toEqual(["completed", 11, []])
  })

  it("text with no finish_reason and no delta.done stays a cut", async () => {
    for (const reply of [say("par"), say("par") + DONE]) {
      expect((await delta(reply, END)).end).toEqual(CONTINUED as never)
      clearDeltaSessions()
    }
  })

  it("text and delta.done: completed, with a warning", async () => {
    expect((await delta(say("hi") + DONE + COMMITTED)).end).toEqual(WARNED as never)
  })
})

describe("Chat with no text, but not empty: a limit for 24 hours", () => {
  const DAY = { ms: 24 * 60 * 60_000 }
  /** A text of the server that looks like a key. It must not be shown. */
  const SECRET = "sk-secret-0123456789"
  const answer = {
    id: "c",
    object: "chat.completion",
    model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: SECRET }, finish_reason: "stop" }],
    usage: COUNTS,
  }
  const error = (code: string) => ({ error: { message: `bad key ${SECRET}`, code } })
  const REASONING = chunk({ reasoning: "hmm" })
  const CLOSED = "closed the stream with no answer"
  const NO_STREAM = "did not send a stream"
  /** The reply, the number of requests, and a part of the text for the user. */
  const CASES: Record<string, readonly [reply: string, requests: number, text: string]> = {
    "a. only the field reasoning": [REASONING, 4, CLOSED],
    "a. reasoning, then usage": [REASONING + USAGE, 4, CLOSED],
    "a. a field that core does not know": [chunk({ new_field: [{ x: "y" }] }), 4, CLOSED],
    "a. a message in place of a delta": [
      frame({ id: "c", choices: answer.choices.map((c) => ({ ...c, finish_reason: null })) }),
      4,
      CLOSED,
    ],
    "a. the text of a choice": [frame({ id: "c", choices: [{ index: 0, text: "x" }] }), 4, CLOSED],
    "a. an answer, then a keepalive": [REASONING + chunk({ content: "" }), 4, CLOSED],
    "a. a null choice, then an answer": [
      frame({ id: "c", choices: [null, { index: 1, delta: { reasoning: "hmm" } }] }),
      4,
      CLOSED,
    ],
    "b. usage with output tokens": [USAGE, 4, CLOSED],
    "b. only reasoning tokens": [
      frame({
        id: "c",
        choices: [],
        usage: { completion_tokens_details: { reasoning_tokens: 3 } },
      }),
      4,
      CLOSED,
    ],
    "b. a keepalive with output tokens": [USAGE_EMPTY_DELTA, 4, CLOSED],
    "c. a permanent JSON error": [
      JSON.stringify(error("invalid_request_error")),
      1,
      "invalid_request_error",
    ],
    "c. a JSON error with a new code": [
      JSON.stringify(error("brand_new_code")),
      4,
      "brand_new_code",
    ],
    "c. a JSON error on many lines": [
      `${JSON.stringify(error("invalid_request_error"), null, 2)}\n`,
      1,
      "invalid_request_error",
    ],
    "d. a JSON answer": [JSON.stringify(answer), 4, NO_STREAM],
    "d. a JSON answer on many lines": [`\n${JSON.stringify(answer, null, 2)}\n`, 4, NO_STREAM],
    "d. a JSON answer with an empty error": [
      JSON.stringify({ error: { code: null }, ...answer }),
      4,
      NO_STREAM,
    ],
    "d. a comment, then a JSON answer": [`: wait\n\n${JSON.stringify(answer)}`, 4, NO_STREAM],
  }
  /** JSON that can be a rate limit or an overload in a shape that core does not know. */
  const UNKNOWN: Record<string, unknown> = {
    "an error of vLLM": { object: "error", message: "x", type: "RateLimitError", code: 429 },
    "a code": { code: 429, msg: "x" },
    "a code and a message": { code: 503, message: "x" },
    "a list of messages": { statusCode: 429, message: ["x"] },
    "a status": { status: 429 },
    "a list of errors": { errors: [{ code: "rate_limit_exceeded" }] },
    "an error in a list": [{ error: { code: 429 } }],
    "a detail": { detail: "x" },
    "no choices": { ...answer, choices: [] },
    "choices as a text": { ...answer, choices: "text" },
  }
  for (const [route, provider, format] of [
    ["openai", "openai", CHAT],
    ["clinepass", "clinepass", CHAT],
    ["generic plain Chat", GENERIC, CHAT],
    ["generic delta proxy", GENERIC, DELTA_SURFACE_ID],
  ] as const) {
    for (const [name, [reply, requests, text]] of Object.entries(CASES)) {
      it(`${route}: ${name}`, async () => {
        process.env.MINIMAL_AGENT_FORMAT = format
        const r = await turnWithin(DAY, provider, reply)
        expect(r.end).toEqual(["waiting", requests, []])
        expect(r.shown).toContain(text)
        expect(r.shown).not.toContain("empty reply")
        expect(r.shown).not.toContain(SECRET)
        expect(r.details).toEqual(requests > 1 ? ["none"] : [])
        clearDeltaSessions()
        if (requests > 1)
          expect((await turn(provider, reply, END)).end).toEqual(["completed", 2, []])
      })
    }

    it(`${route}: an empty body still has no limit`, async () => {
      process.env.MINIMAL_AGENT_FORMAT = format
      const r = await turnWithin(DAY, provider, "")
      expect(r.end[0]).toBe("aborted")
      expect(r.end[1]).toBeGreaterThan(1000)
      expect(r.details).toEqual(["empty_reply"])
    })

    it(`${route}: a JSON error has the class of the same error in a frame`, async () => {
      process.env.MINIMAL_AGENT_FORMAT = format
      const errors: unknown[] = [
        { provider_code: "rate_limit_exceeded", code: "upstream_error" },
        // Only one field says that the error is permanent.
        { code: "upstream_error", provider_code: "insufficient_quota" },
        { code: "upstream_error", provider_type: "insufficient_quota" },
        { type: "insufficient_quota" },
        ...[
          "upstream_timeout",
          "upstream_error",
          "overloaded_error",
          "invalid_api_key",
          "brand_new_code",
        ].map((code) => ({ code })),
        ...[401, 429, 503].map((code) => ({ code })),
        "a text",
      ]
      for (const value of errors) {
        const inFrame = await turn(provider, frame({ error: value }))
        clearDeltaSessions()
        const r = await turn(provider, JSON.stringify({ error: value }))
        clearDeltaSessions()
        expect([value, r.end, r.details]).toEqual([value, inFrame.end, inFrame.details] as never)
      }
      for (const value of [{ message: SECRET }, { code: SECRET, message: SECRET }, SECRET]) {
        expect((await turn(provider, JSON.stringify({ error: value }))).shown).not.toContain(SECRET)
        clearDeltaSessions()
      }
    })

    it(`${route}: JSON that is not clearly an answer has no limit`, async () => {
      process.env.MINIMAL_AGENT_FORMAT = format
      const bodies = Object.values(UNKNOWN).flatMap((v) => [
        JSON.stringify(v),
        JSON.stringify(v, null, 2),
      ])
      for (const body of [...bodies, JSON.stringify(answer).slice(0, 60)]) {
        const r = await turn(provider, body)
        expect([body, r.end, r.details]).toEqual([body, NO_LIMIT, ["empty_reply"]] as never)
        clearDeltaSessions()
      }
    })

    it(`${route}: a JSON rate limit has no limit, as an error frame`, async () => {
      process.env.MINIMAL_AGENT_FORMAT = format
      const r = await turn(provider, JSON.stringify(error("rate_limit_exceeded")))
      expect(r.end).toEqual(NO_LIMIT as never)
      expect(r.details).toEqual(["none"])
    })
  }
})

describe("Chat tool calls with no finish_reason", () => {
  for (const provider of ["openai", "opencode-go", GENERIC]) {
    it(`${provider}: with no mark no call runs, also after a usage frame`, async () => {
      for (const reply of [CALL, CALL + USAGE]) {
        const r = await turn(provider, reply)
        expect(r.end).toEqual(LIMITED as never)
        expect([r.ran, r.code]).toEqual([[], "unfinished_tool_call"])
      }
      const text = await turn(provider, say("par") + CALL, END)
      expect(text.end).toEqual(CONTINUED as never)
      expect(text.ran).toEqual([])
    })

    it(`${provider}: a call that ran does not run again after a cut`, async () => {
      const run = CALL + chunk({}, "tool_calls") + DONE
      for (const cut of ["", THINK]) {
        const r = await turn(provider, run, cut, END)
        expect(r.end).toEqual(["completed", 3, []])
        expect(r.ran).toEqual([{ n: 1 }])
      }
    })
  }
})

describe("Chat finish_reason tool_calls with no tool call", () => {
  const NO_CALL = chunk({}, "tool_calls")
  for (const provider of ["openai", "opencode-go", GENERIC]) {
    it(`${provider}: a retry with a limit, then a visible end`, async () => {
      for (const end of ["", DONE]) {
        expect((await turn(provider, NO_CALL + end)).end).toEqual(LIMITED as never)
        expect((await turn(provider, THINK + NO_CALL + end)).end).toEqual(LIMITED as never)
        expect((await turn(provider, say("par") + NO_CALL + end)).end).toEqual(TRUNCATED as never)
      }
      expect((await turn(provider, NO_CALL + DONE, END)).end).toEqual(["completed", 2, []])
    })
  }

  it("delta proxy: the same, and a call after the finish_reason runs", async () => {
    process.env.MINIMAL_AGENT_FORMAT = DELTA_SURFACE_ID
    expect((await turn(GENERIC, NO_CALL + DONE)).end).toEqual(LIMITED as never)
    clearDeltaSessions()
    const late = await turn(GENERIC, NO_CALL + CALL + DONE, END)
    expect([late.end, late.ran]).toEqual([["completed", 2, []], [{ n: 1 }]])
  })
})

describe("Chat controls: no change", () => {
  const TEXT = new TextEncoder().encode(say("par"))
  /** A body that sends `first`, then breaks. */
  const reset = (first?: Uint8Array) => () => {
    let sent = first === undefined
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) {
          const err = Object.assign(new Error("The socket was closed"), { code: "ECONNRESET" })
          return controller.error(err)
        }
        sent = true
        controller.enqueue(first as Uint8Array)
      },
    })
  }

  for (const provider of ["openai", "opencode-go", GENERIC]) {
    it(`${provider}: a connection reset has no limit`, async () => {
      expect((await turn(provider, reset())).end).toEqual(NO_LIMIT as never)
      expect((await turn(provider, reset(TEXT))).end).toEqual(NO_LIMIT as never)
    })

    it(`${provider}: a 429 and a 503 frame have no limit`, async () => {
      for (const code of [429, 503]) {
        const reply = frame({ error: { code, message: "x" } })
        expect((await turn(provider, reply)).end).toEqual(NO_LIMIT as never)
      }
    })

    it(`${provider}: a normal end, a refusal and a filter need one request`, async () => {
      expect((await turn(provider, END)).end).toEqual(["completed", 1, []])
      expect((await turn(provider, say("hi") + chunk({}, "stop"))).end).toEqual([
        "completed",
        1,
        [],
      ])
      // A refusal with no finish_reason must not go again (session ebe61ea2).
      const refused = await turn(provider, chunk({ refusal: "no" }))
      expect(refused.end).toEqual(WARNED as never)
      const filtered = await turn(provider, say("par") + chunk({}, "content_filter"))
      expect(filtered.end).toEqual(["completed", 1, ["refusal"]])
    })
  }

  it("a damaged frame and no finish_reason: a named provider lost data", async () => {
    for (const end of ["", DONE]) {
      expect((await turn("openai", say("par") + DAMAGED + end, END)).end).toEqual(
        CONTINUED as never,
      )
    }
  })
})
