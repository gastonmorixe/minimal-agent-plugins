/**
 * A malformed SSE frame in a Responses reply, from the wire bytes through each
 * adapter, the core assembler and the agent loop. A lost frame can be a part
 * of any call, so no call of the reply runs. The request goes again at most 3
 * times. With no end event, the connection was cut, and it has no such limit.
 *
 * @module tests/responses-copies/lost-frames.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import { AgentCore } from "@minimal-agent/core/sdk/agent-core"

import { assembleStreamedResponse } from "../../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"
import {
  registerModel,
  registerProvider,
} from "../../node_modules/@minimal-agent/core/src/llm/model-registry.ts"
import { canonicalAttemptFn } from "../../node_modules/@minimal-agent/core/src/llm/transport/canonical-send.ts"
import { withRetry } from "../../node_modules/@minimal-agent/core/src/llm/transport/retry.ts"
import type { RetryClock } from "../../node_modules/@minimal-agent/core/src/llm/transport/retry-policy.ts"
import { resetStreamDeltaAccumulator } from "../../node_modules/@minimal-agent/core/src/llm/transport/stream-delta.ts"
import { NetworkClient } from "../../node_modules/@minimal-agent/core/src/network/client.ts"
import { NetworkResponse } from "../../node_modules/@minimal-agent/core/src/network/index.ts"
import { frame, RESPONSES_REPLY } from "../support/open-reply.ts"

import { ADAPTERS } from "./adapters.ts"

type SendFn = NonNullable<ConstructorParameters<typeof AgentCore>[0]["sendFn"]>

afterEach(() => resetStreamDeltaAccumulator())

const BROKEN = 'data: {"type":"response.function_call_arguments.delta","delta":"0\n\n'
const CREATED = frame({ type: "response.created", response: { id: "r", model: "m" } })
const COMPLETED = frame({
  type: "response.completed",
  response: { id: "r", status: "completed", usage: { input_tokens: 1, output_tokens: 1 } },
})
const CAPPED = frame({
  type: "response.incomplete",
  response: { id: "r", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
})
const ITEM = { type: "function_call", id: "fc_0", call_id: "call_0", name: "Demo" }
const OPEN = frame({ type: "response.output_item.added", output_index: 0, item: ITEM })
const delta = (text: string) =>
  frame({
    type: "response.function_call_arguments.delta",
    output_index: 0,
    item_id: "fc_0",
    delta: text,
  })
const close = (text?: string) => {
  const item = { ...ITEM, status: "completed", ...(text === undefined ? {} : { arguments: text }) }
  return frame({ type: "response.output_item.done", output_index: 0, item })
}
const TEXT_ONLY = RESPONSES_REPLY.join("")
const TEXT = RESPONSES_REPLY.slice(1, -1).join("")
const GOOD = [CREATED, OPEN, delta('{"n":10}'), close('{"n":10}'), COMPLETED].join("")

function fakeClock(): RetryClock {
  let now = 1_000_000
  return { now: () => now, sleep: async (ms) => void (now += ms) }
}

for (const [provider, adapter, model] of ADAPTERS) {
  /** The events of one request that gets this body. */
  const run = (sse: string, signal?: AbortSignal) =>
    adapter.run(
      {
        modelId: model.id,
        messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        ...(signal && { signal }),
      },
      model as never,
      {
        auth: { kind: "api-key", key: "test" },
        sessionId: "lost-frames",
        networkClient: { request: async () => new Response(sse) },
      } as never,
    )

  /** The requests and the inputs that ran, with `replies` in order. The last one repeats. */
  const turn = async (...replies: string[]) => {
    const ran: unknown[] = []
    const stopper = new AbortController()
    let requests = 0
    const sendFn: SendFn = async function* () {
      const reply = replies[Math.min(requests, replies.length - 1)] ?? ""
      if (++requests >= 20) stopper.abort()
      return yield* assembleStreamedResponse(run(reply))
    }
    const core = new AgentCore({
      auth: { type: "api-key", token: "test-token" },
      model: "test-model",
      systemPrompt: "",
      maxTokens: 4096,
      toolRegistry: { list: () => [] },
      toolExecutor: {
        execute: async ({ input }) => {
          ran.push(input)
          return { content: "ok", isError: false }
        },
      },
      eventSink: { emit: () => {} },
      sendFn,
      retry: { clock: fakeClock(), random: () => 0 },
    })
    let error: unknown
    try {
      const gen = core.run("hi", { signal: stopper.signal })
      while (!(await gen.next()).done);
    } catch (err) {
      error = err
    }
    return { requests, ran, error }
  }

  describe(`${provider}: a malformed frame`, () => {
    for (const [name, body] of [
      [
        "a lost delta, no final arguments",
        [OPEN, delta('{"n":1'), BROKEN, delta("}"), close(), COMPLETED],
      ],
      ["the only delta is lost", [OPEN, BROKEN, close(), COMPLETED]],
      ["the deltas are not JSON after the loss", [OPEN, delta('{"n"'), BROKEN, close(), COMPLETED]],
      ["complete final arguments", [OPEN, BROKEN, close('{"n":10}'), COMPLETED]],
      ["before the first call", [BROKEN, OPEN, close('{"n":10}'), COMPLETED]],
      ["after the last call", [OPEN, close('{"n":10}'), BROKEN, COMPLETED]],
      ["the opening item is lost", [BROKEN, delta('{"n":10}'), close('{"n":10}'), COMPLETED]],
      ["the opening item is lost, no deltas", [BROKEN, close('{"n":10}'), COMPLETED]],
      ["the final item is lost", [OPEN, delta('{"n":10}'), BROKEN, COMPLETED]],
    ] as const) {
      it(`${name}: no call runs, and the request goes again 3 times`, async () => {
        const r = await turn([CREATED, ...body].join(""))
        expect(r.ran).toEqual([])
        expect(r.requests).toBe(4)
      })
      it(`${name}: a good second reply runs its call one time`, async () => {
        const r = await turn([CREATED, ...body].join(""), GOOD, TEXT_ONLY)
        expect(r.error).toBeUndefined()
        expect(r.ran).toEqual([{ n: 10 }])
        expect(r.requests).toBe(3)
      })
    }

    it("a long call whose opening item is lost: the request goes again 3 times", async () => {
      const many = Array.from({ length: 1500 }, (_, n) => delta(n === 0 ? '{"n":1' : "0"))
      const r = await turn([CREATED, BROKEN, ...many, close(), COMPLETED].join(""))
      expect(r.ran).toEqual([])
      expect(r.requests).toBe(4)
    })

    it("withRetry sends the request again 3 times", async () => {
      const sse = [CREATED, OPEN, BROKEN, close('{"n":10}'), COMPLETED].join("")
      let requests = 0
      const attempts = withRetry(
        () => {
          requests++
          return assembleStreamedResponse(run(sse))
        },
        { clock: fakeClock(), random: () => 0 },
      )
      await expect(Array.fromAsync(attempts)).rejects.toThrow("Stopped after 3 retries")
      expect(requests).toBe(4)
    })

    it("with text and a call, no call runs", async () => {
      const r = await turn([CREATED, TEXT, OPEN, BROKEN, close('{"n":10}'), COMPLETED].join(""))
      expect(r.ran).toEqual([])
      expect(r.requests).toBeLessThanOrEqual(4)
    })

    it("at the output limit, the batch is truncated", async () => {
      const sse = [CREATED, OPEN, BROKEN, close('{"n":10}'), CAPPED].join("")
      const gen = assembleStreamedResponse(run(sse))
      let next = await gen.next()
      while (!next.done) next = await gen.next()
      expect(next.value).toMatchObject({ stopReason: "max_tokens", truncatedToolBatch: true })
    })

    it("after the end event it is ignored", async () => {
      const r = await turn(GOOD + BROKEN, TEXT_ONLY)
      expect(r.error).toBeUndefined()
      expect(r.ran).toEqual([{ n: 10 }])
      expect(r.requests).toBe(2)
    })

    it("in a reply with only text it changes nothing", async () => {
      const [start = "", ...rest] = RESPONSES_REPLY
      const events = (sse: string) => Array.fromAsync(run(sse))
      const broken = [start, BROKEN, ...rest].join("")
      expect(await events(broken)).toEqual(await events(TEXT_ONLY))
      const r = await turn(broken)
      expect(r.error).toBeUndefined()
      expect(r.requests).toBe(1)
    })
  })

  describe(`${provider}: a lost frame and no end event, through the full send path`, () => {
    // A name of its own, so that no other test file sees a changed provider.
    const providerId = `lost-frames-${provider}`
    registerProvider({ ...adapter, id: providerId } as never)
    registerModel({ ...model, providerId } as never)

    /** A turn with the auth refresh and the watchdog of core. It stops after `ceiling` requests. */
    const fullTurn = async (replies: string[], ceiling = 8) => {
      const ran: unknown[] = []
      const delays: number[] = []
      const stopper = new AbortController()
      let requests = 0
      let now = 1_000_000
      const networkClient = new NetworkClient({
        primary: {
          id: "fake",
          request: async () => {
            const sse = replies[Math.min(requests, replies.length - 1)] ?? ""
            if (++requests >= ceiling) stopper.abort()
            return new NetworkResponse({
              status: 200,
              headers: { "content-type": "text/event-stream" },
              transport: { id: "fake" },
              body: new Response(sse).body,
            })
          },
        },
      })
      const core = new AgentCore({
        auth: { type: "provider", auth: { kind: "api-key", key: "test" } },
        model: model.id,
        providerId,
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
        eventSink: { emit: () => {} },
        sendFn: canonicalAttemptFn as SendFn,
        retry: {
          clock: {
            now: () => now,
            sleep: async (ms) => {
              delays.push(ms)
              now += ms
            },
          },
          random: () => 0.5,
        },
      })
      let outcome: string | undefined
      try {
        const gen = core.run("hi", { signal: stopper.signal })
        let step = await gen.next()
        while (!step.done) step = await gen.next()
        outcome = step.value.outcome
      } catch {
        outcome = "threw"
      }
      return { requests, ran, delays, outcome }
    }

    const CUT_END = COMPLETED.slice(0, 40)
    for (const [name, body] of [
      ["a cut end line, a closed call", [OPEN, close('{"n":10}'), CUT_END]],
      ["a cut end line, an open call", [OPEN, delta('{"n":10}'), CUT_END]],
      ["a malformed frame, a closed call", [OPEN, close('{"n":10}'), BROKEN]],
      ["a malformed frame, an open call", [OPEN, delta('{"n":1'), BROKEN]],
    ] as const) {
      const bad = [CREATED, ...body].join("")
      it(`${name}: the request goes again with growing delays, and no call runs`, async () => {
        const r = await fullTurn([bad])
        expect(r.ran).toEqual([])
        expect(r.requests).toBe(8)
        expect(r.delays.length).toBeGreaterThanOrEqual(6)
        expect(r.delays.toSorted((a, b) => a - b)).toEqual(r.delays)
        expect(r.delays.at(-1)).toBeGreaterThan(r.delays[0] ?? 0)
      })
      it(`${name}: a good reply after 5 faults completes the turn`, async () => {
        const r = await fullTurn([bad, bad, bad, bad, bad, GOOD, TEXT_ONLY], 12)
        expect(r.ran).toEqual([{ n: 10 }])
        expect(r.requests).toBe(7)
        expect(r.outcome).toBe("completed")
      })
    }
    it("with text, core keeps the text and ends the turn: no call runs", async () => {
      const r = await fullTurn([[CREATED, TEXT, OPEN, close('{"n":10}'), BROKEN].join("")])
      expect(r.ran).toEqual([])
      expect(r.requests).toBe(1)
    })
    it("with the end event, the request goes again 3 times", async () => {
      const r = await fullTurn([[CREATED, OPEN, BROKEN, close('{"n":10}'), COMPLETED].join("")])
      expect(r.ran).toEqual([])
      expect(r.requests).toBe(4)
      expect(r.outcome).toBe("waiting")
    })
  })
}
