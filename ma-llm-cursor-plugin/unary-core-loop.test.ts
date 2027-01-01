/**
 * A deadline of the unary path in the real agent loop: `AgentCore` with
 * `canonicalAttemptFn`, the Cursor adapter and a fake server. The loop sends
 * the request again, and no call of a reply that ended early runs.
 *
 * @module ma-llm-cursor-plugin/unary-core-loop.test
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import {
  registerModel,
  registerProvider,
} from "../node_modules/@minimal-agent/core/src/llm/model-registry.ts"
import { canonicalAttemptFn } from "../node_modules/@minimal-agent/core/src/llm/transport/canonical-send.ts"
import { NetworkClient } from "../node_modules/@minimal-agent/core/src/network/client.ts"
import { NetworkResponse } from "../node_modules/@minimal-agent/core/src/network/types.ts"
import { AgentCore } from "../node_modules/@minimal-agent/core/src/sdk/agent-core.ts"

import { type LiveEvent, liveFrame } from "./__fixtures__/live-frames.ts"
import liveUnary from "./__fixtures__/live-unary.json" with { type: "json" }
import { useNoCarryFiles } from "./__fixtures__/no-carry-files.ts"
import { useOfflineFetch } from "./__fixtures__/offline-fetch.ts"
import { completed, exec, frame, started, TURN_ENDED, text } from "./__fixtures__/overlap-frames.ts"
import { cursorAdapter } from "./adapter.ts"
import { cursorCaps } from "./capabilities.ts"
import { connectFrameProto } from "./connect/stream.ts"
import { encMsg, encString } from "./proto/wire.ts"
import { CURSOR_TOOL_CALL_TIMEOUT_MS as LIMIT } from "./response-stream.ts"
import { CURSOR_SURFACE_AGENT_RUN } from "./wire-constants.ts"

useNoCarryFiles()

/** No test may send more requests than this. */
const CEILING = 20

/** The wire bytes of one reply. An `open` one stays open, as a silent server. */
type Reply = { chunks: Uint8Array[]; open?: boolean }
const silent = (...payloads: Uint8Array[]): Reply => ({
  chunks: payloads.map((p) => connectFrameProto(p)),
  open: true,
})
const whole = (...payloads: Uint8Array[]): Reply => ({ ...silent(...payloads), open: false })
const CALL = whole(frame(completed("A", "a")), frame(TURN_ENDED))
const DONE = whole(frame(text("done")), frame(TURN_ENDED))
const MCP_STATE = encMsg(2, encMsg(36, encString(1, "minimal-agent")))

/** One session. The reply after the last one of `replies` stops the run. */
function open(
  replies: Reply[],
  sleep: (ms: number, signal?: AbortSignal) => Promise<void> = async () => {},
) {
  let requests = 0
  const delays: number[] = []
  const tools: unknown[] = []
  registerProvider(cursorAdapter as never)
  registerModel({
    id: "cursor-unary-loop",
    providerId: "cursor",
    surfaceId: CURSOR_SURFACE_AGENT_RUN,
    displayName: "Unary loop",
    capabilities: cursorCaps({}),
    pricing: {
      inputUSD: 0,
      outputUSD: 0,
      cacheWriteUSD: 0,
      cacheReadUSD: 0,
      webSearchPerCallUSD: 0,
    },
    vendorIds: { cursor: "default" },
  } as never)
  const network = new NetworkClient({
    primary: {
      id: "fake",
      request: async (req: { label?: string }) => {
        if (req.label !== "cursor-agent-run") throw new TypeError("offline test: no real network")
        const reply = requests < CEILING ? replies[requests] : undefined
        requests++
        if (!reply) {
          throw Object.assign(new Error("too many requests"), { errorClass: "permanent" })
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of reply.chunks) controller.enqueue(chunk)
            if (!reply.open) controller.close()
          },
        })
        return new NetworkResponse({
          status: 200,
          headers: new Headers({ "content-type": "application/connect+proto" }),
          body,
          transport: { id: "fake", protocol: "h2" },
        })
      },
    } as never,
  })
  const core = new AgentCore({
    auth: {
      type: "provider",
      auth: { kind: "custom", headers: { authorization: "Bearer test-redacted" } },
    } as never,
    model: "cursor-unary-loop",
    providerId: "cursor",
    systemPrompt: "",
    maxTokens: 4096,
    networkClient: network as never,
    toolRegistry: {
      list: () =>
        ["DemoA", "DemoB"].map((name) => ({
          name,
          description: name,
          input_schema: { type: "object" as const, properties: {} },
        })),
    },
    toolExecutor: {
      execute: async (call: { id: string; name: string; input: unknown }) => {
        tools.push({ id: call.id, name: call.name, input: call.input })
        return { content: "ok", isError: false }
      },
    } as never,
    sendFn: canonicalAttemptFn,
    retry: {
      random: () => 0.999,
      clock: {
        now: () => Date.now(),
        sleep,
      },
      // The core cuts a long wait into parts. This is the full delay.
      statusPort: {
        open: (fields: { phase?: string; nextDelayMs?: number }) => {
          if (fields.phase === "retrying") delays.push(fields.nextDelayMs ?? 0)
          return { update() {}, updateActivity() {}, clear() {} }
        },
      },
    },
  } as never)
  const run = async (signal?: AbortSignal) => {
    const gen = core.run("go", signal ? { signal } : undefined)
    let next = await gen.next()
    while (!next.done) next = await gen.next()
    return next.value
  }
  const calls = () =>
    core
      .history()
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((b) => b.type === "tool_use")
  return { run, tools, delays, calls, requests: () => requests }
}

