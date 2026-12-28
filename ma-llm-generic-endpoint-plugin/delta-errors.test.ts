/**
 * Delta-proxy stream errors, incomplete streams, and `cache_durable`.
 *
 * Each turn runs through the core stream assembler, and each failure through
 * the core retry policy and stop table. So the tests check what the agent loop
 * does with the error, not only the shape of the error.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import type { NetworkResponse } from "@minimal-agent/core/plugin-api/net/types"
import { AgentCore } from "@minimal-agent/core/sdk/agent-core"

import { assembleStreamedResponse } from "../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"
import { withRetry } from "../node_modules/@minimal-agent/core/src/llm/transport/retry.ts"
import {
  type ClassifiedError,
  classifyError,
  retryDelayMs,
} from "../node_modules/@minimal-agent/core/src/llm/transport/retry-policy.ts"
import { decideNext } from "../node_modules/@minimal-agent/core/src/sdk/stop-policy.ts"

import { bootstrapGenericEndpoint, genericEndpointAdapter } from "./adapter.ts"
import {
  clearDeltaSessions,
  DELTA_SURFACE_ID,
  getDeltaSession,
  openAIChatDeltaCodec,
} from "./delta-codec.ts"
import type { ModelEntry } from "./lib/host-types.ts"
import { makeTestRegistry } from "./lib/test-registry.ts"

const SID = "sess-errors"

const MODEL: ModelEntry = {
  id: "delta-model",
  providerId: "generic-endpoint",
  surfaceId: DELTA_SURFACE_ID,
  displayName: "delta-model",
  capabilities: openAIChatDeltaCodec.defaultCapabilities,
  pricing: openAIChatDeltaCodec.defaultPricing,
  vendorIds: { firstParty: "delta-model" },
}

function reply(body: string, status = 200): NetworkResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(),
    body: new Blob([body]).stream(),
    transport: { id: "test" },
    async text() {
      return body
    },
    async json() {
      return JSON.parse(body)
    },
  }
}

function chunk(delta: Record<string, unknown>, finishReason: string | null = null): unknown {
  return {
    id: "c1",
    object: "chat.completion.chunk",
    created: 1,
    model: "delta-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
}

function errorBody(code: unknown, message = "proxy detail"): string {
  return JSON.stringify({ error: { code, message } })
}

/** An SSE body: a string is a raw payload, any other value is JSON. */
function sse(...payloads: unknown[]): string {
  return payloads.map((p) => `data: ${typeof p === "string" ? p : JSON.stringify(p)}\n\n`).join("")
}

const TEXT = chunk({ role: "assistant", content: "hi" })
const STOP = chunk({}, "stop")
const TOOL = chunk({
  tool_calls: [{ index: 0, id: "call_a", function: { name: "Read", arguments: "{}" } }],
})
const TOOL_STOP = chunk({}, "tool_calls")

function deltaDone(extra: Record<string, unknown> = {}): unknown {
  return { type: "delta.done", turn_id: "t", prefix_hash: "h1", prefix_len: 2, ...extra }
}

/** The canonical events of one request. It takes its replies from `replies`, in order. */
function deltaEvents(replies: NetworkResponse[]) {
  const req: CanonicalRequest = {
    modelId: "delta-model",
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
  }
  return genericEndpointAdapter.run(req, MODEL, {
    auth: { kind: "custom", headers: {} },
    sessionId: SID,
    networkClient: {
      async request() {
        const next = replies.shift()
        if (!next) throw new Error("test: no more replies")
        return next
      },
    },
  })
}

/** Run one turn against the given replies, in order. */
async function runTurn(...replies: NetworkResponse[]) {
  const total = replies.length
  const turn = assembleStreamedResponse(deltaEvents(replies))
  try {
    let step = await turn.next()
    while (!step.done) step = await turn.next()
    return { response: step.value, calls: total - replies.length }
  } catch (err) {
    return { error: err as Error & { code?: string }, calls: total - replies.length }
  }
}

function classified(err: unknown): ClassifiedError {
  const c = classifyError(err)
  if (!c) throw new Error(`the error has no class: ${String(err)}`)
  return c
}

