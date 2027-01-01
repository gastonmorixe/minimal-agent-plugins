/**
 * An error frame inside an HTTP 200 stream of the OpenAI Chat format, from the
 * wire bytes through each adapter, the auth refresh, the watchdog, the
 * assembler and the agent loop. The only fake is the network transport.
 *
 * Before a `finish_reason` the frame fails the attempt, and the class of its
 * code decides what the loop does. It never ends the turn as `completed`.
 *
 * @module tests/chat-stream-error.test
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test"

import {
  type OpenAIChatChunk,
  translateOpenAIChatStream,
} from "@minimal-agent/core/plugin-api/llm/openai-chat"
import type { ProviderAuth } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import { parseSse } from "@minimal-agent/core/plugin-api/utils/sse-parser"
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
import { bootstrapHuggingFace, huggingfaceAdapter } from "../ma-llm-huggingface-plugin/adapter.ts"
import { bootstrapMeta, metaAdapter } from "../ma-llm-meta-plugin/adapter.ts"
import { bootstrapOpenAI, openaiAdapter } from "../ma-llm-openai-plugin/adapter.ts"
import { makeTestRegistry } from "../ma-llm-openai-plugin/lib/test-registry.ts"
import { openAIChatCompletionsCodec } from "../ma-llm-openai-plugin/surface-codecs.ts"
import { bootstrapOpencode, opencodeAdapter } from "../ma-llm-opencode-go-plugin/adapter.ts"
import { bootstrapOpencodeZen, opencodeZenAdapter } from "../ma-llm-opencode-zen-plugin/adapter.ts"
import { bootstrapOpenRouter, openrouterAdapter } from "../ma-llm-openrouter-plugin/adapter.ts"
import { bootstrapWafer, waferAdapter } from "../ma-llm-wafer-plugin/adapter.ts"
import { assembleStreamedResponse } from "../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"
import {
  registerModel,
  registerProvider,
} from "../node_modules/@minimal-agent/core/src/llm/model-registry.ts"
import { canonicalAttemptFn } from "../node_modules/@minimal-agent/core/src/llm/transport/canonical-send.ts"
import { withRetry } from "../node_modules/@minimal-agent/core/src/llm/transport/retry.ts"
import { resetStreamDeltaAccumulator } from "../node_modules/@minimal-agent/core/src/llm/transport/stream-delta.ts"
import { NetworkClient } from "../node_modules/@minimal-agent/core/src/network/client.ts"
import { NetworkResponse } from "../node_modules/@minimal-agent/core/src/network/index.ts"

import { frame } from "./support/open-reply.ts"

type SendFn = NonNullable<ConstructorParameters<typeof AgentCore>[0]["sendFn"]>
type Spec = { id: string; surfaceId: string }

const CHAT = "openai-chat-completions"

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

const PROVIDERS: ReadonlyArray<readonly [name: string, adapter: object, model: Spec]> = [
  ["openai", openaiAdapter, chatModel(bootstrapOpenAI)],
  ["openrouter", openrouterAdapter, chatModel(bootstrapOpenRouter)],
  ["opencode-go", opencodeAdapter, chatModel(bootstrapOpencode)],
  ["opencode-zen", opencodeZenAdapter, chatModel(bootstrapOpencodeZen)],
  ["grok", grokAdapter, chatModel(bootstrapGrok)],
  ["meta", metaAdapter, chatModel(bootstrapMeta)],
  ["huggingface", huggingfaceAdapter, chatModel(bootstrapHuggingFace)],
  ["clinepass", clinepassAdapter, chatModel(bootstrapClinepass)],
  ["wafer", waferAdapter, chatModel(bootstrapWafer)],
  [
    "generic-endpoint",
    genericEndpointAdapter,
    {
      id: "generic-chat",
      surfaceId: CHAT,
      displayName: "generic-chat",
      capabilities: openAIChatCompletionsCodec.defaultCapabilities,
      pricing: openAIChatCompletionsCodec.defaultPricing,
    } as Spec,
  ],
]

// Names of their own, so that no other test file sees a changed provider.
for (const [name, adapter, model] of PROVIDERS) {
  const providerId = `chat-stream-error-${name}`
  registerProvider({ ...adapter, id: providerId } as never)
  registerModel({ ...model, providerId } as never)
}

const ENV: Record<string, string> = {
  MINIMAL_AGENT_ENDPOINT: "http://generic.invalid/v1/chat/completions",
  MINIMAL_AGENT_FORMAT: CHAT,
}
const savedEnv: Record<string, string | undefined> = {}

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
      find: (id: string) =>
        id === DELTA_SURFACE_ID ? openAIChatDeltaCodec : openAIChatCompletionsCodec,
      list: () => [openAIChatCompletionsCodec, openAIChatDeltaCodec],
    },
  } as never)
})

afterAll(() => {
  for (const key of Object.keys(ENV)) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

afterEach(() => resetStreamDeltaAccumulator())

const DONE = "data: [DONE]\n\n"
const chunk = (delta: object, finish_reason: string | null = null) =>
  frame({ id: "c", model: "m", choices: [{ index: 0, delta, finish_reason }] })
const say = (content: string) => chunk({ content })
const STOP = chunk({}, "stop") + DONE
const CALL = chunk({
  tool_calls: [
    { index: 0, id: "call_a", type: "function", function: { name: "Demo", arguments: '{"n":1}' } },
  ],
})
const RUN_CALL = CALL + chunk({}, "tool_calls") + DONE

/** Invented texts that must not reach an event, a log or an error message. */
const SECRET = "sk-canary-0123456789"
const CANARIES = [
  SECRET,
  "sk_canary_word",
  "pk-canary-word",
  "key-canary-word",
  "AIzaCanaryWord",
  "ghp_canaryword",
  "xai-canary-word",
  "gsk_canaryword",
  "Bearer canary",
  "canary0a1b2c3d4e5f",
  "canary-0123456789",
  // It holds words that core knows.
  "sk-canary-rate_limit-billing",
  // Keys of letters in one case, which have the form of a code.
  "hf_abcdefghijklmnopqr",
  "rk_live_canary",
  "glpat-abcdefgh",
  "xoxe-canary-word",
  "sk.canary.word",
  "AKIACANARYWORD",
  "ASIACANARYWORD",
  "nvapi-canary-word",
  "pplx-canary-word",
  "tgp_canary_word",
]
/** The places of a frame that can hold a secret. */
const leaks = (secret: string) => [
  frame({ error: secret }),
  error(secret),
  error(null, secret),
  error(1113, secret),
  frame({ error: { message: secret } }),
  frame({ error: { code: { message: secret }, error: { message: secret } } }),
]
const error = (code: unknown, type?: string) =>
  frame({ error: { message: `PROBE 401 ${SECRET}`, type, code } })
