/**
 * Todo 005: a reply that completed, on a connection the provider kept open.
 *
 * The reply is complete, so the client closes the connection from its side and
 * does not send the request again. A stream cut before its end event still
 * fails and is retried.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"

import { assembleStreamedResponse } from "../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"
import {
  type ClassifiedError,
  classifyError,
  TERMINAL_LESS_TAG,
} from "../node_modules/@minimal-agent/core/src/llm/transport/retry-policy.ts"
import { withStreamWatchdog } from "../node_modules/@minimal-agent/core/src/llm/transport/watchdog.ts"
import { NetworkClient } from "../node_modules/@minimal-agent/core/src/network/client.ts"
import { FetchTransport } from "../node_modules/@minimal-agent/core/src/network/fetch-transport.ts"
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

const SID = "sess-open-connection"

const MODEL: ModelEntry = {
  id: "delta-model",
  providerId: "generic-endpoint",
  surfaceId: DELTA_SURFACE_ID,
  displayName: "delta-model",
  capabilities: openAIChatDeltaCodec.defaultCapabilities,
  pricing: openAIChatDeltaCodec.defaultPricing,
  vendorIds: { firstParty: "delta-model" },
}

const ENV: Record<string, string> = {
  MINIMAL_AGENT_FORMAT: DELTA_SURFACE_ID,
  MINIMAL_AGENT_DELTA_REPLY_GRACE_MS: "150",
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
  clearDeltaSessions()
})

function chunk(delta: Record<string, unknown>, finishReason: string | null = null): string {
  return JSON.stringify({
    id: "c1",
    object: "chat.completion.chunk",
    created: 1,
    model: "delta-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })
}

const enc = new TextEncoder()

/** The end frames of a delta reply. `hold` leaves out `delta.done` (the proxy holds it). */
function replyFrames(opts: { hold: boolean }): string[] {
  const frames = [
    `data: ${chunk({ role: "assistant", content: "hi" })}\n\n`,
    `data: ${chunk({}, "stop")}\n\n`,
    "data: [DONE]\n\n",
  ]
  if (!opts.hold) {
    frames.push(
      `data: ${JSON.stringify({ type: "delta.done", turn_id: "t", prefix_hash: "h1", prefix_len: 2 })}\n\n`,
    )
  }
  return frames
}

/** A server that sends the frames and never closes the response. */
function openServer(
  frames: string[],
  cut = false,
): { url: string; count: () => number; stop: () => void } {
  let requests = 0
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch() {
      requests++
      let i = 0
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          if (i < frames.length) {
            c.enqueue(enc.encode(frames[i] ?? ""))
            i++
            return
          }
          if (cut) {
            c.error(new Error("socket closed"))
            return
          }
          // no close and no error: the socket stays open
          return new Promise<void>(() => {})
        },
      })
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}/v1/delta/chat/completions`,
    count: () => requests,
    stop: () => void server.stop(true),
  }
}

/** Run one turn with the core watchdog and assembler, against `url`. */
async function runTurn(url: string, idleMs = 1200) {
  process.env.MINIMAL_AGENT_ENDPOINT = url
  const client = new NetworkClient({ primary: new FetchTransport() })
  const req: CanonicalRequest = {
    modelId: "delta-model",
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
  }
  let phaseCtl: { markHeadersReceived: () => void; markBodyActivity: () => void } | undefined
  const makeStream = (signal: AbortSignal) =>
    genericEndpointAdapter.run({ ...req, signal }, MODEL, {
      auth: { kind: "custom", headers: {} },
      sessionId: SID,
      networkClient: {
        request: (input: Parameters<NetworkClient["request"]>[0]) =>
          client.request({
            ...input,
            lifecycle: {
              onResponse: () => phaseCtl?.markHeadersReceived(),
              onBodyChunk: () => phaseCtl?.markBodyActivity(),
            },
          }),
      } as unknown as NetworkClient,
    } as never)
  const events = withStreamWatchdog(makeStream, {
    streamIdleTimeoutMs: idleMs,
    headersWaitBodyTimeoutMs: 2000,
    postStopGraceMs: 100,
    attemptHardTimeoutMs: 20_000,
    onBindPhaseControl: (c) => {
      phaseCtl = c
    },
  })
  const stream = assembleStreamedResponse(events)
  try {
    let step = await stream.next()
    while (!step.done) step = await stream.next()
    return { response: step.value }
  } catch (err) {
    return { error: err as Error & { streamErrorType?: string } }
  }
}

function classified(err: unknown): ClassifiedError {
  const c = classifyError(err)
  if (!c) throw new Error(`no error class: ${String(err)}`)
  return c
}

describe("005: a complete reply on a connection that stays open", () => {
  it("closes after delta.done and sends one request", async () => {
    const srv = openServer(replyFrames({ hold: false }))
    try {
      const { response, error } = await runTurn(srv.url)
      expect(error).toBeUndefined()
      expect(response).toMatchObject({ text: "hi", stopReason: "end_turn" })
      expect(srv.count()).toBe(1)
      expect(getDeltaSession(SID)?.serverPrefixHash).toBe("h1")
    } finally {
      srv.stop()
    }
  }, 10_000)

  it("closes after finish_reason when the proxy holds delta.done and keeps the reply", async () => {
    const srv = openServer(replyFrames({ hold: true }))
    try {
      const { response, error } = await runTurn(srv.url)
      expect(error).toBeUndefined()
      expect(response).toMatchObject({ text: "hi", stopReason: "end_turn" })
      expect(srv.count()).toBe(1)
      // No delta.done: nothing is committed, the next turn is a full resend.
      expect(getDeltaSession(SID)?.dirty).toBe(true)
    } finally {
      srv.stop()
    }
  }, 10_000)

  it("still fails and retries a stream cut before its end event", async () => {
    const srv = openServer(replyFrames({ hold: true }).slice(0, 2), true)
    try {
      const { response, error } = await runTurn(srv.url, 5000)
      expect(response).toBeUndefined()
      expect(error).toBeDefined()
      const c = classified(error)
      expect(c.errorClass).toBe("transient")
      const decision = decideNext(
        { aborted: false, streaks: { maxTokens: 0, interrupted: 0 }, recoveriesTried: [] },
        { kind: "error", error: c },
      )
      expect(decision.kind).toBe("retry")
      expect(c.cause).not.toBe(TERMINAL_LESS_TAG)
    } finally {
      srv.stop()
    }
  }, 10_000)
})
