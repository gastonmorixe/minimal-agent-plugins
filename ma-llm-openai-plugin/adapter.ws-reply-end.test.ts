/**
 * The end of a reply on the WebSocket path, through the real agent loop: the
 * adapter, the transports, the watchdog, the assembler, the retry policy and
 * the stop table of core. Only the server and the clock are local.
 *
 * Most tests run the same replies two times, by HTTP and by WebSocket. The
 * history, the notices, the waits and the tool calls must be the same.
 *
 * @module llm-openai/adapter.ws-reply-end.test
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test"

import { AgentCore } from "@minimal-agent/core/sdk/agent-core"

import {
  registerModel,
  registerProvider,
} from "../node_modules/@minimal-agent/core/src/llm/model-registry.ts"
import { canonicalAttemptFn } from "../node_modules/@minimal-agent/core/src/llm/transport/canonical-send.ts"
import { resetStreamDeltaAccumulator } from "../node_modules/@minimal-agent/core/src/llm/transport/stream-delta.ts"
import { NetworkClient } from "../node_modules/@minimal-agent/core/src/network/client.ts"
import { FetchTransport } from "../node_modules/@minimal-agent/core/src/network/fetch-transport.ts"
import { WebSocketTransport } from "../node_modules/@minimal-agent/core/src/network/ws-transport.ts"
import type { AgentEvent } from "../node_modules/@minimal-agent/core/src/sdk/events.ts"

import { openaiAdapter } from "./adapter.ts"
import { _resetMediaUploadCacheForTest, OPENAI_UPLOAD_THRESHOLD_ENV } from "./media-upload.ts"
import { resolveModel } from "./openai.test-helpers.ts"
import { OPENAI_WEBSOCKET_ENV } from "./responses/ws-session.ts"
import {
  type Action,
  callItem,
  type Json,
  REASONING,
  replyEvents,
  sayItem,
  startServer,
  visible,
} from "./responses/ws-test-server.ts"
import { OPENAI_BASE_URL } from "./wire-constants.ts"

type CoreConfig = ConstructorParameters<typeof AgentCore>[0]
type Wire = "http" | "ws"

const MODEL = "gpt-5.4-nano"
// A name of its own, so that no other test file sees a changed provider.
const PROVIDER = "openai-ws-reply-end"
const ENV = [OPENAI_WEBSOCKET_ENV, OPENAI_UPLOAD_THRESHOLD_ENV]

let web: ReturnType<typeof startServer>
let savedEnv: Record<string, string | undefined>
const clients: NetworkClient[] = []

beforeAll(() => {
  // The product has no `compact` method, because the remote compaction is off.
  registerProvider({ ...openaiAdapter, id: PROVIDER, compact: undefined } as never)
  registerModel({ ...resolveModel(MODEL), providerId: PROVIDER } as never)
})
beforeEach(() => {
  savedEnv = Object.fromEntries(ENV.map((name) => [name, process.env[name]]))
  delete process.env[OPENAI_UPLOAD_THRESHOLD_ENV]
})
afterEach(async () => {
  for (const name of ENV) {
    if (savedEnv[name] === undefined) delete process.env[name]
    else process.env[name] = savedEnv[name]
  }
  await Promise.all(clients.splice(0).map((client) => client.close()))
  await web?.server.stop(true)
  resetStreamDeltaAccumulator()
})

interface Options {
  /** The end of each HTTP body is not sure, as after a lost connection. */
  lost?: boolean
  /** After this number of waits, the server gives only good replies. */
  recoverAfter?: number
  /** Content of the tool result. */
  toolResult?: unknown
  config?: Partial<CoreConfig>
}