// The code and the type of the frames of the fake server run (probe-429).
const RATE = error("rate_limit_exceeded", "rate_limit_error")
const QUOTA = error("insufficient_quota", "insufficient_quota")
const AUTH = error("invalid_api_key", "invalid_request_error")

/** The error of a side request (a title, a summary) after its retries. */
async function sideSendError(reply: string): Promise<unknown> {
  let waits = 0
  const body = () => new Response(reply).body as ReadableStream<Uint8Array>
  const gen = withRetry(
    () => assembleStreamedResponse(translateOpenAIChatStream(parseSse<OpenAIChatChunk>(body()))),
    {
      clock: {
        now: () => 0,
        // Some classes have no limit, so the test stops the retries.
        sleep: async () => {
          if (++waits > 5) throw new Error("test: enough retries")
        },
      },
      random: () => 0,
    },
  )
  try {
    for (;;) if ((await gen.next()).done) return undefined
  } catch (err) {
    return err
  }
}

/** One turn that gets `replies` in order. The last one repeats. */
async function turn(replies: string[], opts: { provider?: string; auth?: ProviderAuth } = {}) {
  const provider = opts.provider ?? "openai"
  const model = PROVIDERS.find(([name]) => name === provider)?.[2]
  if (!model) throw new Error(`no provider ${provider}`)
  const ran: unknown[] = []
  const bodies: string[] = []
  const events: Array<{ type: string } & Record<string, unknown>> = []
  const stopper = new AbortController()
  let now = 1_000_000
  const networkClient = new NetworkClient({
    primary: {
      id: "fake",
      request: async (input: { method?: string; body?: unknown }) => {
        const headers = { "content-type": "text/event-stream" }
        const reply = replies[Math.min(bodies.length, replies.length - 1)] ?? ""
        if (input.method !== "POST") throw new Error("unexpected side request")
        bodies.push(String(input.body))
        if (bodies.length >= 12) stopper.abort()
        const { body } = new Response(reply)
        return new NetworkResponse({ status: 200, headers, transport: { id: "fake" }, body })
      },
    } as never,
  })
  const core = new AgentCore({
    auth: { type: "provider", auth: opts.auth ?? { kind: "api-key", key: "test" } },
    model: model.id,
    providerId: `chat-stream-error-${provider}`,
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
    retry: {
      clock: { now: () => now, sleep: async (ms) => void (now += ms) },
      random: () => 0.5,
    },
  })
  let outcome: string
  let failure: unknown
  try {
    const gen = core.run("hi", { signal: stopper.signal, emitDeltas: true })
    let step = await gen.next()
    while (!step.done) step = await gen.next()
    outcome = step.value.outcome
    failure = step.value.error
  } catch (err) {
    outcome = "threw"
    failure = err
  }
  // What a UI shows: a `retry-boundary` drops the text of the failed attempt.
  const shown = new Map<string, string>()
  for (const e of events) {
    const id = String(e.id)
    if (e.type === "text_delta") shown.set(id, (shown.get(id) ?? "") + String(e.text))
    if (e.type === "retry-boundary") shown.delete(id)
  }
  return {
    outcome,
    ran,
    bodies,
    requests: bodies.length,
    failure,
    message: failure instanceof Error ? failure.message : undefined,
    seen: [...shown.values()].join("|"),
    boundaries: events.filter((e) => e.type === "retry-boundary").length,
    waits: events.filter((e) => e.type === "status" && !e.heartbeat).map((e) => e.phase),
    errors: events.filter((e) => e.type === "error"),
    history: JSON.stringify(core.history()),
    log: JSON.stringify(events),
  }
}

