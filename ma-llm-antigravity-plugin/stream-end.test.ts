/**
 * How an Antigravity stream ends, from the wire bytes through the real adapter,
 * the core assembler and the agent loop. A stream with no finish reason is cut:
 * it must not end the run as "completed".
 *
 * The network client is a fake in memory, and the clock is a fake. Only the
 * watchdog test uses a loopback server and a real retry wait.
 *
 * @module llm/providers/antigravity/stream-end.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import { AgentCore } from "@minimal-agent/core/sdk/agent-core"
import type { AgentEvent } from "@minimal-agent/core/sdk/events"

import { sendOptionsToCanonical } from "../node_modules/@minimal-agent/core/src/llm/codec/request-codec.ts"
import { assembleStreamedResponse } from "../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"
import {
  registerModel,
  registerProvider,
} from "../node_modules/@minimal-agent/core/src/llm/model-registry.ts"
import { canonicalAttemptFn } from "../node_modules/@minimal-agent/core/src/llm/transport/canonical-send.ts"
import { withRetry } from "../node_modules/@minimal-agent/core/src/llm/transport/retry.ts"
import type { RetryClock } from "../node_modules/@minimal-agent/core/src/llm/transport/retry-policy.ts"
import { resetStreamDeltaAccumulator } from "../node_modules/@minimal-agent/core/src/llm/transport/stream-delta.ts"
import { NetworkClient } from "../node_modules/@minimal-agent/core/src/network/client.ts"
import { NetworkResponse } from "../node_modules/@minimal-agent/core/src/network/index.ts"
import { createLlmSideRequest } from "../node_modules/@minimal-agent/core/src/plugins/host/providers/llm-side.ts"
import { getSessionTokens } from "../node_modules/@minimal-agent/core/src/session/session-tokens.ts"
import { runTurn } from "../tests/support/open-reply.ts"
import { pluginSideband } from "../tests/support/sideband.ts"

import { antigravityAdapter, clearAntigravityAdapterState } from "./adapter.ts"
import { clearAntigravityLiveModelsCache } from "./live-models.ts"
import { findAntigravityModel } from "./models.ts"
import {
  type GeminiPart,
  type GeminiSseFrame,
  translateAntigravityStream,
  unfenceJsonText,
} from "./response-stream.ts"
import { clearAntigravitySessionUsage, getAntigravitySessionUsage } from "./session-info.ts"

type SendFn = NonNullable<ConstructorParameters<typeof AgentCore>[0]["sendFn"]>

const MODEL = findAntigravityModel("gemini-4-neon-high")
if (!MODEL) throw new Error("test fixture: gemini-4-neon-high must be in the catalog")

// Names of their own, so that no other test file sees a changed provider.
const PROVIDER_ID = "stream-end-antigravity"
registerProvider({ ...antigravityAdapter, id: PROVIDER_ID } as never)
registerModel({ ...MODEL, providerId: PROVIDER_ID } as never)

beforeEach(() => {
  clearAntigravityAdapterState()
  clearAntigravitySessionUsage()
  clearAntigravityLiveModelsCache()
})
afterEach(() => {
  resetStreamDeltaAccumulator()
  // The project id stays for the life of the process, also for the next test file.
  clearAntigravityLiveModelsCache()
})

/** The run is aborted at this request: an error with no retry limit gets here. */
const REQUEST_LIMIT = 12

const sse = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
const candidate = (parts: GeminiPart[], finishReason?: string) =>
  sse({ response: { responseId: "r", candidates: [{ content: { parts }, finishReason }] } })
const say = (text: string, finishReason?: string) => candidate([{ text }], finishReason)
const call = (n: number, finishReason?: string) =>
  candidate([{ functionCall: { id: `call_${n}`, name: "Demo", args: { n } } }], finishReason)
const END = say("end", "STOP")
const UNSPECIFIED = "FINISH_REASON_UNSPECIFIED"

function fakeClock(): RetryClock {
  let now = 1_000_000
  return { now: () => now, sleep: async (ms) => void (now += ms) }
}

/** The body of one reply. A function makes a new stream for each request. */
type Reply = string | (() => ReadableStream<Uint8Array>)