/** What the agent loop does with a failed attempt. */
function loopDecision(err: unknown) {
  return decideNext(
    { aborted: false, streaks: { maxTokens: 0, interrupted: 0 }, recoveriesTried: [] },
    { kind: "error", error: classified(err) },
  )
}

const ENV: Record<string, string> = {
  MINIMAL_AGENT_ENDPOINT: "http://localhost:8787",
  MINIMAL_AGENT_FORMAT: DELTA_SURFACE_ID,
}
const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const [key, value] of Object.entries(ENV)) {
    savedEnv[key] = process.env[key]
    process.env[key] = value
  }
  clearDeltaSessions()
  const registry = makeTestRegistry()
  bootstrapGenericEndpoint({
    models: registry.models,
    providers: registry.providers,
    surfaceCodecs: {
      register() {},
      find: () => openAIChatDeltaCodec,
      list: () => [openAIChatDeltaCodec],
    },
  })
})

afterEach(() => {
  for (const key of Object.keys(ENV)) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

describe("delta SSE error frames", () => {
  const RETRYABLE = ["upstream_timeout", "upstream_error", "upstream_too_large"]

  for (const code of RETRYABLE) {
    it(`${code} fails the turn, stays recoverable, and waits before a repeat`, async () => {
      const { error, response } = await runTurn(reply(`${sse(TEXT)}${sse(errorBody(code))}`))
      expect(response).toBeUndefined()
      expect(error?.code).toBe(code)
      expect(error?.message).toContain(code)
      expect(error?.message).toContain("proxy detail")
      expect(loopDecision(error).kind).toBe("retry")
      // Jitter 0 gives the shortest wait. The provider was billed: no instant repeat.
      expect(
        retryDelayMs(classified(error), 1, { random: () => 0 }).delayMs,
      ).toBeGreaterThanOrEqual(1000)
      expect(getDeltaSession(SID)?.dirty).toBe(true)
      expect(getDeltaSession(SID)?.inFlight).toBe(false)
    })
  }

  it("reads an error frame with no final newline", async () => {
    const { error } = await runTurn(reply(`data: ${errorBody("upstream_error")}`))
    expect(error?.code).toBe("upstream_error")
  })

  it("uses the core class of a known provider error that the proxy relays", async () => {
    const quota = await runTurn(reply(sse(errorBody("insufficient_quota"))))
    expect(classified(quota.error).errorClass).toBe("permanent")
    const limited = await runTurn(reply(sse(errorBody(429))))
    expect(classified(limited.error)).toMatchObject({
      errorClass: "transient",
      cause: "rate_limit_error",
    })
  })

  it("waits before it repeats a relayed 5xx frame", async () => {
    const { error } = await runTurn(reply(sse(TEXT, errorBody(502))))
    const c = classified(error)
    expect(c.errorClass).toBe("transient")
    expect(retryDelayMs(c, 1, { random: () => 0 }).delayMs).toBeGreaterThanOrEqual(1000)
  })

  it("ignores a null error field on a chat chunk", async () => {
    const body = sse({ ...(TEXT as object), error: null }, STOP, "[DONE]", deltaDone())
    const { response } = await runTurn(reply(body))
    expect(response?.text).toBe("hi")
    expect(response?.stopReason).toBe("end_turn")
  })

  it("an unknown provider code marks the error so core stops at the limit (todo 004)", async () => {
    // content_policy_violation in a 200 stream: the provider ran, the code is
    // not a known transient fault. The error keeps the transient class (one
    // effort is fine) but carries unknownProviderCode so the loop stops.
    const { error } = await runTurn(
      reply(`${sse(TEXT)}${sse(errorBody("content_policy_violation"))}`),
    )
    const c = classified(error)
    expect(c).toMatchObject({
      errorClass: "transient",
      cause: "stream_closed_without_terminal",
      unknownProviderCode: "content_policy_violation",
    })
    // The first failure retries (rows 8 and 9): only a run of them stops.
    expect(loopDecision(error).kind).toBe("retry")
    expect(error?.message).toContain("content_policy_violation")
  })

  it("a known transient code stays unlimited (todo 004)", async () => {
    // overloaded_error is a known transient fault. It keeps the midstream
    // curve and gets no limit: the loop retries it with no bound.
    const { error } = await runTurn(reply(`${sse(TEXT)}${sse(errorBody("overloaded_error"))}`))
    const c = classified(error)
    expect(c).toMatchObject({ errorClass: "transient", cause: "stream_closed_without_terminal" })
    expect(c.unknownProviderCode).toBeUndefined()
    const decision = decideNext(
      {
        aborted: false,
        streaks: { maxTokens: 0, interrupted: 0 },
        recoveriesTried: [],
        unknownCodeRetries: 99,
      },
      { kind: "error", error: c },
    )
    expect(decision.kind).toBe("retry")
    // A proxy code (a timeout in disguise) is a known transient too.
    const timeout = await runTurn(reply(sse(errorBody("upstream_timeout"))))
    expect(classified(timeout.error).unknownProviderCode).toBeUndefined()
  })
})

describe("P3: a fault after a finish_reason", () => {
  /** A body that sends `text`, then fails with `fault`. */
  function broken(text: string, fault: unknown): NetworkResponse {
    let sent = false
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return controller.error(fault)
        sent = true
        controller.enqueue(new TextEncoder().encode(text))
      },
    })
    return { ...reply(""), body }
  }
  const LATE_ERROR = errorBody("upstream_error")
  const CUT = () => new Error("socket closed")

  function expectNoPrefix(): void {
    expect(getDeltaSession(SID)).toMatchObject({
      dirty: true,
      inFlight: false,
      serverPrefixLen: 0,
    })
  }

  const FAULTS: Array<[string, (...payloads: unknown[]) => NetworkResponse]> = [
    ["an SSE error frame", (...p) => reply(sse(...p, LATE_ERROR))],
    ["a transport error", (...p) => broken(sse(...p), CUT())],
  ]
  for (const [name, faulty] of FAULTS) {
    it(`${name} keeps a complete text reply and commits nothing`, async () => {
      for (const end of [[STOP], [STOP, "[DONE]"]]) {
        const { response, error, calls } = await runTurn(faulty(TEXT, ...end))
        expect(error).toBeUndefined()
        expect(calls).toBe(1)
        expect(response).toMatchObject({ text: "hi", stopReason: "end_turn", stopDetails: null })
        expectNoPrefix()
      }
    })

    it(`${name} keeps a complete tool call`, async () => {
      const { response, error } = await runTurn(faulty(TOOL, TOOL_STOP))
      expect(error).toBeUndefined()
      expect(response?.stopReason).toBe("tool_use")
      expect(response?.blocks).toMatchObject([{ type: "tool_use", id: "call_a", name: "Read" }])
      expectNoPrefix()
    })

    it(`${name} before the finish_reason still fails the turn`, async () => {
      const { response, error } = await runTurn(faulty(TEXT))
      expect(response).toBeUndefined()
      expect(error).toBeDefined()
      expectNoPrefix()
    })

    it(`${name} after delta.done keeps the reply and the commit (todo 005)`, async () => {
      // The proxy commits the turn, then sends `delta.done`. The client stops
      // at `delta.done` and never reads past it, so the fault after it is not
      // seen: the reply is kept and the committed prefix is kept.
      const { response, error } = await runTurn(faulty(TEXT, STOP, "[DONE]", deltaDone()))
      expect(error).toBeUndefined()
      expect(response?.text).toBe("hi")
      expect(getDeltaSession(SID)).toMatchObject({ dirty: false, serverPrefixHash: "h1" })
    })
  }

  it("a user abort stays an abort", async () => {
    const abort = new AbortController()
    const reason = new DOMException("Aborted", "AbortError")
    abort.abort(reason)
    const events = openAIChatDeltaCodec.translateStream({
      body: broken(sse(TEXT, STOP), reason).body as ReadableStream<Uint8Array>,
      response: reply(""),
      req: { modelId: "delta-model", messages: [], signal: abort.signal },
      model: MODEL,
      ctx: { auth: { kind: "custom", headers: {} }, sessionId: SID },
    })
    const read = async () => {
      for await (const _ of events) void _
    }
    await expect(read()).rejects.toBe(reason)
  })
})