const count = (text: string, part: string) => text.split(part).length - 1

describe("Chat error frame in a 200 stream, before a finish_reason", () => {
  it("(a) a rate limit before any text: a retry, then success", async () => {
    const r = await turn([RATE, say("answer") + STOP])
    expect(r.outcome).toBe("completed")
    expect(r.requests).toBe(2)
    expect(r.waits).toEqual(["retrying"])
    expect(r.seen).toBe("answer")
    expect(count(r.history, "answer")).toBe(1)
  })

  it("(b) a rate limit after some text: the text is in the history one time", async () => {
    const r = await turn([say("par") + RATE, say("partial answer") + STOP])
    expect(r.outcome).toBe("completed")
    expect(r.requests).toBe(2)
    // The failed text is not in the next request, and the UI drops it.
    expect(r.bodies[1]).toBe(r.bodies[0] ?? "")
    expect(r.boundaries).toBe(1)
    expect(r.seen).toBe("partial answer")
    expect(count(r.history, "par")).toBe(1)
  })

  it("(c) a rate limit after a complete tool call: the tool runs one time", async () => {
    for (const end of ["", DONE]) {
      const r = await turn([CALL + RATE + end, RUN_CALL, say("end") + STOP])
      expect(r.outcome).toBe("completed")
      expect(r.ran).toEqual([{ n: 1 }])
      expect(r.requests).toBe(3)
      expect(count(r.history, '"type":"tool_use"')).toBe(1)
    }
  })

  it("(d) a quota frame: the turn waits for the host, with no retry", async () => {
    for (const reply of [
      QUOTA,
      QUOTA + DONE,
      say("par") + QUOTA,
      error(429, "insufficient_quota"),
      error(402, "insufficient_quota"),
    ]) {
      const r = await turn([reply])
      expect(r.outcome).toBe("waiting")
      expect(r.requests).toBe(1)
      expect(r.errors).toHaveLength(1)
      expect(r.message).toContain("insufficient_quota")
    }
  })

  it("(d) a quota next to an overload word: waiting, with no retry", async () => {
    const r = await turn([error("engine_overloaded", "insufficient_quota")])
    expect([r.outcome, r.requests]).toEqual(["waiting", 1])
  })

  it("(g) an unknown code: 3 retries, then waiting", async () => {
    for (const [reply, code] of [
      [error("brand_new_code"), "brand_new_code"],
      [error(1113), "code_1113"],
      [error(null), "unknown_error"],
      [frame({ error: "it broke" }), "unknown_error"],
    ] as const) {
      const r = await turn([say("par") + reply])
      expect(r.outcome).toBe("waiting")
      expect(r.requests).toBe(4)
      expect(String(r.errors[0]?.message)).toContain(`"${code}"`)
    }
  })

  it("(h) a server overload: more retries than the limit of an unknown code", async () => {
    for (const reply of [
      error("server_error"),
      error("overloaded_error"),
      error("service_unavailable_error"),
      error("server_is_overloaded"),
      error("slow_down"),
      error(null, "engine_overloaded_error"),
      error("engine_overloaded"),
      error("too_many_requests"),
      error(503),
    ]) {
      const down = Array.from({ length: 8 }, () => say("par") + reply)
      const r = await turn([...down, say("answer") + STOP])
      expect(r.outcome).toBe("completed")
      expect(r.requests).toBe(9)
      expect(r.seen).toBe("answer")
    }
  })

  it("(i) an auth error: one more request, no token refresh, then waiting", async () => {
    for (const reply of [AUTH, error(401), error("401"), say("par") + error(401)]) {
      let refreshes = 0
      const auth = {
        kind: "oauth",
        token: "t",
        refresh: async () => ({ token: `t${++refreshes}` }),
      } as unknown as ProviderAuth
      const r = await turn([reply], { auth })
      expect(refreshes).toBe(0)
      expect(r.outcome).toBe("waiting")
      expect(r.requests).toBe(2)
      expect(r.message).not.toContain("401")
    }
  })

  it("an error in the same chunk as finish_reason is an error, and no call runs", async () => {
    const both = frame({
      id: "c",
      error: { code: 502, message: "x" },
      choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }],
    })
    const r = await turn([CALL + both, say("end") + STOP])
    expect(r.outcome).toBe("completed")
    expect(r.requests).toBe(2)
    expect(r.ran).toEqual([])
  })

  it("no text of the provider is in an event, an error or the retry limit message", async () => {
    for (const reply of [RATE, QUOTA, AUTH, error("brand_new_code"), ...CANARIES.flatMap(leaks)]) {
      const r = await turn([say("par") + reply, reply])
      const err = r.failure as object | undefined
      const own = Object.getOwnPropertyNames(err ?? {}).map((k) => Reflect.get(err ?? {}, k))
      const side = await sideSendError(reply)
      const all = [r.log, r.history, String(err), Bun.inspect(own), Bun.inspect(side)].join("\n")
      for (const canary of CANARIES) expect(all).not.toContain(canary)
    }
  })

  it("a string error with a word that has a class: the class stays, the text is not shown", async () => {
    const r = await turn([frame({ error: "my-billing-canary" })])
    expect([r.outcome, r.requests]).toEqual(["waiting", 1])
    expect(r.log + r.history + r.message).not.toContain("canary")
    const known = await turn([frame({ error: "insufficient_quota" })])
    expect(known.message).toContain("insufficient_quota")
  })
})