/** Run one turn. The model request `n` gets `replies[n]`. The last one repeats. */
const run = (...replies: Reply[]) => runTurns(replies)
/** The same, for a call with a JSON schema. */
const runJson = (...replies: string[]) =>
  runTurns(replies, {
    outputFormat: { type: "json_schema", name: "title", schema: { type: "object" } },
  })

async function runTurns(replies: Reply[], format: Pick<CanonicalRequest, "outputFormat"> = {}) {
  const inputs: unknown[] = []
  /** The messages that core gives to each request. */
  const sent: string[] = []
  /** The `request` part of each wire body. The id outside it has the time. */
  const bodies: Array<Record<string, unknown>> = []
  const errors: Array<Extract<AgentEvent, { type: "error" }>> = []
  const stopper = new AbortController()
  let requests = 0
  /** The usage that core counted for the full turn. */
  let usage: unknown
  const networkClient = {
    async request(opts: { url: string; body?: string }): Promise<Response> {
      if (opts.url.includes("loadCodeAssist")) {
        return Response.json({ cloudaicompanionProject: "test-project" })
      }
      bodies.push(JSON.parse(opts.body ?? "{}").request)
      const reply = replies[Math.min(requests, replies.length - 1)] ?? ""
      if (++requests >= REQUEST_LIMIT) stopper.abort()
      const body = typeof reply === "string" ? reply : reply()
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    },
  }
  const sendFn: SendFn = async function* (opts) {
    sent.push(JSON.stringify(opts.messages))
    const events = antigravityAdapter.run(
      { ...sendOptionsToCanonical(opts as never), modelId: "gemini-4-neon-high", ...format },
      MODEL as never,
      {
        auth: { kind: "oauth", token: "test-token" },
        sessionId: "stream-end",
        networkClient,
      } as never,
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
      },
    },
    sendFn,
    // Core has no text of its own: with none, a cut text ends the turn.
    syntheticTextProviders: [
      {
        kinds: [
          "continue.stream_interrupted",
          "assistant.placeholder",
          "runtime.stream_interrupted",
        ],
        text: (kind) => {
          if (kind === "runtime.stream_interrupted") return "SALVAGED"
          return kind === "assistant.placeholder" ? "PLACEHOLDER" : "NUDGE"
        },
      },
    ],
    lifecycle: { turnEnd: (payload) => void (usage = payload.usage) },
    sideband: await pluginSideband(),
    retry: { clock: fakeClock(), random: () => 0 },
  })
  const turn = core.run("go", { signal: stopper.signal })
  let outcome = "aborted"
  /** The error of a paused run: an interactive host shows its message and hint. */
  let error: unknown
  /** The text that the caller of the run gets. */
  let text = ""
  try {
    let step = await turn.next()
    while (!step.done) {
      text += step.value
      step = await turn.next()
    }
    outcome = step.value.outcome
    error = step.value.error
  } catch (err) {
    if (!stopper.signal.aborted) throw err
  }
  const history = JSON.stringify(core.history())
  return { outcome, requests, inputs, sent, bodies, error, errors, usage, text, history }
}

/** How many times `part` is in `text`. */
const times = (text: string, part: string) => text.split(part).length - 1

describe("a stream with no finish reason is sent again", () => {
  const CUT: Record<string, string> = {
    "an empty body": "",
    "a candidate with no finish reason": candidate([]),
    "an unknown frame": sse({ somethingNew: { x: 1 } }),
    "FINISH_REASON_UNSPECIFIED and no content": candidate([], UNSPECIFIED),
    "a thought and then a cut": candidate([{ text: "hmm", thought: true }]),
  }
  for (const [name, reply] of Object.entries(CUT)) {
    it(`${name}: the next good reply completes the run`, async () => {
      const r = await run(reply, reply, END)
      expect(r).toMatchObject({ outcome: "completed", requests: 3 })
      expect(times(r.history, '"end"')).toBe(1)
    })
  }

  it("an empty body goes through the stream watchdog and the real retry", async () => {
    const r = await runTurn({
      adapter: antigravityAdapter,
      model: MODEL,
      scripts: [["END"], [END, "END"]],
      auth: { kind: "oauth", token: "test-token" },
      side: { loadCodeAssist: { cloudaicompanionProject: "p" } },
    })
    expect(r.error).toBeUndefined()
    expect(r).toMatchObject({ requests: 2, response: { text: "end", stopReason: "end_turn" } })
  }, 15_000)

  it("an empty body has no retry limit", async () => {
    const r = await run("")
    expect(r).toMatchObject({ outcome: "aborted", requests: REQUEST_LIMIT })
  })
})

