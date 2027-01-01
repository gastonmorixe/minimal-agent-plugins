/**
 * A user abort, and a consumer that stops, while the server sends one JSON body in
 * place of a stream: plain Chat, the delta proxy and Ollama. The abort wins: no
 * retry, and no error of the server. The only fake is the network.
 *
 * @module tests/json-body-abort.test
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test"

import { AgentCore } from "@minimal-agent/core/sdk/agent-core"

import {
  bootstrapGenericEndpoint,
  genericEndpointAdapter,
} from "../ma-llm-generic-endpoint-plugin/adapter.ts"
import {
  clearDeltaSessions,
  DELTA_SURFACE_ID,
  openAIChatDeltaCodec,
} from "../ma-llm-generic-endpoint-plugin/delta-codec.ts"
import { ollamaAdapter } from "../ma-llm-ollama-plugin/adapter.ts"
import { ollamaCaps } from "../ma-llm-ollama-plugin/capabilities.ts"
import { makeTestRegistry } from "../ma-llm-openai-plugin/lib/test-registry.ts"
import { openAIChatCompletionsCodec } from "../ma-llm-openai-plugin/surface-codecs.ts"
import {
  registerModel,
  registerProvider,
} from "../node_modules/@minimal-agent/core/src/llm/model-registry.ts"
import { canonicalAttemptFn } from "../node_modules/@minimal-agent/core/src/llm/transport/canonical-send.ts"
import { resetStreamDeltaAccumulator } from "../node_modules/@minimal-agent/core/src/llm/transport/stream-delta.ts"
import { NetworkClient } from "../node_modules/@minimal-agent/core/src/network/client.ts"
import { NetworkResponse } from "../node_modules/@minimal-agent/core/src/network/index.ts"

type SendFn = NonNullable<ConstructorParameters<typeof AgentCore>[0]["sendFn"]>
type Events = AsyncGenerator<{ type: string }, unknown>

const CHAT = "openai-chat-completions"
const SERVER_TEXT = "text-of-the-server"
const GENERIC_MODEL = {
  id: "json-abort-generic",
  surfaceId: CHAT,
  displayName: "generic",
  capabilities: openAIChatCompletionsCodec.defaultCapabilities,
  pricing: openAIChatCompletionsCodec.defaultPricing,
}
const OLLAMA_MODEL = {
  id: "json-abort-ollama",
  surfaceId: "custom",
  displayName: "ollama",
  capabilities: ollamaCaps({ contextWindow: 128_000 }),
}
const ROUTES = [
  ["plain Chat", genericEndpointAdapter, GENERIC_MODEL, CHAT],
  ["delta proxy", genericEndpointAdapter, GENERIC_MODEL, DELTA_SURFACE_ID],
  ["Ollama", ollamaAdapter, OLLAMA_MODEL, CHAT],
] as const

// The two generic routes have the same adapter.
for (const [, adapter, model] of ROUTES.filter((route) => route[3] === CHAT)) {
  registerProvider({ ...adapter, id: model.id } as never)
  registerModel({ ...model, providerId: model.id } as never)
}

const ENV = ["MINIMAL_AGENT_ENDPOINT", "MINIMAL_AGENT_FORMAT"] as const
const saved = ENV.map((key) => process.env[key])

beforeAll(() => {
  process.env.MINIMAL_AGENT_ENDPOINT = "http://generic.invalid/v1/chat/completions"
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
  for (const [i, key] of ENV.entries()) {
    if (saved[i] === undefined) delete process.env[key]
    else process.env[key] = saved[i]
  }
})

afterEach(() => {
  resetStreamDeltaAccumulator()
  clearDeltaSessions()
})

const message = { role: "assistant", content: SERVER_TEXT }
const BODIES: Record<string, unknown> = {
  "an answer": { choices: [{ index: 0, message, finish_reason: "stop" }], message, done: true },
  "a permanent error": { error: { code: "invalid_request_error", message: SERVER_TEXT } },
}

/** What the body does at the abort. A transport can show it as an error, an end or nothing. */
type AtAbort = "error" | "silence" | "cut" | "complete"