describe("Chat finish_reason error", () => {
  const FAILED = chunk({}, "error")

  it("an error frame in the next chunk decides: a 502 has no limit", async () => {
    for (const late of [error(502), error(502) + DONE]) {
      const text = Array.from({ length: 8 }, () => say("par") + FAILED + late)
      const t = await turn([...text, say("answer") + STOP])
      expect([t.outcome, t.requests, t.seen]).toEqual(["completed", 9, "answer"])
      expect(t.history).not.toContain("par")
      const call = Array.from({ length: 8 }, () => CALL + FAILED + late)
      const c = await turn([...call, RUN_CALL, say("end") + STOP])
      expect([c.outcome, c.requests]).toEqual(["completed", 10])
      expect(c.ran).toEqual([{ n: 1 }])
    }
    const quota = await turn([CALL + FAILED + QUOTA])
    expect([quota.outcome, quota.requests, quota.ran]).toEqual(["waiting", 1, []])
  })

  it("no error frame: 3 retries, then waiting, and no call runs", async () => {
    for (const reply of [FAILED, say("par") + FAILED, CALL + FAILED]) {
      for (const end of ["", DONE]) {
        const r = await turn([reply + end])
        expect([r.outcome, r.requests, r.ran]).toEqual(["waiting", 4, []])
        expect(String(r.errors[0]?.message)).toContain('"finish_reason_error"')
      }
    }
    const good = await turn([CALL + FAILED + DONE, RUN_CALL, say("end") + STOP])
    expect([good.outcome, good.requests, good.ran]).toEqual(["completed", 3, [{ n: 1 }]])
  })

  const NETWORK = chunk({}, "network_error")

  it("network_error, then a 502 frame: a retry, and the good answer", async () => {
    const r = await turn([say("par") + NETWORK + error(502) + DONE, say("answer") + STOP])
    expect([r.outcome, r.requests, r.seen]).toEqual(["completed", 2, "answer"])
    expect(r.history).not.toContain("par")
  })

  it("network_error, then a 502 frame: the call of the failed reply does not run", async () => {
    const r = await turn([CALL + NETWORK + error(502) + DONE, say("answer") + STOP])
    expect([r.outcome, r.requests, r.ran]).toEqual(["completed", 2, []])
  })

  it("network_error with no frame: the same result as error", async () => {
    for (const start of ["", say("par"), CALL]) {
      const r = await turn([start + NETWORK + DONE])
      expect([r.outcome, r.requests, r.ran]).toEqual(["waiting", 4, []])
      const same = await turn([start + FAILED + DONE])
      expect([r.outcome, r.requests, r.message]).toEqual([
        same.outcome,
        same.requests,
        same.message,
      ])
    }
  })

  it("control: a different unknown finish_reason completes, as before", async () => {
    const t = await turn([say("answer") + chunk({}, "eos_token") + DONE])
    expect([t.outcome, t.requests, t.seen]).toEqual(["completed", 1, "answer"])
    const c = await turn([CALL + chunk({}, "eos_token") + DONE, say("end") + STOP])
    expect([c.outcome, c.requests, c.ran]).toEqual(["completed", 2, [{ n: 1 }]])
  })

  it("a late error frame after a different unknown finish_reason changes nothing", async () => {
    const eos = chunk({}, "eos_token")
    const t = await turn([say("answer") + eos + error(502) + DONE])
    expect([t.outcome, t.requests, t.seen]).toEqual(["completed", 1, "answer"])
    const c = await turn([CALL + eos + error(502) + DONE, say("end") + STOP])
    expect([c.outcome, c.requests, c.ran]).toEqual(["completed", 2, [{ n: 1 }]])
    // Before the end mark, the same frame fails the attempt.
    const early = await turn([say("par") + error(502) + eos + DONE, say("answer") + STOP])
    expect([early.outcome, early.requests, early.seen]).toEqual(["completed", 2, "answer"])
  })
})

