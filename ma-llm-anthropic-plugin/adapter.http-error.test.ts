/**
 * Non-2xx classification: the adapter's pre-stream `!response.ok` throw MUST
 * carry the retry tag the provider-neutral retry coordinator keys on.
 *
 * Regression: a 429 `rate_limit_error` threw a raw `Anthropic API 429: ...`
 * Error with no `streamErrorType`, so it surfaced to the user instead of
 * entering the SLOW retry curve. Billing codes stay terminal
 * (`retryable: false`).
 *
 * @module llm/providers/anthropic/adapter.http-error.test
 */

import { beforeEach, describe, expect, it } from "bun:test"

import type {
  CanonicalEvent,
  MessageStartEvent,
} from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import type { ProviderAuth, RunContext } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type {
  NetworkClient,
  NetworkRequest,
  NetworkResponse,
} from "@minimal-agent/core/plugin-api/net/types"

import {
  _isDropBlockLatchedForTest,
  _resetCacheDiagnosisForTest,
  _resetGzipRejectedForTest,
  anthropicAdapter,
  bootstrapAnthropic,
} from "./adapter.ts"
import type { ModelEntry } from "./lib/host-types.ts"
import { makeTestRegistry } from "./lib/test-registry.ts"
import {
  DOC_400_BOUND_TO_DIFFERENT_CONVERSATION,
  REAL_400_BAD_SIGNATURE,
  REAL_400_CORRUPT_REDACTED_THINKING,
  REAL_400_MISSING_SIGNATURE_FIELD,
  REAL_400_THINKING_DISABLED_UNSUPPORTED,
  REAL_THINKING_400_PROBE_META,
} from "./real-thinking-400-fixtures.ts"
import { useTempAgentHome } from "./test-home.ts"

useTempAgentHome()

let resolveModel: (id: string) => ModelEntry
function setup() {
  const reg = makeTestRegistry()
  bootstrapAnthropic(reg.ctx)
  resolveModel = reg.resolveModel
}

const req: CanonicalRequest = {
  modelId: "claude-opus-4-8",
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
}

const auth: ProviderAuth = { kind: "api-key", key: "sk-test" }

function failingClient(
  status: number,
  body: string,
  headers: Record<string, string> = {},
): NetworkClient {
  return {
    request: async (_req: NetworkRequest): Promise<NetworkResponse> =>
      ({
        ok: false,
        status,
        headers: new Headers(headers),
        body: null,
        text: async () => body,
        json: async <T>() => JSON.parse(body) as T,
      }) as unknown as NetworkResponse,
  } as NetworkClient
}

async function drain(events: AsyncIterable<CanonicalEvent>): Promise<CanonicalEvent[]> {
  const out: CanonicalEvent[] = []
  for await (const ev of events) out.push(ev)
  return out
}

function run(
  status: number,
  body: string,
  headers: Record<string, string> = {},
): Promise<CanonicalEvent[]> {
  const ctx: RunContext = {
    auth,
    sessionId: "s1",
    networkClient: failingClient(status, body, headers),
  }
  return drain(anthropicAdapter.run!(req, resolveModel("claude-opus-4-8"), ctx))
}

type Tagged = Error & {
  streamErrorType?: string
  retryable?: boolean
  errorClass?: string
  recovery?: string
  retryAfterMs?: number
  resetAt?: number
}

/** Run one failing request and return the thrown error. */
async function thrown(
  status: number,
  body: string,
  headers: Record<string, string> = {},
): Promise<Tagged> {
  setup()
  const err = await run(status, body, headers).then(
    () => null,
    (e: unknown) => e as Tagged,
  )
  if (!err) throw new Error("expected the run to throw")
  return err
}

const wire = (type: string, message = "m"): string =>
  JSON.stringify({ type: "error", error: { type, message } })