const NO_CONTENT = "The Antigravity server answered with no content, possibly a blocked prompt"
const NO_CONTENT_HINT =
  "The server sent no content. It possibly blocked the prompt: change the prompt, or try again."
const blocked = (blockReason: unknown, more: object = {}) =>
  sse({ response: { responseId: "r", promptFeedback: { blockReason }, ...more } })

describe("a stream with frames but no candidate has a retry limit", () => {
  const NO_CANDIDATE: Record<string, string> = {
    "a block reason with no envelope": sse({ promptFeedback: { blockReason: "SAFETY" } }),
    "an empty candidate list": sse({ response: { candidates: [] } }),
    "a candidate with no field": sse({ response: { candidates: [{}] } }),
    "a candidate with an empty content": sse({ response: { candidates: [{ content: {} }] } }),
    "a candidate with no part": candidate([]),
    "a candidate with no part and FINISH_REASON_UNSPECIFIED": candidate([], UNSPECIFIED),
    "an unknown frame": sse({ somethingNew: { x: 1 } }),
    "the default of the Gemini API enum": blocked("BLOCK_REASON_UNSPECIFIED"),
    "the default of the Vertex AI enum": blocked("BLOCKED_REASON_UNSPECIFIED"),
    "a free text as the reason": blocked("Secret text of the server"),
    "a reason that is too long": blocked("A".repeat(41)),
    "a reason that is not a string": blocked({ text: "SAFETY" }),
    "a null reason": blocked(null),
  }
  for (const [name, reply] of Object.entries(NO_CANDIDATE)) {
    it(`${name}: 3 retries, then waiting, and the text says what occurred`, async () => {
      const r = await run(reply)
      expect(r).toMatchObject({ outcome: "waiting", requests: 4, inputs: [] })
      expect(r.error).toMatchObject({ message: NO_CONTENT, hint: NO_CONTENT_HINT })
      // Core puts its own message in the event at the limit. The hint stays.
      expect(r.errors).toMatchObject([{ code: "no_candidate", hint: NO_CONTENT_HINT }])
      expect(JSON.stringify(r.errors)).not.toMatch(/Secret|AAAA/)
    })
  }

  it("a plain cut keeps its text", async () => {
    const [error] = await events([])
    expect(error).toMatchObject({ type: "stream_error" })
    expect((error as { cause?: Error }).cause?.message).toBe(
      "Antigravity stream closed without a finish reason",
    )
  })
})

