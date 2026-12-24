/**
 * The delta codec with the real stream watchdog of core. A turn that the
 * watchdog stops is a failed turn: two of them for full resends bring the
 * stored prefix back. A user stop is not a failed turn.
 *
 * The watchdog checks its limits each second, so each stop takes one second.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import type { NetworkRequestInput, NetworkResponse } from "@minimal-agent/core/plugin-api/net/types"

import {
  type WatchdogOptions,
  withStreamWatchdog,
} from "../node_modules/@minimal-agent/core/src/llm/transport/watchdog.ts"

import { bootstrapGenericEndpoint, genericEndpointAdapter } from "./adapter.ts"
import {
  clearDeltaSessions,
  DELTA_SURFACE_ID,
  type DeltaEnvelope,
  openAIChatDeltaCodec,
} from "./delta-codec.ts"
import type { ModelEntry } from "./lib/host-types.ts"
import { makeTestRegistry } from "./lib/test-registry.ts"

type Message = CanonicalRequest["messages"][number]
type Reply = (signal: AbortSignal | undefined) => NetworkResponse | Promise<NetworkResponse>

const MODEL: ModelEntry = {
  id: "delta-model",
  providerId: "generic-endpoint",
  surfaceId: DELTA_SURFACE_ID,
  displayName: "delta-model",
  capabilities: openAIChatDeltaCodec.defaultCapabilities,
  pricing: openAIChatDeltaCodec.defaultPricing,
  vendorIds: { firstParty: "delta-model" },
}
const message = (role: "user" | "assistant", text: string): Message => ({
  role,
  content: [{ type: "text", text }],
})
const HISTORY = [message("user", "a"), message("assistant", "r"), message("user", "b")]

const line = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`
const text = (content: string, finish: string | null = null) =>
  line({ id: "c", model: "m", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })
const COMPLETE = `${text("r", "stop")}data: [DONE]\n\n${line({ type: "delta.done", turn_id: "t", prefix_hash: "h", prefix_len: 2 })}`

function respond(status: number, body: string | ReadableStream<Uint8Array>): NetworkResponse {
  const res = new Response(body, { status, headers: { "x-delta-proxy": "1" } })
  return Object.assign(res, { transport: { id: "test" } }) as unknown as NetworkResponse
}
const ok: Reply = () => respond(200, COMPLETE)
const rejected: Reply = () =>
  respond(400, JSON.stringify({ error: { type: "upstream_error", upstream_status: 400 } }))
/** No headers until the abort, as in the HTTP/2 transport. */
const noHeaders: Reply = (signal) =>
  new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
  })
/** A body that stays open until the abort. Then it fails, or it gives one more chunk. */
const openBody =
  (late?: string): Reply =>
  (signal) =>
    respond(
      200,
      new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (s: string) => controller.enqueue(new TextEncoder().encode(s))
          send(text("par"))
          const onAbort = () => (late ? send(late) : controller.error(signal?.reason))
          signal?.addEventListener("abort", onAbort, { once: true })
        },
        cancel() {
          closed++
        },
      }),
    )

let closed = 0
let sent: number[] = []

/** One turn under the watchdog. Gives the prefix and the error. */
async function turn(reply: Reply, limits: WatchdogOptions = {}, messages = HISTORY) {
  const attempt = (signal: AbortSignal) =>
    genericEndpointAdapter.run({ modelId: "delta-model", messages, signal }, MODEL, {
      auth: { kind: "custom", headers: {} },
      sessionId: "s",
      networkClient: {
        request: async (input: NetworkRequestInput) => {
          sent.push((JSON.parse(String(input.body)) as DeltaEnvelope).prefix_len)
          return reply(input.signal)
        },
      },
    })
  let error: { name?: string; streamErrorType?: string } | undefined
  try {
    for await (const _ of withStreamWatchdog(attempt, limits));
  } catch (err) {
    error = err as typeof error
  }
  return { prefix: sent.at(-1), error }
}

const ENV: Record<string, string> = {
  MINIMAL_AGENT_ENDPOINT: "http://localhost:1",
  MINIMAL_AGENT_FORMAT: DELTA_SURFACE_ID,
}
const savedEnv: Record<string, string | undefined> = {}

beforeEach(async () => {
  for (const [key, value] of Object.entries(ENV)) {
    savedEnv[key] = process.env[key]
    process.env[key] = value
  }
  clearDeltaSessions()
  sent = []
  closed = 0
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
  await turn(ok, {}, HISTORY.slice(0, 1))
  // The full resends start here.
  expect((await turn(rejected)).prefix).toBe(2)
})

afterEach(() => {
  for (const key of Object.keys(ENV)) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  clearDeltaSessions()
})

describe("delta codec under the stream watchdog", () => {
  const IDLE = { responseHeadersTimeoutMs: 20, streamIdleTimeoutMs: 20 }
  const HARD = { attemptHardTimeoutMs: 20 }
  for (const [name, limits, streamErrorType] of [
    ["stream_idle", IDLE, "stream_idle"],
    ["attempt_too_long", HARD, "attempt_too_long"],
  ] as const) {
    it(`${name} before the headers and in the reply: the prefix comes back`, async () => {
      expect(await turn(noHeaders, limits)).toMatchObject({ prefix: 0, error: { streamErrorType } })
      const inReply = await turn(openBody(), limits)
      expect(inReply).toMatchObject({ prefix: 0, error: { streamErrorType } })
      expect(await turn(ok)).toEqual({ prefix: 2, error: undefined })
    })
  }

  it("a late chunk after the stop closes the codec with no error: it still counts", async () => {
    const late = openBody(text("late"))
    for (let i = 0; i < 2; i++) {
      expect(await turn(late, IDLE)).toMatchObject({
        prefix: 0,
        error: { streamErrorType: "stream_idle" },
      })
    }
    expect(closed).toBe(2)
    expect((await turn(ok)).prefix).toBe(2)
  })

  it("a user stop is not counted", async () => {
    for (const reply of [noHeaders, openBody(), noHeaders, openBody()]) {
      const { prefix, error } = await turn(reply, { signal: AbortSignal.timeout(5) })
      expect([prefix, error?.name]).toEqual([0, "AbortError"])
    }
    expect((await turn(ok)).prefix).toBe(0)
  })
})