describe("Chat controls: no change", () => {
  it("an error with only empty values on each chunk is no error", async () => {
    for (const empty of [
      { code: null, message: null },
      { code: 0, message: "" },
    ]) {
      const part = (delta: object, finish_reason: string | null) =>
        frame({ id: "c", error: empty, choices: [{ index: 0, delta, finish_reason }] })
      const r = await turn([part({ content: "answer" }, null) + part({}, "stop") + DONE])
      expect([r.outcome, r.requests, r.seen]).toEqual(["completed", 1, "answer"])
    }
  })

  it("an empty error object is no error", async () => {
    const r = await turn([frame({ id: "c", error: {} }) + say("answer") + STOP])
    expect([r.outcome, r.requests, r.seen]).toEqual(["completed", 1, "answer"])
  })

  it("(e) finish_reason stop with an empty answer is completed", async () => {
    const r = await turn([STOP])
    expect(r.outcome).toBe("completed")
    expect(r.requests).toBe(1)
  })

  it("(f) an error frame after a finish_reason changes nothing", async () => {
    for (const late of [RATE, QUOTA, AUTH, error("brand_new_code")]) {
      const text = await turn([say("answer") + chunk({}, "stop") + late + DONE])
      expect(text.outcome).toBe("completed")
      expect(text.requests).toBe(1)
      expect(count(text.history, "answer")).toBe(1)
      const call = await turn([CALL + chunk({}, "tool_calls") + late + DONE, say("end") + STOP])
      expect(call.outcome).toBe("completed")
      expect(call.requests).toBe(2)
      expect(call.ran).toEqual([{ n: 1 }])
    }
  })
})