const RAN_A = { id: "call_A", name: "DemoA", input: { v: "a" } }

describe("a deadline of the unary path in the agent loop", () => {
  useOfflineFetch()
  const real = { set: globalThis.setTimeout, bidi: process.env.MA_CURSOR_BIDI }
  /** The deadlines of the plugin that fired. */
  let fired = 0
  beforeEach(() => {
    fired = 0
    process.env.MA_CURSOR_BIDI = "0"
    // 30 s of a deadline are 1 ms here.
    globalThis.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms === undefined || ms <= LIMIT - 1000 || ms > LIMIT) return real.set(run, ms, ...rest)
      return real.set(() => {
        fired++
        run()
      }, 1)
    }) as typeof setTimeout
  })
  afterEach(() => {
    globalThis.setTimeout = real.set
    if (real.bidi === undefined) delete process.env.MA_CURSOR_BIDI
    else process.env.MA_CURSOR_BIDI = real.bidi
  })

  for (const [name, late] of [
    ["a start with no arguments", silent(frame(started("A")))],
    ["an MCP request with no completion", silent(exec("A", "a"))],
  ] as const) {
    test(`${name}, then a good reply: one history entry and one dispatch`, async () => {
      const s = open([late, CALL, DONE])
      expect((await s.run()).outcome).toBe("completed")
      expect(s.requests()).toBe(3)
      expect(fired).toBe(1)
      expect(s.tools).toEqual([RAN_A])
      expect(s.calls()).toMatchObject([RAN_A])
    })
  }

  test("many timeouts: the delays grow to the ceiling, there is no cap, and no tool runs", async () => {
    const late = Array.from({ length: 12 }, () => silent(frame(started("A"))))
    const s = open([...late, DONE])
    expect((await s.run()).outcome).toBe("completed")
    expect(s.requests()).toBe(13)
    expect(s.delays).toHaveLength(12)
    for (const [i, ms] of s.delays.entries()) {
      const before = s.delays[i - 1] ?? 0
      expect(ms > before || (before > 59_000 && ms === before), `${i}`).toBe(true)
    }
    expect(s.delays.at(-1)).toBeGreaterThan(59_000)
    expect(s.tools).toEqual([])
    expect(s.calls()).toEqual([])
  })

  test("a closed call in the reply that times out does not run and is not in the history", async () => {
    const late = silent(frame(text("part")), frame(completed("B", "b")), frame(started("A")))
    const s = open([late, CALL, DONE])
    expect((await s.run()).outcome).toBe("completed")
    expect(s.requests()).toBe(3)
    expect(s.tools).toEqual([RAN_A])
    expect(s.calls()).toMatchObject([RAN_A])
  })

  test("an abort by the user during the wait stops the run with no more request", async () => {
    const user = new AbortController()
    // This wait ends only by the abort.
    const s = open([silent(frame(started("A"))), CALL, DONE], (_ms, signal) => {
      const wait = Promise.withResolvers<void>()
      signal?.addEventListener("abort", () => wait.reject(signal.reason), { once: true })
      real.set(() => user.abort(new DOMException("user abort", "AbortError")), 1)
      return wait.promise
    })
    const outcome = await s.run(user.signal).then(
      (result) => result.outcome,
      (error: Error) => error.name,
    )
    expect(["aborted", "AbortError"]).toContain(outcome)
    expect(s.requests()).toBe(1)
    expect(s.delays).toHaveLength(1)
    expect(s.tools).toEqual([])
  })

  test("a request that this path can never answer is not sent again", async () => {
    for (const late of [silent(MCP_STATE), silent(MCP_STATE, frame(started("A")))]) {
      const s = open([late, CALL, DONE])
      const result = await s.run()
      expect(result.outcome).toBe("waiting")
      expect(s.requests()).toBe(1)
      expect(s.delays).toEqual([])
      expect(s.tools).toEqual([])
    }
  })

  test("the recorded unary reply: the error of the server comes with no deadline", async () => {
    const events = liveUnary.requests[0]!.events as LiveEvent[]
    const s = open([{ chunks: events.map(liveFrame), open: true }, DONE])
    const result = await s.run()
    expect(result.outcome).toBe("waiting")
    expect(String(result.error)).toContain("canceled")
    expect(fired).toBe(0)
    expect(s.requests()).toBe(1)
    expect(s.tools).toEqual([])
  })
})