// The public Gemini API documents `promptFeedback.blockReason`. No real
// Antigravity frame with it is known: its place in the envelope is an assumption.
describe("a block reason and no candidate", () => {
  for (const reason of ["SAFETY", "PROHIBITED_CONTENT", "A_NEW_REASON"]) {
    it(`${reason}: 1 request, then waiting, and the text has the reason`, async () => {
      const r = await run(blocked(reason), END)
      expect(r).toMatchObject({ outcome: "waiting", requests: 1, inputs: [] })
      const message = `The Antigravity server blocked the prompt (${reason})`
      expect(r.error).toMatchObject({ message })
      expect(r.errors).toMatchObject([{ message, code: "prompt_blocked" }])
    })
  }

  for (const empty of [{}, { content: {} }, { content: { parts: [] } }]) {
    it(`an empty candidate ${JSON.stringify(empty)} does not hide the reason`, async () => {
      const r = await run(blocked("SAFETY", { candidates: [empty] }))
      expect(r).toMatchObject({ outcome: "waiting", requests: 1 })
      expect(r.errors).toMatchObject([{ code: "prompt_blocked" }])
    })
  }

  for (const part of [
    {},
    { text: "" },
    { thoughtSignature: "s" },
    { text: "", thought: true, thoughtSignature: "s" },
  ]) {
    it(`the empty part ${JSON.stringify(part)} is no content`, async () => {
      const candidates = [{ content: { parts: [part] } }]
      const r = await run(blocked("SAFETY", { candidates }))
      expect(r).toMatchObject({ outcome: "waiting", requests: 1 })
      expect(r.errors).toMatchObject([{ code: "prompt_blocked" }])
      const none = await run(candidate([part]))
      expect(none).toMatchObject({ outcome: "waiting", requests: 4 })
      expect(none.errors).toMatchObject([{ code: "no_candidate" }])
    })
  }

  it("a thought is content: with no end it is a cut, and with STOP it is complete", async () => {
    const thought = { text: "hmm", thought: true }
    const cut = await run(blocked("SAFETY") + candidate([thought]))
    expect(cut).toMatchObject({ outcome: "waiting", requests: 4 })
    expect(cut.errors).toMatchObject([{ code: "no_answer" }])
    const full = await run(blocked("SAFETY") + candidate([thought], "STOP"))
    expect(full).toMatchObject({ outcome: "completed", requests: 1 })
  })

  it("a call with no text is content: it runs one time", async () => {
    const r = await run(blocked("SAFETY") + call(0), END)
    expect(r).toMatchObject({ outcome: "completed", requests: 2, inputs: [{ n: 0 }] })
  })

  it("a later frame with only the usage does not change it", async () => {
    const usage = sse({ response: { usageMetadata: { promptTokenCount: 3 } } })
    expect(await run(blocked("SAFETY") + usage)).toMatchObject({ outcome: "waiting", requests: 1 })
  })

  it("a candidate with content wins, in the same frame or a later one", async () => {
    const candidates = [{ content: { parts: [{ text: "hi" }] }, finishReason: "STOP" }]
    for (const reply of [
      blocked("SAFETY", { candidates }),
      blocked("SAFETY") + say("hi", "STOP"),
    ]) {
      const r = await run(reply)
      expect(r).toMatchObject({ outcome: "completed", requests: 1, errors: [] })
      expect(times(r.history, '"hi"')).toBe(1)
    }
  })

  it("a candidate with text and then a cut stays a cut", async () => {
    const r = await run(blocked("SAFETY") + say("part one"), say("part two", "STOP"))
    expect(r).toMatchObject({ outcome: "completed", requests: 2 })
    expect(times(r.history, "part one")).toBe(1)
  })
})