describe("Chat error frame through each adapter", () => {
  for (const [provider] of PROVIDERS) {
    it(`${provider}: a rate limit retries, a quota waits`, async () => {
      const rate = await turn([RATE, say("answer") + STOP], { provider })
      expect([rate.outcome, rate.requests, rate.seen]).toEqual(["completed", 2, "answer"])
      const quota = await turn([QUOTA], { provider })
      expect([quota.outcome, quota.requests]).toEqual(["waiting", 1])
    })

    it(`${provider}: finish_reason error is not completed`, async () => {
      const reply = CALL + chunk({}, "error")
      const late = await turn([reply + error(502), say("answer") + STOP], { provider })
      expect([late.outcome, late.requests, late.ran]).toEqual(["completed", 2, []])
      const none = await turn([reply + DONE], { provider })
      expect([none.outcome, none.requests, none.ran]).toEqual(["waiting", 4, []])
    })
  }
})

describe("Delta frame path of generic-endpoint", () => {
  it("finish_reason error is not completed, and no call runs", async () => {
    process.env.MINIMAL_AGENT_FORMAT = DELTA_SURFACE_ID
    const provider = "generic-endpoint"
    for (const late of ["", DONE, error(502)]) {
      for (const reply of [say("par"), CALL]) {
        const r = await turn([reply + chunk({}, "error") + late], { provider })
        expect([r.outcome, r.requests, r.ran]).toEqual(["waiting", 4, []])
      }
    }
  })

  afterEach(() => {
    process.env.MINIMAL_AGENT_FORMAT = CHAT
    clearDeltaSessions()
  })

  it("engine_overloaded has no limit, and a quota next to it waits", async () => {
    process.env.MINIMAL_AGENT_FORMAT = DELTA_SURFACE_ID
    const provider = "generic-endpoint"
    const down = Array.from({ length: 8 }, () => error("engine_overloaded"))
    const r = await turn([...down, say("answer") + STOP], { provider })
    expect([r.outcome, r.requests, r.seen]).toEqual(["completed", 9, "answer"])
    // Only the delta path sends the envelope.
    expect(JSON.parse(r.bodies[0] ?? "{}")).toHaveProperty("canon", 1)
    const quota = await turn(
      [
        frame({
          error: {
            code: "upstream_error",
            type: "engine_overloaded",
            provider_type: "insufficient_quota",
          },
        }),
      ],
      { provider },
    )
    expect([quota.outcome, quota.requests]).toEqual(["waiting", 1])
  })
})