describe("anthropicAdapter.run non-2xx classification", () => {
  it("tags 429 rate_limit_error for the SLOW retry curve", async () => {
    setup()
    const body = JSON.stringify({
      type: "error",
      error: { type: "rate_limit_error", message: "Rate limit reached" },
    })
    const err = (await run(429, body).then(
      () => null,
      (e: unknown) => e,
    )) as Tagged | null
    expect(err).not.toBeNull()
    expect(err?.message).toContain("Anthropic API 429")
    expect(err?.streamErrorType).toBe("rate_limit_error")
    expect(err?.retryable).toBeUndefined()
  })

  it("tags 529 overload_error for the FAST retry curve", async () => {
    setup()
    const body = JSON.stringify({
      type: "error",
      error: { type: "overloaded_error", message: "Overloaded" },
    })
    const err = (await run(529, body).then(
      () => null,
      (e: unknown) => e,
    )) as Tagged | null
    expect(err).not.toBeNull()
    expect(err?.streamErrorType).toBe("overloaded_error")
  })

  it("leaves billing exhaustion terminal (retryable false, untagged)", async () => {
    setup()
    const body = JSON.stringify({
      type: "error",
      error: { type: "insufficient_quota", message: "Out of quota" },
    })
    const err = (await run(400, body).then(
      () => null,
      (e: unknown) => e,
    )) as Tagged | null
    expect(err).not.toBeNull()
    expect(err?.streamErrorType).toBeUndefined()
    expect(err?.retryable).toBe(false)
  })

  it("classifies bare 429 by status when the body is not JSON", async () => {
    setup()
    const err = (await run(429, "too many requests").then(
      () => null,
      (e: unknown) => e,
    )) as Tagged | null
    expect(err).not.toBeNull()
    expect(err?.streamErrorType).toBe("rate_limit_error")
  })

  // Spec S49: each known wire error maps to an error class.
  it("maps known wire errors to error classes", async () => {
    expect(await thrown(429, wire("rate_limit_error"), { "retry-after": "9" })).toMatchObject({
      errorClass: "transient",
      retryAfterMs: 9_000,
    })
    expect((await thrown(529, wire("overloaded_error"))).errorClass).toBe("transient")
    expect((await thrown(500, wire("api_error"))).errorClass).toBe("transient")
    expect(await thrown(401, wire("authentication_error"))).toMatchObject({
      errorClass: "recoverable",
      recovery: "refresh_credential",
    })
    expect(
      await thrown(400, wire("invalid_request_error", "prompt is too long: 210000 tokens")),
    ).toMatchObject({ errorClass: "recoverable", recovery: "compact" })
    expect(await thrown(413, wire("request_too_large"))).toMatchObject({ recovery: "compact" })
    expect((await thrown(400, wire("invalid_request_error"))).errorClass).toBe("permanent")
    expect((await thrown(404, wire("not_found_error"))).errorClass).toBe("permanent")
    expect((await thrown(403, wire("permission_error"))).errorClass).toBe("permanent")
    expect((await thrown(400, wire("insufficient_quota"))).errorClass).toBe("permanent")
  })

  it("maps a rejected plan quota with a reset time to a quota wait", async () => {
    const resetSec = Math.floor(Date.now() / 1000) + 3600
    const err = await thrown(429, wire("rate_limit_error"), {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-reset": String(resetSec),
    })
    expect(err).toMatchObject({
      errorClass: "recoverable",
      recovery: "wait_for_quota",
      resetAt: resetSec * 1000,
    })
  })
})

function okSse(modelId: string, messageId: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  const ev = (name: string, data: unknown) =>
    enc.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
  return new ReadableStream({
    start(c) {
      c.enqueue(
        ev("message_start", {
          type: "message_start",
          message: {
            id: messageId,
            type: "message",
            role: "assistant",
            model: modelId,
            content: [],
            usage: { input_tokens: 1, output_tokens: 0 },
          },
        }),
      )
      c.enqueue(
        ev("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        }),
      )
      c.enqueue(
        ev("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "ok" },
        }),
      )
      c.enqueue(ev("content_block_stop", { type: "content_block_stop", index: 0 }))
      c.enqueue(
        ev("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 1 },
        }),
      )
      c.enqueue(ev("message_stop", { type: "message_stop" }))
      c.close()
    },
  })
}

function scriptedClient(
  modelId: string,
  replies: Array<{ status: number; body: string } | undefined>,
): { client: NetworkClient; seen: NetworkRequest[] } {
  const seen: NetworkRequest[] = []
  const client = {
    request: async (r: NetworkRequest): Promise<NetworkResponse> => {
      seen.push(r)
      const step = replies[seen.length - 1]
      if (step) {
        return {
          ok: false,
          status: step.status,
          headers: new Headers(),
          body: null,
          text: async () => step.body,
          json: async <T>() => JSON.parse(step.body) as T,
        } as unknown as NetworkResponse
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        body: okSse(modelId, `msg_${seen.length}`),
        text: async () => "",
      } as unknown as NetworkResponse
    },
  } as NetworkClient
  return { client, seen }
}