describe("delta stream end", () => {
  it("does not report a cut answer as complete", async () => {
    for (const body of [sse(TEXT), sse(TEXT, "[DONE]")]) {
      const { response } = await runTurn(reply(body))
      // Core keeps the text and marks the response, so the loop continues the turn.
      expect(response?.stopDetails?.type).toBe("stream_closed_without_terminal")
      expect(getDeltaSession(SID)?.dirty).toBe(true)
    }
  })

  it("retries an empty stream", async () => {
    const { error, response } = await runTurn(reply(""))
    expect(response).toBeUndefined()
    expect(loopDecision(error)).toMatchObject({ row: 8, kind: "retry" })
  })

  it("accepts finish_reason with no delta.done (plain passthrough)", async () => {
    const { response } = await runTurn(reply(sse(TEXT, STOP, "[DONE]")))
    expect(response).toMatchObject({ text: "hi", stopReason: "end_turn", stopDetails: null })
    expect(getDeltaSession(SID)?.dirty).toBe(true)
  })

  it("accepts delta.done with no finish_reason (the proxy committed the turn)", async () => {
    const { response } = await runTurn(reply(sse(TEXT, "[DONE]", deltaDone())))
    expect(response).toMatchObject({ text: "hi", stopDetails: null })
    expect(getDeltaSession(SID)?.serverPrefixHash).toBe("h1")
    expect(getDeltaSession(SID)?.dirty).toBe(false)
  })
})