/** A new server and a new core, with `actions` as the first replies. */
function start(wire: Wire, actions: Action[], options: Options = {}) {
  process.env[OPENAI_WEBSOCKET_ENV] = wire === "ws" ? "1" : "0"
  _resetMediaUploadCacheForTest()
  const server = startServer()
  web = server
  server.actions.push(...actions)

  const fetcher = new FetchTransport()
  const client = new NetworkClient({
    primary: {
      id: "http",
      request: async (req) => {
        const response = await fetcher.request(req)
        if (options.lost) response.transport.endIsSure = false
        return response
      },
    },
    transports: new Map([["ws", new WebSocketTransport()]]),
    policies: [
      {
        id: "to-the-local-server",
        onRequest: (req) => ({ ...req, url: req.url.replace(OPENAI_BASE_URL, server.origin) }),
      },
    ],
  })
  clients.push(client)

  const events: AgentEvent[] = []
  /** The wait before each retry, in ms. */
  const waits: number[] = []
  const toolRuns: string[] = []
  /** Stops a session that no test expects: retries with no end. */
  const limit = new AbortController()
  let now = 1_000_000
  const core = new AgentCore({
    auth: { type: "provider", auth: { kind: "api-key", key: "sk-test" } } as never,
    model: MODEL,
    providerId: PROVIDER,
    systemPrompt: "Be short.",
    maxTokens: 4096,
    networkClient: client as never,
    syntheticTextResolver: {
      resolve: (kind, params) => `text of ${kind} ${JSON.stringify(params ?? "")}`,
    },
    toolRegistry: {
      list: () => [
        {
          name: "Read",
          description: "Read a file",
          input_schema: {
            type: "object",
            properties: { path: { type: "string" }, limit: { type: "integer" } },
            required: ["path"],
            additionalProperties: false,
          },
        },
      ],
    },
    toolExecutor: {
      execute: async ({ id }) => {
        toolRuns.push(id)
        return { content: (options.toolResult ?? `content of ${id}`) as string, isError: false }
      },
    },
    eventSink: {
      emit: (event) => {
        events.push(event)
        if (event.type !== "status" || event.phase !== "retrying" || event.heartbeat) return
        waits.push(event.nextDelayMs ?? 0)
        if (waits.length === options.recoverAfter) server.actions.length = 0
        if (waits.length > 30) limit.abort()
      },
    },
    sendFn: canonicalAttemptFn as never,
    retry: {
      clock: {
        now: () => now,
        sleep: async (ms) => {
          now += ms
        },
      },
      random: () => 0.5,
    },
    ...options.config,
  })

  const run = async (text: string, signal = limit.signal) => {
    const gen = core.run(text, { signal })
    let step = await gen.next()
    while (!step.done) step = await gen.next()
    return step.value.outcome
  }
  return { core, server, events, waits, toolRuns, run }
}
type Session = ReturnType<typeof start>

const notices = ({ events }: Session) =>
  events.flatMap((event) => (event.type === "notice" ? [event.notice] : []))

/** The facts of a session that must not depend on the wire. */
const facts = (session: Session) => ({
  notices: notices(session),
  waits: session.waits,
  toolRuns: session.toolRuns,
  history: session.core.history().map(({ role, content }) => ({ role, content })),
  ends: session.events.filter((event) => event.type === "run_finished"),
  completed: session.events.filter((event) => event.type === "turn_completed").length,
  errors: session.events.flatMap((event) => (event.type === "error" ? [event.message] : [])),
})

/** Run `prompts` by HTTP and by WebSocket. Check that the facts are the same. */
async function both(actions: Action[], prompts = ["go"], options: Options = {}) {
  const outcomes: Record<Wire, string[]> = { http: [], ws: [] }
  const seen = {} as Record<Wire, ReturnType<typeof facts>>
  const http = start("http", actions, options)
  for (const prompt of prompts) outcomes.http.push(await http.run(prompt))
  seen.http = facts(http)
  await http.server.server.stop(true)
  const ws = start("ws", actions, options)
  for (const prompt of prompts) outcomes.ws.push(await ws.run(prompt))
  seen.ws = facts(ws)

  expect(outcomes.ws).toEqual(outcomes.http)
  expect(seen.ws).toEqual(seen.http)
  // The control: each request of the first session was HTTP.
  expect(http.server.handshakes).toEqual([])
  return { http, ws, outcomes: outcomes.ws, ...seen.ws }
}

const isDelta = ({ message }: { message: Json }) => message.previous_response_id !== undefined
const count = (value: unknown, part: string) => JSON.stringify(value).split(part).length - 1

/** The WebSocket request `n` is full, and its input is the one of the HTTP request `n`. */
function expectFull({ http, ws }: { http: Session; ws: Session }, n: number) {
  const { message } = ws.server.messages[n]!
  expect(message).not.toHaveProperty("previous_response_id")
  expect(message.input).toEqual(http.server.posts[n]!.body.input)
}

/** Each context that the server had is the input of the same HTTP request. */
function expectSameContexts({ http, ws }: { http: Session; ws: Session }) {
  expect(ws.server.messages.map(({ context }) => visible(context))).toEqual(
    http.server.posts.map(({ body }) => visible(body.input as Json[])),
  )
}