function reqWithThinking(modelId: string): CanonicalRequest {
  return {
    modelId,
    messages: [
      { role: "user", content: [{ type: "text", text: "first" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "prior thought", signature: "sig-prior" },
          { type: "text", text: "prior answer" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ],
  }
}

describe("thinking 400 recovery signal and real opus-5-6 fixtures", () => {
  beforeEach(() => {
    process.env.MINIMAL_AGENT_NO_REQUEST_GZIP = "1"
    _resetGzipRejectedForTest()
    _resetCacheDiagnosisForTest()
    setup()
  })

  it("Branch 2 (withoutThinkingBlocks) signals thinkingStripped on message_start with no plugin strip latch", async () => {
    const modelId = "claude-opus-5"
    const sessionId = "strip-signal-session"
    const { client, seen } = scriptedClient(modelId, [
      { status: 400, body: DOC_400_BOUND_TO_DIFFERENT_CONVERSATION.body },
      undefined,
      undefined,
    ])
    const ctx: RunContext = { auth, sessionId, networkClient: client }

    const firstEvents = await drain(
      anthropicAdapter.run!(reqWithThinking(modelId), resolveModel(modelId), ctx),
    )
    expect(seen).toHaveLength(2)
    expect(seen[0]!.body as string).toContain("sig-prior")
    expect(seen[1]!.body as string).not.toContain("sig-prior")
    const firstStart = firstEvents.find(
      (ev): ev is MessageStartEvent => ev.type === "message_start",
    )
    expect(firstStart?.thinkingStripped).toBe(true)
    expect(_isDropBlockLatchedForTest(sessionId)).toBe(false)

    // No plugin-local strip latch: a subsequent raw adapter call still sends thinking blocks.
    const secondEvents = await drain(
      anthropicAdapter.run!(reqWithThinking(modelId), resolveModel(modelId), ctx),
    )
    expect(seen).toHaveLength(3)
    expect(seen[2]!.body as string).toContain("sig-prior")
    const secondStart = secondEvents.find(
      (ev): ev is MessageStartEvent => ev.type === "message_start",
    )
    expect(secondStart?.thinkingStripped).toBeUndefined()
  })

  it("throws tagged HTTP 400 cleanly on real claude-opus-5-6 thinking errors for core recovery", async () => {
    expect(REAL_THINKING_400_PROBE_META).toEqual({
      utcDate: "2026-12-23T21:05:08Z",
      modelId: "claude-opus-5-6",
    })
    const realCases = [
      REAL_400_BAD_SIGNATURE,
      REAL_400_MISSING_SIGNATURE_FIELD,
      REAL_400_CORRUPT_REDACTED_THINKING,
      REAL_400_THINKING_DISABLED_UNSUPPORTED,
    ]
    for (const fixture of realCases) {
      const parsed = JSON.parse(fixture.body) as {
        type: string
        error: { type: string; message: string }
        request_id: string
      }
      expect(parsed.type).toBe("error")
      expect(parsed.error.type).toBe("invalid_request_error")
      expect(parsed.request_id).toBe(fixture.requestId!)

      const { client, seen } = scriptedClient(fixture.modelId, [
        { status: 400, body: fixture.body },
      ])
      const ctx: RunContext = {
        auth,
        sessionId: `real-400-${fixture.probe}`,
        networkClient: client,
      }
      const err = await drain(
        anthropicAdapter.run!(reqWithThinking(fixture.modelId), resolveModel(fixture.modelId), ctx),
      ).then(
        () => null,
        (e: unknown) => e as Tagged,
      )
      expect(seen).toHaveLength(1)
      expect(err).not.toBeNull()
      expect(err?.message).toContain("Anthropic API 400")
      expect(err?.message).toContain(fixture.requestId!)
      expect(err?.errorClass).toBe("permanent")
      expect(err?.retryable).toBe(false)
    }
  })

  it("Branch 1 (dropBlockSessions) on claude-opus-5-6 latches drop_block and omits thinkingStripped", async () => {
    const modelId = "claude-opus-5-6"
    const sessionId = "drop-block-5-6"
    const { client, seen } = scriptedClient(modelId, [
      { status: 400, body: DOC_400_BOUND_TO_DIFFERENT_CONVERSATION.body },
      undefined,
    ])
    const ctx: RunContext = { auth, sessionId, networkClient: client }

    const events = await drain(
      anthropicAdapter.run!(reqWithThinking(modelId), resolveModel(modelId), ctx),
    )
    expect(seen).toHaveLength(2)
    const retryBody = JSON.parse(seen[1]!.body as string) as {
      thinking?: { block_binding?: { prefix_mismatch_behavior?: string } }
    }
    expect(retryBody.thinking?.block_binding?.prefix_mismatch_behavior).toBe("drop_block")
    expect(_isDropBlockLatchedForTest(sessionId)).toBe(true)
    const start = events.find((ev): ev is MessageStartEvent => ev.type === "message_start")
    expect(start?.thinkingStripped).toBeUndefined()
  })
})