describe("delta tool calls with no finish_reason", () => {
  const tool = (index: number, args: string) =>
    chunk({
      tool_calls: [{ index, id: `call_${index}`, function: { name: "Read", arguments: args } }],
    })
  const GOOD = tool(0, '{"n":0}')
  const CALL = { type: "tool_use" as const, id: "call_0", name: "Read", input: { n: 0 } }

  it("delta.done: complete calls run", async () => {
    const one = await runTurn(reply(sse(GOOD, "[DONE]", deltaDone())))
    expect(one.response).toMatchObject({ stopReason: "tool_use", stopDetails: null })
    expect(one.response?.blocks).toEqual([CALL])

    const two = await runTurn(reply(sse(GOOD, tool(1, '{"n":1}'), "[DONE]", deltaDone())))
    expect(two.response?.blocks).toEqual([CALL, { ...CALL, id: "call_1", input: { n: 1 } }])
  })

  // The last two have a call that arrives after [DONE].
  const rejected: Array<[string, unknown[]]> = [
    ["an incomplete call", [GOOD, tool(1, '{"n":'), "[DONE]"]],
    ["no arguments", [GOOD, tool(1, ""), "[DONE]"]],
    ["a late call with no arguments", [GOOD, "[DONE]", tool(1, "")]],
    ["an incomplete call, then a late call", [tool(0, '{"n":'), "[DONE]", tool(1, "{}")]],
    ["a malformed frame before the call", ["{bad", GOOD, "[DONE]"]],
    ["a malformed frame between two calls", [GOOD, "{bad", tool(1, '{"n":1}'), "[DONE]"]],
    ["a malformed frame after the call", [GOOD, "{bad", "[DONE]"]],
    ["a malformed frame after [DONE]", [GOOD, "[DONE]", "{bad"]],
    ["a malformed frame before the finish_reason", [GOOD, "{bad", TOOL_STOP, "[DONE]"]],
    ["a malformed frame after the finish_reason", [GOOD, TOOL_STOP, "[DONE]", "{bad"]],
  ]
  for (const [name, frames] of rejected) {
    it(`delta.done, ${name}: no call runs, and the retries have a limit`, async () => {
      const { error, response } = await runTurn(reply(sse(...frames, deltaDone())))
      expect(response).toBeUndefined()
      expect(classified(error)).toMatchObject({
        errorClass: "transient",
        unknownProviderCode: "unfinished_tool_call",
      })
      // The proxy stored a reply that is not in the history: the retry is good.
      const next = await runTurn(reply(sse(TEXT, STOP, "[DONE]", deltaDone())))
      expect(next).toMatchObject({ calls: 1, response: { text: "hi" } })
    })
  }

  it("a malformed frame does not change a reply with no tool call", async () => {
    const { response } = await runTurn(reply(sse(TEXT, "{bad", STOP, "[DONE]", deltaDone())))
    expect(response).toMatchObject({ stopReason: "end_turn", text: "hi" })
  })

  it("data: with no space gives the same reply", async () => {
    for (const frames of [
      [GOOD, "[DONE]", deltaDone()],
      [TEXT, STOP, "[DONE]", deltaDone()],
    ]) {
      const spaced = await runTurn(reply(sse(...frames)))
      const tight = await runTurn(reply(sse(...frames).replaceAll("data: ", "data:")))
      expect(tight.response).toEqual(spaced.response as NonNullable<typeof spaced.response>)
    }
  })

  for (const [name, body] of [
    ["EOF", sse(GOOD)],
    ["[DONE], then EOF", sse(GOOD, "[DONE]")],
  ] as const) {
    it(`no delta.done, ${name}: four sends on the two paths, and no call runs`, async () => {
      const clock = () => {
        let now = 1_000_000
        return { now: () => now, sleep: async (ms: number) => void (now += ms) }
      }
      const retry = { clock: clock(), random: () => 0 }
      let sends = 0
      let runs = 0
      const stopper = new AbortController()
      const send = () => {
        if (++sends >= 20) stopper.abort()
        return assembleStreamedResponse(deltaEvents([reply(body)]))
      }
      const core = new AgentCore({
        auth: { type: "api-key", token: "test-token" },
        model: "delta-model",
        systemPrompt: "",
        maxTokens: 4096,
        toolRegistry: { list: () => [] },
        toolExecutor: {
          execute: async () => {
            runs++
            return { content: "ok", isError: false }
          },
        },
        eventSink: { emit: () => {} },
        sendFn: send,
        retry,
      })
      const turn = core.run("go", { signal: stopper.signal })
      let step = await turn.next()
      while (!step.done) step = await turn.next()
      expect(step.value.outcome).toBe("waiting")
      expect([sends, runs]).toEqual([4, 0])
      expect(JSON.stringify(core.history())).not.toContain("tool_use")
      expect(getDeltaSession(SID)?.dirty).toBe(true)

      sends = 0
      const side = withRetry(
        async function* () {
          if (sends >= 20) throw new Error("no limit")
          return yield* send()
        },
        { clock: clock(), random: () => 0 },
      )
      const err = await side.next().then(
        () => undefined,
        (e: unknown) => e as Error & { code?: string },
      )
      expect(sends).toBe(4)
      expect(err?.code).toBe("unfinished_tool_call")
    })
  }

  it("no delta.done, text and a call: keeps only the text, as before", async () => {
    const { response } = await runTurn(reply(sse(TEXT, GOOD, "[DONE]")))
    expect(response).toMatchObject({
      stopReason: "end_turn",
      stopDetails: { type: "stream_closed_without_terminal" },
      blocks: [{ type: "text", text: "hi" }],
    })
  })
})