/** A reply with text and no end. */
const textCut = (text: string): Json[] => replyEvents("resp_x", [sayItem(text)]).slice(0, 4)
/** A reply with these items and no terminal event. */
const noEnd = (...output: Json[]): Json[] => replyEvents("resp_x", output).slice(0, -1)
const CONTINUING = { kind: "stream_interrupted_continuing", severity: "warn", attempt: 1, cap: 1 }

describe("rule 1: a close with no terminal event after text", () => {
  for (const code of [1000, 1006] as const) {
    it(`close ${code}: the text stays one time, and the turn continues with a full request`, async () => {
      const r = await both(
        [
          { output: [sayItem("hello")] },
          { closeAfter: textCut("part one"), code },
          { output: [sayItem("part two")] },
        ],
        ["hi", "go"],
      )
      expect(r.outcomes).toEqual(["completed", "completed"])
      expect(r.notices).toMatchObject([CONTINUING])
      expect(r.waits).toEqual([])
      expect(count(r.history, "part one")).toBe(1)
      expect(count(r.history, "part two")).toBe(1)
      expect(r.ws.server.messages.map(isDelta)).toEqual([false, true, false])
      expectFull(r, 2)
      expect(count(r.ws.server.messages[2]!.message.input, "part one")).toBe(1)
      expectSameContexts(r)
      expect(r.ws.server.posts).toEqual([])
    })

    it(`close ${code} two times: the turn is truncated after 2 requests`, async () => {
      const r = await both([
        { closeAfter: textCut("part one"), code },
        { closeAfter: textCut("part two"), code },
      ])
      expect(r.outcomes).toEqual(["truncated"])
      expect(r.notices).toMatchObject([CONTINUING, { kind: "stream_interrupted_capped" }])
      expect(r.ends).toEqual([{ type: "run_finished", outcome: "truncated" }])
      expect(r.completed).toBe(0)
      expect(r.ws.server.messages.map(isDelta)).toEqual([false, false])
      expectFull(r, 1)
      expect(r.ws.server.posts).toEqual([])
    })
  }
})

describe("rule 2: response.incomplete", () => {
  const incomplete = (incomplete_details: unknown): Action => ({
    closeAfter: [
      ...noEnd(sayItem("part one")),
      {
        type: "response.incomplete",
        response: { id: "resp_x", status: "incomplete", incomplete_details },
      },
    ],
    code: 1000,
  })

  it("max_output_tokens: the turn continues with a full request", async () => {
    const r = await both([incomplete({ reason: "max_output_tokens" })])
    expect(r.outcomes).toEqual(["completed"])
    expect(r.notices).toMatchObject([{ kind: "max_tokens_continuing" }])
    expect(r.ws.server.messages.map(isDelta)).toEqual([false, false])
    expectFull(r, 1)
  })

  it("content_filter: a refusal, with one request", async () => {
    const r = await both([incomplete({ reason: "content_filter" })])
    expect(r.ws.server.messages).toHaveLength(1)
    expect(r.ws.events).toContainEqual(
      expect.objectContaining({ type: "turn_completed", stopReason: "refusal" }),
    )
  })

  for (const details of [{ reason: "new_limit" }, {}, null, undefined]) {
    it(`${JSON.stringify(details)}: the turn is truncated, with one request`, async () => {
      const r = await both([incomplete(details)])
      expect(r.outcomes).toEqual(["truncated"])
      expect(r.notices).toMatchObject([{ kind: "reply_incomplete" }])
      expect(r.ws.server.messages).toHaveLength(1)
      expect(r.ws.server.posts).toEqual([])
    })
  }
})

describe("rule 3: a cut with no answer is never completed", () => {
  /** 9 waits that grow, and then the good reply completes the turn. */
  const expectEndlessRetry = (r: { outcomes: string[]; waits: number[]; completed: number }) => {
    expect(r.outcomes).toEqual(["completed"])
    expect(r.completed).toBe(1)
    expect(r.waits).toHaveLength(9)
    expect(r.waits.toSorted((a, b) => a - b)).toEqual(r.waits)
    expect(r.waits.at(-1)).toBeGreaterThan(r.waits[0]!)
  }
  const empties = (action: Action): Action[] => Array.from({ length: 40 }, () => action)
  for (const lost of [false, true]) {
    it(`a close with no event, ${lost ? "the connection is lost" : "a clean end"}: no maximum, and a growing wait`, async () => {
      const nothing: Action = { closeAfter: [], code: 1000 }
      const r = await both(empties(nothing), ["go"], { lost, recoverAfter: 9 })
      expectEndlessRetry(r)
    })
  }

  const created = replyEvents("resp_x", []).slice(0, 1)
  for (const [name, events] of [
    ["after response.created", created],
    ["in the reasoning", noEnd(REASONING)],
  ] as const) {
    it(`a lost connection ${name}: no maximum, and a growing wait`, async () => {
      const cuts = empties({ closeAfter: [...events], code: 1006 })
      const r = await both(cuts, ["go"], { lost: true, recoverAfter: 9 })
      expectEndlessRetry(r)
    })
  }
})