describe("an end that is not a normal end, and no answer", () => {
  const thought: GeminiPart = { text: "hmm", thought: true }
  for (const [reason, code] of [
    ["MALFORMED_FUNCTION_CALL", "finish_reason_malformed_function_call"],
    ["OTHER", "finish_reason_other"],
    ["A_NEW_REASON", "finish_reason_a_new_reason"],
  ] as const) {
    for (const [name, parts] of [
      ["no part", []],
      ["an empty text", [{ text: "" }]],
      ["only a thought", [thought]],
    ] as const) {
      it(`${reason}, ${name}: 3 retries, then waiting, and the error has the reason`, async () => {
        const r = await run(candidate([...parts], reason))
        expect(r).toMatchObject({ outcome: "waiting", requests: 4, inputs: [], text: "" })
        expect(r.error).toMatchObject({ message: expect.stringContaining(`(${reason})`), code })
        // Core puts its own message in the event at the limit. The code and the hint stay.
        expect(r.errors).toMatchObject([{ code, hint: expect.stringContaining(reason) }])
      })
    }

    it(`${reason}: the next good reply completes the run`, async () => {
      const r = await run(candidate([], reason), END)
      expect(r).toMatchObject({ outcome: "completed", requests: 2, errors: [] })
      expect(times(r.history, '"end"')).toBe(1)
      expect(r.bodies[1]).toEqual(r.bodies[0] as Record<string, unknown>)
    })

    it(`${reason}, a JSON schema call: the limit is the same`, async () => {
      for (const parts of [[], [{ text: "\n" }]]) {
        const r = await runJson(candidate(parts, reason))
        expect(r).toMatchObject({ outcome: "waiting", requests: 4 })
        expect(r.errors).toMatchObject([{ code }])
      }
    })

    it(`${reason}, a blank text: the same limit and error`, async () => {
      const r = await run(candidate([{ text: "\n" }], reason))
      expect(r).toMatchObject({ outcome: "waiting", requests: 4 })
      expect(r.errors).toMatchObject([{ code }])
    })

    it(`${reason}, an answer: no change, the turn goes on as before`, async () => {
      const said = await run(say("hi", reason))
      expect(said).toMatchObject({ outcome: "completed", requests: 1, text: "hi", errors: [] })
      const called = await run(call(0, reason), END)
      expect(called).toMatchObject({ outcome: "completed", requests: 2, inputs: [{ n: 0 }] })
    })
  }

  it("a free text as the reason is not shown", async () => {
    const r = await run(candidate([], "Secret text of the server"))
    expect(r).toMatchObject({ outcome: "waiting", requests: 4 })
    expect(r.errors).toMatchObject([{ code: "finish_reason_unknown" }])
    expect(JSON.stringify([r.errors, String(r.error)])).not.toContain("Secret")
  })

  it("the usage of each try is counted by the plugin", async () => {
    await run(counted([], 1000, 50) + candidate([], "MALFORMED_FUNCTION_CALL"))
    expect(getAntigravitySessionUsage()).toMatchObject({ inputTokens: 4000, outputTokens: 200 })
  })

  it("the last finish reason counts", async () => {
    const r = await run(candidate([], "OTHER") + candidate([], "STOP"))
    expect(r).toMatchObject({ outcome: "completed", requests: 1 })
  })

  it("a thought with no finish reason: 3 retries, then waiting", async () => {
    const r = await run(candidate([thought]))
    expect(r).toMatchObject({ outcome: "waiting", requests: 4, inputs: [], text: "" })
    expect(r.errors).toMatchObject([
      { code: "no_answer", hint: expect.stringContaining("no answer") },
    ])
  })
})

describe("a transport error and an overload have no retry limit", () => {
  const error = (code: number, status: string) => sse({ error: { code, status, message: "busy" } })
  const NO_LIMIT: Record<string, Reply> = {
    "a 503 frame": error(503, "UNAVAILABLE"),
    "a 429 frame": error(429, "RESOURCE_EXHAUSTED"),
    "a thought and then a connection reset": () => {
      const chunk = new TextEncoder().encode(candidate([{ text: "hmm", thought: true }]))
      let sent = false
      return new ReadableStream({
        pull(c) {
          if (sent) c.error(Object.assign(new Error("socket reset"), { code: "ECONNRESET" }))
          else c.enqueue(chunk)
          sent = true
        },
      })
    },
  }
  for (const [name, reply] of Object.entries(NO_LIMIT)) {
    it(name, async () => {
      expect(await run(reply)).toMatchObject({ outcome: "aborted", requests: REQUEST_LIMIT })
    })
  }
})

describe("content and then a cut", () => {
  for (const [name, reply] of [
    ["no finish reason", say("part one")],
    [UNSPECIFIED, say("part one", UNSPECIFIED)],
  ] as const) {
    it(`text, ${name}: the run continues, and the history has the text one time`, async () => {
      const r = await run(reply, say("part two", "STOP"))
      expect(r).toMatchObject({ outcome: "completed", requests: 2 })
      expect(times(r.history, "part one")).toBe(1)
      expect(times(r.history, "part two")).toBe(1)
    })
  }

  it("complete tool calls: each runs one time, and the result is in the history", async () => {
    const r = await run(call(0) + call(1), END)
    expect(r).toMatchObject({ outcome: "completed", requests: 2 })
    expect(r.inputs).toEqual([{ n: 0 }, { n: 1 }])
    expect(times(r.history, '"type":"tool_use"')).toBe(2)
    expect(times(r.history, '"type":"tool_result"')).toBe(2)
    // The second request is a new one: it has the two results.
    expect(times(r.sent[0] ?? "", '"type":"tool_result"')).toBe(0)
    expect(times(r.sent[1] ?? "", '"type":"tool_result"')).toBe(2)
  })

  it("a complete tool call: core gets a salvaged response, not an error", async () => {
    const reply = assembleStreamedResponse(translate([JSON.parse(call(0).slice(6))]))
    const { value } = await reply.next()
    expect(value).toMatchObject({
      stopReason: "tool_use",
      stopDetails: { type: "stream_closed_without_terminal" },
      blocks: [{ type: "tool_use", id: "call_0", input: { n: 0 } }],
    })
  })

  it("a tool call and a damaged frame: no call runs, and the limit stays", async () => {
    const r = await run(`${call(0)}data: {"response":{"cand\n\n`)
    expect(r).toMatchObject({ outcome: "waiting", requests: 4, inputs: [] })
  })
})