describe("delta cache_durable", () => {
  for (const value of [true, false, undefined]) {
    it(`records ${value} from delta.done`, async () => {
      const done = deltaDone(value === undefined ? {} : { cache_durable: value })
      await runTurn(reply(sse(TEXT, STOP, "[DONE]", done)))
      expect(getDeltaSession(SID)?.dirty).toBe(false)
      expect(getDeltaSession(SID)?.cacheDurable).toBe(value)
    })
  }
})

describe("delta conflict recovery (regression)", () => {
  const CONFLICTS: Array<[number, string]> = [
    [409, "session_unknown"],
    [409, "prefix_mismatch"],
    [422, "media_missing"],
  ]
  for (const [status, code] of CONFLICTS) {
    it(`${status} ${code} recovers inline, and stops after 2 retries`, async () => {
      const ok = await runTurn(
        reply(errorBody(code), status),
        reply(sse(TEXT, STOP, "[DONE]", deltaDone())),
      )
      expect(ok.calls).toBe(2)
      expect(ok.response?.text).toBe("hi")

      const conflict = () => reply(errorBody(code), status)
      const failed = await runTurn(conflict(), conflict(), conflict())
      expect(failed.calls).toBe(3)
      expect(classified(failed.error).errorClass).toBe("permanent")
    })
  }
})