// Without tools, core continues once before it sends an empty reply notice.
describe("a complete reply with no answer", () => {
  for (const [name, output] of [
    ["no output", []],
    ["only reasoning", [REASONING]],
  ] as const) {
    it(`response.completed with ${name}: the same result as HTTP`, async () => {
      const r = await both([{ output: [...output] }, { output: [sayItem("good")] }])
      expect(r.ws.server.messages).toHaveLength(r.http.server.posts.length)
      expectSameContexts(r)
    })

    for (const wire of ["http", "ws"] as const) {
      it(`${wire}: ${name} followed by an answer needs no notice`, async () => {
        const s = start(wire, [{ output: [...output] }, { output: [sayItem("good")] }])
        expect(await s.run("go")).toBe("completed")
        expect(s.server.posts.length + s.server.messages.length).toBe(2)
        expect(facts(s)).toMatchObject({ notices: [], waits: [], errors: [], completed: 2 })
        expect(count(s.core.history(), "good")).toBe(1)
      })

      it(`${wire}: ${name} twice gives one notice`, async () => {
        const s = start(wire, [{ output: [...output] }, { output: [...output] }])
        expect(await s.run("go")).toBe("completed")
        expect(s.server.posts.length + s.server.messages.length).toBe(2)
        expect(facts(s)).toMatchObject({
          notices: [{ kind: "reply_empty", severity: "warn", afterTools: false }],
          waits: [],
          errors: [],
          completed: 2,
        })
        expect(count(s.core.history(), "good")).toBe(0)
      })
    }
  }
})

describe("rule 4: a tool call that ran does not run again", () => {
  for (const code of [1000, 1006] as const) {
    it(`a complete call, then close ${code}: one run, and one result in a full request`, async () => {
      const r = await both([{ closeAfter: noEnd(callItem("c1", "a")), code }])
      expect(r.outcomes).toEqual(["completed"])
      expect(r.toolRuns).toEqual(["c1"])
      expect(r.notices).toMatchObject([
        { kind: "stream_interrupted_salvaged", completedToolCalls: 1 },
      ])
      expect(r.ws.server.messages.map(isDelta)).toEqual([false, false])
      expectFull(r, 1)
      const { input } = r.ws.server.messages[1]!.message
      expect(count(input, '"function_call_output"')).toBe(1)
      expect(count(input, '"function_call"')).toBe(1)
      expect(r.ws.server.posts).toEqual([])
    })
  }

  for (const [name, cut] of [
    ["before the first event", { closeBefore: true }],
    ["after response.created", { closeAfter: textCut("x").slice(0, 1), code: 1006 }],
    ["after text", { closeAfter: textCut("part one"), code: 1006 }],
  ] as const satisfies ReadonlyArray<readonly [string, Action]>) {
    it(`a delta with a tool result is cut ${name}: the result goes again, the tool does not`, async () => {
      const s = start("ws", [{ output: [callItem("c1", "a")] }, cut as Action])
      expect(await s.run("go")).toBe("completed")
      expect(s.toolRuns).toEqual(["c1"])
      const [, delta] = s.server.messages
      expect(isDelta(delta!)).toBe(true)
      expect(count(delta!.message.input, '"function_call_output"')).toBe(1)
      const byHttp = "closeBefore" in cut
      expect(s.server.posts).toHaveLength(byHttp ? 1 : 0)
      const full = byHttp ? s.server.posts[0]!.body : s.server.messages[2]!.message
      expect(full).not.toHaveProperty("previous_response_id")
      expect(count(full.input, '"function_call_output"')).toBe(1)
      expect(count(full.input, '"function_call"')).toBe(1)
      expect(count(full.input, "content of c1")).toBe(1)
      expect(count(full.input, '"go"')).toBe(1)
    })
  }
})