describe("normal ends do not change", () => {
  it("STOP with an empty answer", async () => {
    expect(await run(candidate([], "STOP"))).toMatchObject({ outcome: "completed", requests: 1 })
  })

  it("STOP with text", async () => {
    const r = await run(say("hi", "STOP"))
    expect(r).toMatchObject({ outcome: "completed", requests: 1 })
    expect(times(r.history, '"hi"')).toBe(1)
  })

  it("STOP with a tool call", async () => {
    const r = await run(call(0, "STOP"), END)
    expect(r).toMatchObject({ outcome: "completed", requests: 2, inputs: [{ n: 0 }] })
  })

  it("STOP, then a frame with FINISH_REASON_UNSPECIFIED", async () => {
    const r = await run(say("hi", "STOP") + candidate([], UNSPECIFIED))
    expect(r).toMatchObject({ outcome: "completed", requests: 1 })
  })

  it("MAX_TOKENS", async () => {
    // This core has no text for a max_tokens continuation, so the turn ends.
    const r = await run(say("hi", "MAX_TOKENS"))
    expect(r).toMatchObject({ outcome: "truncated", requests: 1 })
    expect(await events([JSON.parse(say("hi", "MAX_TOKENS").slice(6))])).toContainEqual(
      expect.objectContaining({ type: "message_delta", stopReason: "max_tokens" }),
    )
  })

  it("an error frame with a known error is not sent again", async () => {
    const error = { code: 400, message: "bad", status: "INVALID_ARGUMENT" }
    expect(await run(sse({ error }))).toMatchObject({ outcome: "waiting", requests: 1 })
  })
})

function translate(frames: GeminiSseFrame[]): AsyncIterable<CanonicalEvent> {
  const source = (async function* () {
    yield* frames
  })()
  return translateAntigravityStream(source, { modelId: "m" })
}

async function events(frames: GeminiSseFrame[]): Promise<CanonicalEvent[]> {
  return Array.fromAsync(translate(frames))
}

/** A frame with parts and the running usage of the reply. */
const counted = (parts: GeminiPart[], input: number, output: number) =>
  sse({
    response: {
      candidates: [{ content: { parts } }],
      usageMetadata: { promptTokenCount: input, candidatesTokenCount: output },
    },
  })