/** The first half of `text`. The rest depends on `atAbort`. */
function half(text: string, signal: AbortSignal, atAbort: AtAbort) {
  const bytes = new TextEncoder().encode(text)
  const state = { cancelled: false }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, bytes.length / 2))
      signal.addEventListener("abort", () => {
        if (state.cancelled || atAbort === "silence") return
        if (atAbort === "error") return controller.error(signal.reason)
        if (atAbort === "complete") controller.enqueue(bytes.slice(bytes.length / 2))
        controller.close()
      })
    },
    cancel() {
      state.cancelled = true
    },
  })
  return { body, state }
}

function clientOf(next: () => ReadableStream<Uint8Array>) {
  const request = async (input: { method?: string }) => {
    if (input.method !== "POST") throw new Error("unexpected side request")
    return new NetworkResponse({
      status: 200,
      headers: { "content-type": "application/json" },
      transport: { id: "fake" },
      body: next(),
    })
  }
  return new NetworkClient({ primary: { id: "fake", request } as never })
}

/** One turn. The user aborts while the first body is open. A second request would hang. */
async function abortTurn(modelId: string, text: string, atAbort: AtAbort) {
  const stopper = new AbortController()
  const events: unknown[] = []
  let requests = 0
  let abortedAt = 0
  const networkClient = clientOf(() => {
    requests++
    AbortSignal.timeout(20).addEventListener("abort", () => {
      abortedAt = performance.now()
      stopper.abort()
    })
    return half(text, stopper.signal, atAbort).body
  })
  const core = new AgentCore({
    auth: { type: "provider", auth: { kind: "api-key", key: "test" } },
    model: modelId,
    providerId: modelId,
    systemPrompt: "",
    maxTokens: 4096,
    networkClient: networkClient as never,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
    eventSink: { emit: (event) => void events.push(event) },
    sendFn: canonicalAttemptFn as SendFn,
  })
  let end: string
  try {
    const gen = core.run("go", { signal: stopper.signal })
    let step = await gen.next()
    while (!step.done) step = await gen.next()
    end = `returns ${step.value.outcome}`
  } catch (err) {
    end = `throws ${(err as Error).name}`
  }
  const ms = performance.now() - abortedAt
  const retries = events.filter((e) => (e as { phase?: string }).phase === "retrying").length
  return { end, requests, retries, ms, shown: JSON.stringify(events) }
}

describe("a user abort while a JSON body arrives", () => {
  for (const [route, , model, format] of ROUTES) {
    for (const [name, value] of Object.entries(BODIES)) {
      for (const atAbort of ["error", "silence", "cut", "complete"] as const) {
        // Only the delta reader stops when the transport does not react to the abort.
        if (atAbort === "silence" && format !== DELTA_SURFACE_ID) continue
        it(`${route}, ${name}, then ${atAbort}`, async () => {
          process.env.MINIMAL_AGENT_FORMAT = format
          for (const space of [undefined, 2]) {
            const r = await abortTurn(model.id, JSON.stringify(value, null, space), atAbort)
            expect([r.end, r.requests, r.retries]).toEqual(["throws AbortError", 1, 0])
            expect(r.ms).toBeLessThan(1000)
            expect(r.shown).not.toContain(SERVER_TEXT)
            expect(r.shown).not.toContain("invalid_request_error")
          }
        }, 10_000)
      }
    }
  }
})

describe("a consumer that stops while a JSON body arrives", () => {
  for (const [route, adapter, model, format] of ROUTES) {
    for (const [name, value] of Object.entries(BODIES)) {
      it(`${route}, ${name}`, async () => {
        process.env.MINIMAL_AGENT_FORMAT = format
        for (const space of [undefined, 2]) {
          const end = new AbortController()
          const text = JSON.stringify(value, null, space)
          let requests = 0
          const source = half(text, end.signal, "complete")
          const networkClient = clientOf(() => {
            requests++
            return source.body
          })
          const req = {
            modelId: model.id,
            messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
            stream: true,
          }
          const ctx = { auth: { kind: "api-key", key: "test" }, sessionId: "stop", networkClient }
          const run = (adapter.run as (...args: unknown[]) => Events)(
            req,
            { ...model, providerId: model.id },
            ctx,
          )
          // The stop waits for the open read, which can end with an event or an error.
          const first = run.next().catch(() => undefined)
          const stopped = run.return(undefined)
          AbortSignal.timeout(20).addEventListener("abort", () => end.abort())
          await first
          expect(await stopped).toMatchObject({ done: true })
          expect([requests, source.body.locked]).toEqual([1, false])
        }
      }, 10_000)
    }
  }
})