describe("the other ends of a reply", () => {
  for (const code of [1000, 1006] as const) {
    it(`close ${code} after the terminal event is not an error`, async () => {
      const s = start("ws", [{ closeAfter: replyEvents("resp_x", [sayItem("all")]), code }])
      expect(await s.run("one")).toBe("completed")
      while (s.server.closed() === 0) await Bun.sleep(2)
      await Bun.sleep(20)
      expect(await s.run("two")).toBe("completed")
      expect(facts(s)).toMatchObject({ notices: [], waits: [], errors: [], completed: 2 })
      expect(count(s.core.history(), '"all"')).toBe(1)
      // The record is for the closed socket, so the next request is full.
      expect(s.server.messages.map(isDelta)).toEqual([false, false])
      expect(s.server.posts).toEqual([])
    })
  }

  for (const [name, events] of [
    ["after text", textCut("part one")],
    ["after a complete tool call", noEnd(callItem("c1", "a"))],
  ] as const) {
    it(`a user abort ${name} is an abort, not a cut`, async () => {
      const s = start("ws", [{ hang: [...events] }])
      const user = new AbortController()
      const run = s.run("go", user.signal).catch((error: Error) => error.name)
      while (s.server.messages.length === 0) await Bun.sleep(2)
      await Bun.sleep(30)
      user.abort()
      expect(await run).toBe("AbortError")
      expect(facts(s)).toMatchObject({ notices: [], waits: [], toolRuns: [], completed: 0 })
      expect(facts(s).ends).toEqual([{ type: "run_finished", outcome: "aborted" }])
      expect(s.server.messages).toHaveLength(1)
      expect(s.server.posts).toEqual([])

      s.core.notePreviousTurnAborted()
      s.core.rollbackPendingTurn()
      expect(await s.run("again")).toBe("completed")
      expect(s.server.messages.map(isDelta)).toEqual([false, false])
      expect(JSON.stringify(s.server.messages[1]!.message.input)).not.toContain("part one")
    })
  }

  it("after a compaction the next request is full, then deltas again", async () => {
    const s = start("ws", [])
    for (const text of ["one", "two", "three", "four", "five"]) await s.run(text)
    s.server.actions.push({ output: [sayItem("SUMMARY-TEXT")] })
    await s.core.compact({ reason: "manual" })
    // The summary call goes by HTTP. It is not a part of the chain.
    expect(s.server.posts).toHaveLength(1)
    await s.run("six")
    await s.run("seven")
    expect(s.server.messages.map(isDelta)).toEqual([false, true, true, true, true, false, true])
    const { input } = s.server.messages[5]!.message
    expect(count(input, "SUMMARY-TEXT")).toBe(1)
    expect(count(input, '"six"')).toBe(1)
  })

  it("a tool ends the run: the next run sends the results one time", async () => {
    const r = await both([{ output: [callItem("c1", "a"), callItem("c2", "b")] }], ["go", "more"], {
      config: {
        lifecycle: {
          afterToolBatch: async (payload) => ({
            action: "allow",
            payload: { ...payload, endRun: true },
          }),
        },
      },
    })
    expect(r.outcomes).toEqual(["completed", "completed"])
    expect(r.toolRuns).toEqual(["c1", "c2"])
    expect(r.ws.server.messages.map(isDelta)).toEqual([false, true])
    expect(count(r.ws.server.messages[1]!.message.input, '"function_call_output"')).toBe(2)
    expect(count(r.ws.server.messages[1]!.context, '"function_call_output"')).toBe(2)
    expectSameContexts(r)
  })

  for (const [name, cut] of [
    ["after text", textCut("part one")],
    ["before text", textCut("x").slice(0, 1)],
  ] as const) {
    it(`a cut ${name} in a reply to uploaded files: the next request has the same file ids`, async () => {
      process.env[OPENAI_UPLOAD_THRESHOLD_ENV] = "0"
      const data = Buffer.alloc(2000, 1).toString("base64")
      const toolResult = [
        { type: "text", text: "shot" },
        { type: "image", source: { type: "base64", media_type: "image/png", data } },
      ]
      const r = await both(
        [{ output: [callItem("c1", "a")] }, { closeAfter: [...cut], code: 1006 }],
        ["go"],
        { toolResult, lost: true },
      )
      expect(r.outcomes).toEqual(["completed"])
      expect(r.toolRuns).toEqual(["c1"])
      expect(r.ws.server.messages.map(isDelta)).toEqual([false, true, false])
      expectFull(r, 2)
      for (const n of [1, 2]) {
        const { input } = r.ws.server.messages[n]!.message
        expect(count(input, '"file_id":"file-up1"')).toBe(1)
        expect(count(input, "base64")).toBe(0)
      }
      // The second request uses the same upload.
      expect(r.ws.server.uploads()).toBe(1)
      // The transcript keeps the bytes.
      expect(count(r.history, data)).toBe(1)
    })
  }
})