const parse = (reply: string) =>
  reply
    .split("\n\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line.slice(6)) as GeminiSseFrame)

/** A network for the real send of core. Each model request gets `reply`. */
function wire(reply: string) {
  let requests = 0
  const networkClient = new NetworkClient({
    primary: {
      id: "fake",
      request: async ({ url }) => {
        const side = url.includes("loadCodeAssist")
        if (!side) requests++
        return new NetworkResponse({
          status: 200,
          headers: { "content-type": "text/event-stream" },
          transport: { id: "fake", protocol: "h2", endIsSure: true },
          body: new Response(side ? '{"cloudaicompanionProject":"p"}' : reply).body,
        })
      },
    },
  })
  return { networkClient, requests: () => requests }
}

describe("the usage of a reply that is cut", () => {
  const DEMO = { functionCall: { id: "call_0", name: "Demo", args: { n: 0 } } }
  // The usage of a frame is a running count, so the last one is the total.
  const CUT = {
    "a tool call": counted([{ text: "a" }], 1000, 5) + counted([DEMO], 1000, 50),
    text: counted([{ text: "a" }], 1000, 5) + counted([{ text: "b" }], 1000, 50),
  }
  for (const [name, reply] of Object.entries(CUT)) {
    it(`${name}: the usage is in the response, and the reply is not complete`, async () => {
      const gen = assembleStreamedResponse(translate(parse(reply)))
      let step = await gen.next()
      while (!step.done) step = await gen.next()
      expect(step.value.usage).toMatchObject({ input_tokens: 1000, output_tokens: 50 })
      expect(step.value.stopDetails?.type).toBe("stream_closed_without_terminal")
      expect(step.value.providerMessageId).toBeUndefined()
    })

    it(`${name}: core and the plugin count the usage one time`, async () => {
      const r = await run(reply, END)
      expect(r).toMatchObject({ outcome: "completed", requests: 2 })
      expect(r.usage).toMatchObject({ inputTokens: 1000, outputTokens: 50 })
      expect(getAntigravitySessionUsage()).toMatchObject({ inputTokens: 1000, outputTokens: 50 })
    })
  }

  for (const [name, reply] of Object.entries(CUT)) {
    it(`${name}: the session total of the real send gets the usage one time`, async () => {
      const { networkClient } = wire(reply)
      const before = getSessionTokens()
      const gen = canonicalAttemptFn({
        // The credential is given here, so core does not read the store.
        auth: { type: "provider", auth: { kind: "oauth", token: "test-token" } },
        model: MODEL.id,
        selectedProviderId: PROVIDER_ID,
        messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
        networkClient,
      } as never)
      let step = await gen.next()
      while (!step.done) step = await gen.next()
      const after = getSessionTokens()
      expect(after.input - before.input).toBe(1000)
      expect(after.output - before.output).toBe(50)
      expect(after.turns - before.turns).toBe(1)
    })
  }

  it("a normal end counts the usage one time", async () => {
    const r = await run(counted([{ text: "a" }], 1000, 50) + END)
    expect(r.usage).toMatchObject({ inputTokens: 1000, outputTokens: 50 })
    expect(getAntigravitySessionUsage()).toMatchObject({ inputTokens: 1000, outputTokens: 50 })
  })

  it("a cut with no usage frame sends no usage", async () => {
    const list = await events(parse(say("a")))
    expect(list.map((ev) => ev.type)).toEqual([
      "message_start",
      "text_start",
      "text_delta",
      "text_stop",
      "stream_error",
    ])
  })
})

describe("a JSON schema reply that is cut", () => {
  const PARTIAL = '{"title":"Fi'
  const FULL = '{"title":"Fix"}'
  const CUT_MESSAGE = "The JSON reply was cut before its end"
  const DAMAGED = 'data: {"response":{"cand\n\n'

  for (const [name, reply, before] of [
    ["no usage", say(PARTIAL), ["message_start"]],
    ["usage", counted([{ text: PARTIAL }], 1000, 50), ["message_start", "message_delta"]],
  ] as const) {
    it(`${name}: gives the error, no text block and no partial JSON`, async () => {
      const list = await Array.fromAsync(unfenceJsonText(translate(parse(reply))))
      expect(list.map((ev) => ev.type)).toEqual([...before, "stream_error"])
      expect(JSON.stringify(list)).not.toContain("title")
    })

    it(`${name}: 3 retries of the full request, then waiting`, async () => {
      const r = await runJson(reply)
      expect(r).toMatchObject({ outcome: "waiting", requests: 4, text: "" })
      expect(r.error).toMatchObject({ message: CUT_MESSAGE, code: "json_reply_cut" })
      expect(r.errors).toMatchObject([
        { code: "json_reply_cut", hint: expect.stringContaining("JSON") },
      ])
      // The title plugin sorts errors by these words.
      expect(CUT_MESSAGE).not.toMatch(/stream closed|terminated/i)
      expect(JSON.stringify([r.history, r.errors, String(r.error)])).not.toContain("title")
    })
  }

  it("each try is the full first request: no continue text and no partial reply", async () => {
    const r = await runJson(say(PARTIAL))
    expect(r.bodies).toHaveLength(4)
    const [first] = r.bodies
    expect(first?.contents).toEqual([{ role: "user", parts: [{ text: "go" }] }])
    for (const body of r.bodies) expect(body).toEqual(first as typeof body)
    expect(JSON.stringify(r.bodies)).not.toMatch(/NUDGE|SALVAGED|PLACEHOLDER|"model"|Fi/)
  })

  it("the end of a JSON can come only from the model, not from a continue request", async () => {
    // `1` is valid JSON, and it is also the end of a list that was cut.
    const r = await runJson(say("[1,"), say("1", "STOP"))
    expect(r.requests).toBe(2)
    expect(r.bodies[1]).toEqual(r.bodies[0] as Record<string, unknown>)
  })

  it("the caller gets only the full JSON of the next reply", async () => {
    const r = await runJson(say(PARTIAL), say(`\`\`\`json\n${FULL}\n\`\`\``, "STOP"))
    expect(r).toMatchObject({ outcome: "completed", requests: 2, text: FULL, errors: [] })
    expect(times(r.history, "title")).toBe(1)
  })

  it("the plugin total has the usage of each cut try", async () => {
    await runJson(counted([{ text: PARTIAL }], 1000, 50))
    expect(getAntigravitySessionUsage()).toMatchObject({ inputTokens: 4000, outputTokens: 200 })
  })

  it("an empty body still has no retry limit", async () => {
    expect(await runJson("")).toMatchObject({ outcome: "aborted", requests: REQUEST_LIMIT })
  })

  it("a thought and then a cut has the same retry limit", async () => {
    const r = await runJson(candidate([{ text: "hmm", thought: true }]))
    expect(r).toMatchObject({ outcome: "waiting", requests: 4 })
    expect(r.errors).toMatchObject([{ code: "no_answer" }])
  })

  it("text, a complete tool call, a cut: the call runs one time, and the text is dropped", async () => {
    const r = await runJson(say(PARTIAL) + call(0), say(FULL, "STOP"))
    expect(r).toMatchObject({ outcome: "completed", requests: 2, inputs: [{ n: 0 }], text: FULL })
    const second = JSON.stringify(r.bodies[1])
    expect(times(second, '"functionResponse"')).toBe(1)
    // Core adds its note about the tool results. It is not the continue text.
    expect(times(second, "SALVAGED")).toBe(1)
    expect(second).not.toMatch(/NUDGE|title/)
  })

  it("text, a tool call, a damaged frame: the full request goes again, with a limit", async () => {
    const r = await runJson(say(PARTIAL) + call(0) + DAMAGED)
    expect(r).toMatchObject({ outcome: "waiting", requests: 4, inputs: [], text: "" })
    for (const body of r.bodies) expect(body).toEqual(r.bodies[0] as typeof body)
  })
})

describe("a JSON side call that is cut after text", () => {
  const CUT = say('{"title":"Fi')
  const schema = { type: "object" }

  it("the retrying send of core has the same limit", async () => {
    const { networkClient, requests } = wire(CUT)
    const opts = {
      auth: { type: "provider", auth: { kind: "oauth", token: "test-token" } },
      model: MODEL.id,
      selectedProviderId: PROVIDER_ID,
      messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      outputConfig: { format: { type: "json_schema", schema } },
      networkClient,
    } as never
    const clock = fakeClock()
    const gen = withRetry(
      () => {
        if (requests() >= REQUEST_LIMIT) throw new Error("no limit")
        return canonicalAttemptFn(opts)
      },
      { clock, random: () => 0 },
    )
    const err = await gen.next().then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(err).toMatchObject({ code: "json_reply_cut" })
    expect(requests()).toBe(4)
  })

  it("`llm.request` sends one time and gives no partial JSON", async () => {
    const { networkClient, requests } = wire(CUT)
    const request = createLlmSideRequest({
      attemptFn: (opts) => canonicalAttemptFn({ ...opts, networkClient } as never),
      resolveAuth: async () =>
        ({ type: "provider", auth: { kind: "oauth", token: "test-token" } }) as never,
      sessionProviderId: () => PROVIDER_ID,
      sessionCredentialName: () => undefined,
    })
    const result = await request({
      purpose: "title",
      model: MODEL.id,
      system: "s",
      userText: "u",
      outputSchema: { schema },
    } as never)
    expect(requests()).toBe(1)
    expect(result).toMatchObject({ text: "", stopReason: "error", reason: "transport" })
    expect(JSON.stringify(result)).not.toContain('{\\"title')
  })
})
