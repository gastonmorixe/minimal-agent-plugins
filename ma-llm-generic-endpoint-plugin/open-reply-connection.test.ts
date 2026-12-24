/**
 * Todo 005: a reply that completed, on a connection the provider kept open.
 *
 * The reply is complete, so the client closes the connection from its side and
 * does not send the request again. A stream cut before its end event still
 * fails and is retried. Each turn runs through the core watchdog and retry loop
 * against a raw TCP server.
 */

import { createServer, type Socket } from "node:net"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"

import { assembleStreamedResponse } from "../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"
import { withRetry } from "../node_modules/@minimal-agent/core/src/llm/transport/retry.ts"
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
  translateDeltaStream,
} from "./delta-codec.ts"
import { DELTA_DONE_GRACE_MS, parseDeltaSse } from "./delta-sse.ts"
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
}
const savedEnv: Record<string, string | undefined> = {}

/** The grace timer runs at `speed` times the real time. */
let speed = 1
const codec = {
  ...openAIChatDeltaCodec,
  translateStream: (input: Parameters<typeof translateDeltaStream>[0]) =>
    translateDeltaStream(input, { timeout: (ms) => AbortSignal.timeout(ms / speed) }),
}

beforeEach(() => {
  for (const [key, value] of Object.entries(ENV)) {
    savedEnv[key] = process.env[key]
    process.env[key] = value
  }
  speed = 1
  clearDeltaSessions()
  const registry = makeTestRegistry()
  bootstrapGenericEndpoint({
    models: registry.models,
    providers: registry.providers,
    surfaceCodecs: {
      register() {},
      find: () => codec,
      list: () => [codec],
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

const sse = (payload: string) => `data: ${payload}\n\n`
const TEXT = sse(chunk({ role: "assistant", content: "hi" }))
const STOP = sse(chunk({}, "stop"))
const DONE = sse("[DONE]")
const DELTA_DONE = sse(
  JSON.stringify({ type: "delta.done", turn_id: "t", prefix_hash: "h1", prefix_len: 2 }),
)
const USAGE = sse(
  JSON.stringify({ id: "c1", choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } }),
)

/** A text is a body frame, a number is a wait in ms. With no RESET the socket stays open. */
type Step = string | number
const RESET = "RESET"

/** The first request gets `steps`. A repeat gets a full reply, so a retry loop ends. */
async function serve(steps: Step[], opts: { proxy?: boolean } = {}) {
  let requests = 0
  const sockets = new Set<Socket>()
  const proxyHeader = opts.proxy === false ? "" : "x-delta-proxy: 1\r\n"
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on("error", () => {})
    socket.once("data", async () => {
      requests++
      socket.write(
        `HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n${proxyHeader}transfer-encoding: chunked\r\n\r\n`,
      )
      for (const step of requests === 1 ? steps : [TEXT, STOP, DONE, DELTA_DONE]) {
        if (typeof step === "number") await Bun.sleep(step)
        else if (step === RESET) socket.resetAndDestroy()
        else socket.write(`${Buffer.byteLength(step).toString(16)}\r\n${step}\r\n`)
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1/delta/chat/completions`,
    count: () => requests,
    [Symbol.dispose]() {
      for (const socket of sockets) socket.destroy()
      server.close()
    },
  }
}

interface TurnOptions {
  idleMs?: number
  hardMs?: number
  signal?: AbortSignal
  /** Run one attempt, with no retry loop. */
  once?: boolean
}

/** Run one turn with the core watchdog, assembler and retry loop, against `url`. */
async function runTurn(url: string, opts: TurnOptions = {}) {
  process.env.MINIMAL_AGENT_ENDPOINT = url
  const client = new NetworkClient({ primary: new FetchTransport() })
  const req: CanonicalRequest = {
    modelId: "delta-model",
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
  }
  const attempt = () => {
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
    return assembleStreamedResponse(
      withStreamWatchdog(makeStream, {
        streamIdleTimeoutMs: opts.idleMs ?? 8000,
        attemptHardTimeoutMs: opts.hardMs ?? 20_000,
        signal: opts.signal,
        onBindPhaseControl: (c) => {
          phaseCtl = c
        },
      }),
    )
  }
  const startedAt = Date.now()
  const stream = opts.once ? attempt() : withRetry(attempt, { signal: opts.signal })
  try {
    let step = await stream.next()
    while (!step.done) step = await stream.next()
    return { response: step.value, ms: Date.now() - startedAt }
  } catch (err) {
    return { error: err as Error & { streamErrorType?: string }, ms: Date.now() - startedAt }
  }
}

function classified(err: unknown): ClassifiedError {
  const c = classifyError(err)
  if (!c) throw new Error(`no error class: ${String(err)}`)
  return c
}

const COMPLETE = { text: "hi", stopReason: "end_turn", stopDetails: null }

describe("005: a complete reply on a connection that stays open", () => {
  it("closes after delta.done and sends one request", async () => {
    using srv = await serve([TEXT, STOP, DONE, DELTA_DONE])
    const { response, error } = await runTurn(srv.url)
    expect(error).toBeUndefined()
    expect(response).toMatchObject(COMPLETE)
    expect(srv.count()).toBe(1)
    expect(getDeltaSession(SID)?.serverPrefixHash).toBe("h1")
  })

  for (const [name, steps] of [
    ["finish_reason", [TEXT, STOP]],
    ["finish_reason and [DONE]", [TEXT, STOP, DONE]],
  ] as const) {
    it(`keeps the reply when the proxy holds delta.done after ${name}`, async () => {
      speed = 10
      using srv = await serve([...steps])
      const { response } = await runTurn(srv.url)
      expect(response).toMatchObject(COMPLETE)
      expect(srv.count()).toBe(1)
      // No delta.done: nothing is committed, the next turn is a full resend.
      expect(getDeltaSession(SID)?.dirty).toBe(true)
    })
  }

  for (const at of [600, 3500]) {
    it(`waits for a delta.done at ${at} ms and keeps the session clean`, async () => {
      speed = 4
      using srv = await serve([TEXT, STOP, DONE, at / speed, DELTA_DONE])
      const { response } = await runTurn(srv.url)
      expect(response).toMatchObject(COMPLETE)
      expect(srv.count()).toBe(1)
      expect(getDeltaSession(SID)).toMatchObject({ dirty: false, serverPrefixHash: "h1" })
    })
  }

  it("uses one total grace: a late [DONE] does not start it again", async () => {
    speed = 4
    using srv = await serve([TEXT, STOP, 600, DONE])
    const { response, ms } = await runTurn(srv.url)
    expect(response).toMatchObject(COMPLETE)
    expect(ms).toBeLessThan(600 + DELTA_DONE_GRACE_MS / speed - 100)
  })

  it("ends after about 250 ms for a server that is not the proxy", async () => {
    using srv = await serve([TEXT, STOP, DONE], { proxy: false })
    const { response, ms } = await runTurn(srv.url)
    expect(response).toMatchObject(COMPLETE)
    expect(srv.count()).toBe(1)
    expect(ms).toBeGreaterThanOrEqual(200)
    expect(ms).toBeLessThan(1500)
  })

  it("counts a usage chunk that comes late in the grace", async () => {
    speed = 10
    using srv = await serve([TEXT, STOP, 150, USAGE])
    const { response } = await runTurn(srv.url)
    expect(response).toMatchObject(COMPLETE)
    expect(response?.usage).toMatchObject({ input_tokens: 7, output_tokens: 3 })
  })
})

/** A late tool call, with the raw text of its arguments. */
const tool = (args: string) =>
  sse(chunk({ tool_calls: [{ index: 0, id: "t1", function: { name: "Read", arguments: args } }] }))

describe("005: content after the end of the reply", () => {
  const LATE = sse(chunk({ content: " late" }))
  for (const [name, steps, text] of [
    ["text after finish_reason", [TEXT, STOP, 120, LATE, DONE, DELTA_DONE], "hi late"],
    ["text after [DONE]", [TEXT, STOP, USAGE, DONE, 20, LATE, 20, DELTA_DONE], "hi late"],
    ["a refusal", [TEXT, STOP, 120, sse(chunk({ refusal: "no" })), DONE, DELTA_DONE], "hino"],
  ] as Array<[string, Step[], string]>) {
    it(`shows ${name}`, async () => {
      using srv = await serve(steps)
      const { response } = await runTurn(srv.url)
      expect(response).toMatchObject({ text, stopReason: "end_turn" })
      const stored = response?.blocks.map((b) => (b.type === "text" ? b.text : b.type)).join("")
      expect(stored).toBe(text)
      expect(srv.count()).toBe(1)
      const state = getDeltaSession(SID)
      expect(state?.dirty).toBe(false)
      // The proxy does not store a refusal as text.
      if (name !== "a refusal") expect(state?.expectedAssistantText).toBe(text)
    })
  }

  it("gives a late tool call that the agent can run", async () => {
    using srv = await serve([TEXT, STOP, USAGE, 120, tool('{"a":1}'), DONE, DELTA_DONE])
    const { response } = await runTurn(srv.url)
    expect(response?.stopReason).toBe("tool_use")
    expect(response?.blocks).toEqual([
      { type: "text", text: "hi" },
      { type: "tool_use", id: "t1", name: "Read", input: { a: 1 } },
    ])
    expect(response?.usage).toMatchObject({ input_tokens: 7, output_tokens: 3 })
    expect(getDeltaSession(SID)?.expectedToolCalls).toEqual([
      { index: 0, id: "t1", name: "Read", arguments: '{"a":1}' },
    ])
  })

  it("does not run a late tool call with cut arguments", async () => {
    using srv = await serve([TEXT, STOP, 120, tool('{"a":'), 20, RESET])
    const { response } = await runTurn(srv.url)
    expect(response).toMatchObject({ stopReason: "max_tokens", truncatedToolBatch: true })
    expect(srv.count()).toBe(1)
  })
})

describe("005: the waits with no delta.done", () => {
  it("keeps the usage that a server with no proxy sends at 400 ms", async () => {
    using srv = await serve([TEXT, STOP, 400, USAGE, DONE], { proxy: false })
    const { response, ms } = await runTurn(srv.url)
    expect(response).toMatchObject(COMPLETE)
    expect(response?.usage).toMatchObject({ input_tokens: 7, output_tokens: 3 })
    expect(ms).toBeLessThan(1500)
  })

  it("waits 4 s one time when the upstream holds its socket behind the proxy", async () => {
    speed = 4
    const times: number[] = []
    const held = [TEXT, STOP, DONE]
    for (const steps of [held, held, [...held, DELTA_DONE], held]) {
      using srv = await serve(steps)
      const { response, ms } = await runTurn(srv.url)
      expect(response).toMatchObject(COMPLETE)
      expect(srv.count()).toBe(1)
      times.push(ms)
    }
    const full = DELTA_DONE_GRACE_MS / speed - 100
    expect(times.map((ms) => ms > full)).toEqual([true, false, false, true])
  })
})

describe("005: a fault in the grace", () => {
  it("a reset after finish_reason keeps the reply", async () => {
    using srv = await serve([TEXT, STOP, DONE, 200, RESET])
    const { response, error } = await runTurn(srv.url)
    expect(error).toBeUndefined()
    expect(response).toMatchObject(COMPLETE)
    expect(srv.count()).toBe(1)
    expect(getDeltaSession(SID)?.dirty).toBe(true)
  })

  it("a reset after [DONE] with no finish_reason keeps the text", async () => {
    using srv = await serve([TEXT, DONE, 200, RESET])
    const { response, error } = await runTurn(srv.url)
    expect(error).toBeUndefined()
    // Core keeps the text and continues the turn. It does not send it again.
    expect(response).toMatchObject({
      text: "hi",
      stopDetails: { type: "stream_closed_without_terminal" },
    })
    expect(srv.count()).toBe(1)
  })

  // The watchdog checks its limits each second, so the grace is 1.6 s here.
  for (const [name, limits] of [
    ["attempt (wrap-up)", { hardMs: 900 }],
    ["idle", { idleMs: 900 }],
  ] as const) {
    it(`the ${name} limit keeps the reply`, async () => {
      speed = 2.5
      using srv = await serve([TEXT, STOP, DONE])
      const { response, error, ms } = await runTurn(srv.url, limits)
      expect(error).toBeUndefined()
      expect(response).toMatchObject(COMPLETE)
      expect(srv.count()).toBe(1)
      expect(ms).toBeGreaterThan(1100)
    })
  }

  it("a user abort is still an abort", async () => {
    using srv = await serve([TEXT, STOP, DONE])
    const { response, error, ms } = await runTurn(srv.url, { signal: AbortSignal.timeout(300) })
    expect(response).toBeUndefined()
    expect(error?.name).toBe("AbortError")
    expect(classifyError(error)).toBeUndefined()
    expect(ms).toBeLessThan(2000)
    expect(srv.count()).toBe(1)
  })

  for (const encoding of [null, "gzip"]) {
    it(`a cancel that never settles does not hold the reply (${encoding})`, async () => {
      let cancelled = false
      const body = new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(new TextEncoder().encode(TEXT + STOP + DONE + DELTA_DONE)),
        cancel: () => {
          cancelled = true
          return new Promise<void>(() => {})
        },
      })
      const read = async () => {
        for await (const _ of parseDeltaSse(body, encoding, () => {})) void _
        return "ended"
      }
      expect(await Promise.race([read(), Bun.sleep(1000).then(() => "held")])).toBe("ended")
      expect(cancelled).toBe(true)
    })
  }
})

describe("005: a reply cut before its end", () => {
  it("still fails as transient", async () => {
    using srv = await serve([TEXT, 50, RESET])
    const { response, error } = await runTurn(srv.url, { once: true })
    expect(response).toBeUndefined()
    const c = classified(error)
    expect(c.errorClass).toBe("transient")
    const decision = decideNext(
      { aborted: false, streaks: { maxTokens: 0, interrupted: 0 }, recoveriesTried: [] },
      { kind: "error", error: c },
    )
    expect(decision.kind).toBe("retry")
    expect(c.cause).not.toBe(TERMINAL_LESS_TAG)
  })

  it("is sent again", async () => {
    using srv = await serve([TEXT, 50, RESET])
    const { response } = await runTurn(srv.url)
    expect(response).toMatchObject(COMPLETE)
    expect(srv.count()).toBe(2)
  })
})
