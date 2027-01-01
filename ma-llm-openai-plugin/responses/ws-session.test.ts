import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { ProviderAuth } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import { parseSse } from "@minimal-agent/core/plugin-api/utils/sse-parser"

import { clearOpenAIRateLimits, getOpenAIRateLimits } from "../session-info.ts"

import type { OpenAIResponsesInputItem as Item } from "./request-body.ts"
import type { OpenAIResponsesEvent } from "./response-stream.ts"
import {
  bodyOf,
  completed,
  FakeClient,
  isDelta,
  photo,
  rejected,
  type Step,
  said,
  user,
} from "./ws-fake-client.ts"
import {
  _wsStateForTest,
  OPENAI_WEBSOCKET_ENV,
  type SendResponsesInput,
  sendResponses,
  WS_COOLDOWN_MS,
} from "./ws-session.ts"

const URL_API = "https://api.openai.com/v1/responses"

const apiKey = (key: string): ProviderAuth => ({ kind: "api-key", key })

type Options = Omit<Partial<SendResponsesInput>, "ctx"> & {
  ctx?: Partial<SendResponsesInput["ctx"]>
  signal?: AbortSignal
}

let clock = 0

/** Send one turn and read all of its events. */
async function turn(client: FakeClient, input: Item[], options: Options = {}, lost = false) {
  const { ctx, signal, ...more } = options
  const auth = ctx?.auth ?? apiKey("k1")
  const token = auth.kind === "oauth" ? auth.token : auth.kind === "api-key" ? auth.key : "custom"
  const sent = await sendResponses({
    body: bodyOf(input),
    headers: {
      accept: "text/event-stream",
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    url: URL_API,
    ctx: { auth, sessionId: "s1", ...ctx },
    req: { signal },
    networkClient: client,
    now: () => clock,
    ...more,
  })
  const events: OpenAIResponsesEvent[] = []
  if (sent.response.ok) {
    const parsed = parseSse<OpenAIResponsesEvent>(sent.response.body, { signal })
    for await (const event of sent.tap(parsed, () => lost)) events.push(event)
  }
  return { ...sent, events }
}

const A = user("one")
const B = said("two")
const C = user("three")
const answer = { events: completed("resp_a", [B]) }

/** A client with one completed turn. The next turn `[A, B, C]` can be a delta. */
async function warm(): Promise<FakeClient> {
  const client = new FakeClient()
  client.steps.push(answer)
  await turn(client, [A])
  return client
}
let savedEnv: string | undefined
beforeEach(() => {
  savedEnv = process.env[OPENAI_WEBSOCKET_ENV]
  process.env[OPENAI_WEBSOCKET_ENV] = "1"
  clock = 1_000_000
  clearOpenAIRateLimits()
})
afterEach(() => {
  if (savedEnv === undefined) delete process.env[OPENAI_WEBSOCKET_ENV]
  else process.env[OPENAI_WEBSOCKET_ENV] = savedEnv
  clearOpenAIRateLimits()
})

describe("sendResponses: the normal chain", () => {
  it("sends the full body first, then only the new items", async () => {
    const client = await warm()
    await turn(client, [A, B, C])
    expect(client.http).toEqual([])
    expect(client.ws).toEqual([
      { type: "response.create", model: "gpt-6-luna", input: [A], store: false },
      {
        type: "response.create",
        model: "gpt-6-luna",
        input: [C],
        store: false,
        previous_response_id: "resp_a",
      },
    ])
    const [first, second] = client.sent
    expect(first!.webSocket!.expectConnectionId).toBeUndefined()
    expect(second!.webSocket!.expectConnectionId).toBe("c1")
    expect(first!.headers).toEqual({ authorization: "Bearer k1" })
    expect(first!.webSocket!.connectionKey).not.toContain("k1")
    expect(first!.allowFetchFallback).toBe(false)
  })

  it("compares with the full input after a delta", async () => {
    const client = await warm()
    client.steps.push({ events: completed("resp_b", [said("four")]) })
    await turn(client, [A, B, C])
    await turn(client, [A, B, C, said("four"), user("five")])
    expect(client.ws[2]).toMatchObject({ previous_response_id: "resp_b", input: [user("five")] })
    await turn(client, [user("edited"), B, C, said("four"), user("five")])
    expect(isDelta(client.ws[3])).toBe(false)
  })

  it("adds the beta header for OAuth only", async () => {
    const client = new FakeClient()
    await turn(client, [A], { ctx: { auth: { kind: "oauth", token: "t" } } })
    expect(client.sent[0]!.headers!["openai-beta"]).toBe("responses_websockets=2026-02-06")
  })
})

describe("sendResponses: when HTTP is used", () => {
  const cases: Record<string, Options> = {
    "a live fork": { ctx: { fork: true } },
    "a title": { req: { purpose: "title" } },
    "a compaction": { req: { purpose: "compaction" } },
    "the shared id compact-local": { ctx: { sessionId: "compact-local" } },
    "the shared id compact": { ctx: { sessionId: "compact" } },
    "no session id": { ctx: { sessionId: "" } },
    "custom auth": { ctx: { auth: { kind: "custom", headers: {} } } },
    "store true": { body: bodyOf([A, B, C], { store: true }) },
    "stream false": { body: bodyOf([A, B, C], { stream: false }) },
  }
  for (const [name, options] of Object.entries(cases)) {
    it(`${name}, and the live chain stays`, async () => {
      const client = await warm()
      await turn(client, [A, B, C], options)
      expect(client.http).toHaveLength(1)
      await turn(client, [A, B, C])
      expect(isDelta(client.ws[1])).toBe(true)
    })
  }

  it("the switch is off: the request has no new field", async () => {
    delete process.env[OPENAI_WEBSOCKET_ENV]
    const client = new FakeClient()
    await turn(client, [A])
    expect(client.sent).toEqual([
      {
        label: "openai.responses",
        method: "POST",
        url: URL_API,
        headers: {
          accept: "text/event-stream",
          "content-type": "application/json",
          authorization: "Bearer k1",
        },
        body: JSON.stringify(bodyOf([A])),
        signal: undefined,
      },
    ])
  })

  it("the client has no pool", async () => {
    const client = new FakeClient()
    await turn(client, [A], { networkClient: { request: (r) => client.request(r) } })
    expect(client.http).toHaveLength(1)
  })

  it("a busy socket, and the running reply keeps its record", async () => {
    const client = await warm()
    const socket = [...client.sockets.values()][0]!
    socket.busy = true
    await turn(client, [A, B, C])
    expect(client.http).toHaveLength(1)
    expect(client.ws).toHaveLength(1)
    socket.busy = false
    await turn(client, [A, B, C])
    expect(isDelta(client.ws[1])).toBe(true)
  })

  it("forceHttp, and the next WebSocket send is full", async () => {
    const client = await warm()
    await turn(client, [A, B, C], { forceHttp: true })
    await turn(client, [A, B, C])
    expect(client.http).toHaveLength(1)
    expect(client.ws).toHaveLength(2)
    expect(isDelta(client.ws[1])).toBe(false)
  })
})

describe("sendResponses: no shared state", () => {
  it("two sessions, two credentials and two models", async () => {
    const client = await warm()
    await turn(client, [A, B, C], { ctx: { sessionId: "s2" } })
    await turn(client, [A, B, C], { ctx: { sessionId: "s3", auth: apiKey("k2") } })
    await turn(client, [A, B, C], {
      ctx: { sessionId: "s4" },
      body: bodyOf([A, B, C], { model: "gpt-6-astra" }),
    })
    const keys = client.sent.map((request) => request.webSocket!.connectionKey)
    expect(new Set(keys).size).toBe(4)
    expect(client.ws.some(isDelta)).toBe(false)
    // The first session still has its own chain.
    await turn(client, [A, B, C])
    expect(client.ws[4]).toMatchObject({ previous_response_id: "resp_a" })
  })

  it("a new token closes the old socket and sends in full", async () => {
    const client = await warm()
    const oldKey = client.sent[0]!.webSocket!.connectionKey
    await turn(client, [A, B, C], { ctx: { auth: apiKey("k2") } })
    expect(client.closed).toEqual([oldKey])
    expect(isDelta(client.ws[1])).toBe(false)
    expect(client.sent[1]!.webSocket!.connectionKey).not.toBe(oldKey)
  })

  it("a new model in one session sends in full", async () => {
    const client = await warm()
    await turn(client, [A, B, C], { body: bodyOf([A, B, C], { model: "gpt-6-astra" }) })
    expect(isDelta(client.ws[1])).toBe(false)
    // Back to the first model: its old response is not used again.
    await turn(client, [A, B, C])
    expect(isDelta(client.ws[2])).toBe(false)
  })

  it("a socket with a different id has no old record", async () => {
    const client = await warm()
    const [key] = [...client.sockets.keys()]
    client.sockets.set(key!, { connectionId: "other", busy: false })
    await turn(client, [A, B, C])
    expect(isDelta(client.ws[1])).toBe(false)
  })
})

describe("sendResponses: an ending that is not complete makes no record", () => {
  const created = { type: "response.created", response: { id: "resp_x", model: "m" } }
  const endings: Record<string, unknown[]> = {
    failed: [created, { type: "response.failed", response: { error: { code: "server_error" } } }],
    incomplete: [created, { type: "response.incomplete", response: {} }],
    closed: [created],
    "an error": [created, { type: "error", status: 500, error: { code: "server_error" } }],
  }
  for (const [name, events] of Object.entries(endings)) {
    it(name, async () => {
      const client = await warm()
      client.steps.push({ events })
      await turn(client, [A, B, C]).catch(() => {})
      expect(client.http).toEqual([])
      await turn(client, [A, B, C])
      expect(client.ws).toHaveLength(3)
      expect(isDelta(client.ws[1])).toBe(true)
      expect(isDelta(client.ws[2])).toBe(false)
    })
  }

  it("arguments with extreme depth: the tap gives all events and makes no record", async () => {
    const depth = 200_000
    const args = `{"a":${"[".repeat(depth)}${"]".repeat(depth)}}`
    const item = { type: "function_call", call_id: "c1", name: "Read", arguments: args }
    const client = new FakeClient()
    client.steps.push({ events: completed("resp_a", [item]) })
    const { events } = await turn(client, [A])
    expect(events.at(-1)?.type).toBe("response.completed")
    await turn(client, [A, C])
    expect(isDelta(client.ws[1])).toBe(false)
  })

  it("a lost frame, or an item that is missing", async () => {
    const client = new FakeClient()
    client.steps.push(answer)
    await turn(client, [A], {}, true)
    await turn(client, [A, B, C])
    expect(isDelta(client.ws[1])).toBe(false)

    const second = new FakeClient()
    const events = completed("resp_a", [B]).filter(
      (event) => (event as { type: string }).type !== "response.output_item.done",
    )
    second.steps.push({ events })
    await turn(second, [A])
    await turn(second, [A, C])
    expect(isDelta(second.ws[1])).toBe(false)
  })

  it("a missing item, when the server gives an empty output list", async () => {
    const client = new FakeClient()
    client.steps.push({
      events: [
        { type: "response.output_item.added", output_index: 0, item: B },
        { type: "response.completed", response: { id: "resp_a", output: [] } },
      ],
    })
    await turn(client, [A])
    await turn(client, [A, C])
    expect(isDelta(client.ws[1])).toBe(false)
  })

  it("two closes in a reply start the cooldown", async () => {
    const client = new FakeClient()
    for (let n = 0; n < 2; n++) {
      client.steps.push({ events: [created] })
      await turn(client, [A])
    }
    await turn(client, [A])
    expect(client.ws).toHaveLength(2)
    expect(client.http).toHaveLength(1)
  })

  it("a new token during a reply: no record, and the old socket closes at the end", async () => {
    const client = new FakeClient()
    client.steps.push({ ...answer, hold: true })
    const sent = await sendResponses({
      body: bodyOf([A]),
      headers: { authorization: "Bearer k1" },
      url: URL_API,
      ctx: { auth: apiKey("k1"), sessionId: "s1" },
      req: {},
      networkClient: client,
      now: () => clock,
    })
    const oldKey = client.sent[0]!.webSocket!.connectionKey
    await turn(client, [A], { ctx: { auth: apiKey("k2") } })
    expect(client.closed).toEqual([])
    const parsed = parseSse<OpenAIResponsesEvent>(sent.response.body)
    for await (const _event of sent.tap(parsed, () => false)) void _event
    expect(client.closed).toEqual([oldKey])
  })

  it("an abort by the user before the first event: no HTTP send and no cooldown", async () => {
    const client = await warm()
    client.steps.push({ hang: true })
    const abort = new AbortController()
    const running = turn(client, [A, B, C], { signal: abort.signal })
    abort.abort()
    await expect(running).rejects.toThrow()
    expect(client.http).toEqual([])
    await turn(client, [A, B, C])
    expect(client.ws).toHaveLength(3)
    expect(isDelta(client.ws[2])).toBe(false)
  })

  it("an abort of the turn: no HTTP send", async () => {
    const client = await warm()
    client.steps.push({ fail: "ws_closed_before_event" })
    const turnSignal = AbortSignal.abort()
    await expect(turn(client, [A, B, C], { ctx: { turnSignal } })).rejects.toThrow("ws_closed")
    expect(client.http).toEqual([])
  })

  it("a reply that ends after an abort, or with incomplete, is not a failure", async () => {
    const client = new FakeClient()
    const abort = new AbortController()
    for (let n = 0; n < 2; n++) {
      client.steps.push({ events: [created, { type: "response.incomplete", response: {} }] })
      await turn(client, [A])
    }
    for (let n = 0; n < 2; n++) {
      client.steps.push({ events: [created] })
      const sent = await sendResponses({
        body: bodyOf([A]),
        headers: { authorization: "Bearer k1" },
        url: URL_API,
        ctx: { auth: apiKey("k1"), sessionId: "s1" },
        req: { signal: abort.signal },
        networkClient: client,
        now: () => clock,
      })
      abort.abort()
      // The transport can end the body before the parser sees the abort.
      const none = (async function* (): AsyncGenerator<OpenAIResponsesEvent> {})()
      for await (const _event of sent.tap(none, () => false)) void _event
    }
    await turn(client, [A])
    expect(client.ws).toHaveLength(5)
    expect(client.http).toEqual([])
  })

  it("an item that only response.completed lists", async () => {
    const client = new FakeClient()
    const events = completed("resp_a", [B])
    events[events.length - 1] = {
      type: "response.completed",
      response: { id: "resp_a", output: [B, said("more")] },
    }
    client.steps.push({ events })
    await turn(client, [A])
    await turn(client, [A, B, C])
    expect(isDelta(client.ws[1])).toBe(false)
  })

  it("an abort in the stream", async () => {
    const client = await warm()
    const sent = await sendResponses({
      body: bodyOf([A, B, C]),
      headers: { authorization: "Bearer k1" },
      url: URL_API,
      ctx: { auth: apiKey("k1"), sessionId: "s1" },
      req: {},
      networkClient: client,
      now: () => clock,
    })
    const parsed = parseSse<OpenAIResponsesEvent>(sent.response.body)
    for await (const _event of sent.tap(parsed, () => false)) break
    await turn(client, [A, B, C])
    expect(isDelta(client.ws[2])).toBe(false)
  })

  it("a late reply cannot replace the record of a newer send", async () => {
    const client = new FakeClient()
    client.steps.push(answer)
    const sent = await sendResponses({
      body: bodyOf([A]),
      headers: { authorization: "Bearer k1" },
      url: URL_API,
      ctx: { auth: apiKey("k1"), sessionId: "s1" },
      req: {},
      networkClient: client,
      now: () => clock,
    })
    client.steps.push({ events: [{ type: "response.created", response: {} }] })
    await turn(client, [A])
    const parsed = parseSse<OpenAIResponsesEvent>(sent.response.body)
    for await (const _event of sent.tap(parsed, () => false)) void _event
    expect(_wsStateForTest(client.webSockets).sessions.values().next().value?.record).toBe(
      undefined,
    )
  })
})

describe("sendResponses: errors before the first event", () => {
  /** Run a delta that fails with `step`. */
  async function failedDelta(step: Step, input: Item[] = [A, B, C]) {
    const client = await warm()
    client.steps.push(step)
    const result = await turn(client, input)
    expect(isDelta(client.ws[1])).toBe(true)
    return { client, ...result }
  }
  /** Did the next turn use the WebSocket? */
  async function nextIsWs(client: FakeClient): Promise<boolean> {
    const before = client.ws.length
    await turn(client, [A, B, C])
    return client.ws.length > before
  }

  const fullByHttp: Record<string, Step> = {
    previous_response_not_found: rejected(400, { code: "previous_response_not_found" }),
    "the ChatGPT text with no code": rejected(400, { message: "Invalid `previous_response_id`." }),
    "a context that is too large": rejected(400, { code: "context_length_exceeded" }),
    websocket_connection_limit_reached: rejected(400, {
      code: "websocket_connection_limit_reached",
    }),
    "previous_response_not_found with no status": {
      events: [{ type: "error", code: "previous_response_not_found", message: "m" }],
    },
    "websocket_connection_limit_reached with no status": {
      events: [{ type: "error", error: { code: "websocket_connection_limit_reached" } }],
    },
    "the connection limit with status 500": rejected(500, {
      code: "websocket_connection_limit_reached",
    }),
    "a 404 with no file of this request": rejected(404, { message: "Files [file-z] not found" }),
    "a busy socket": { fail: "ws_busy" },
    "a socket that is gone": { fail: "ws_connection_gone" },
  }
  for (const [name, step] of Object.entries(fullByHttp)) {
    it(`${name}: the full body by HTTP, and no failure count`, async () => {
      const { client, response } = await failedDelta(step)
      expect(response.status).toBe(200)
      expect(client.http).toHaveLength(1)
      expect(client.http[0]!.body).toBe(JSON.stringify(bodyOf([A, B, C])))
      const [session] = _wsStateForTest(client.webSockets).sessions.values()
      expect(session).toMatchObject({ failures: 0, cooldownUntil: 0 })
      expect(await nextIsWs(client)).toBe(true)
      expect(isDelta(client.ws[2])).toBe(false)
    })
  }

  it("a missing file of a continuation goes to the inline retry of the adapter", async () => {
    const error = { message: "Files [file-1] were not found" }
    const { client, response } = await failedDelta(rejected(404, error), [A, B, photo("file-1")])
    expect(client.http).toEqual([])
    expect(response.status).toBe(404)
    // The adapter reads the body, so it must still be there.
    expect(await response.text()).toContain("file-1")
  })

  it("a 401: no HTTP send, because core refreshes the credential", async () => {
    const { client, response } = await failedDelta(rejected(401, { code: "invalid_api_key" }))
    expect(response.status).toBe(401)
    expect(client.http).toEqual([])
  })

  it("a quota error with status_code: no HTTP send, and the quota is stored", async () => {
    const { client, response } = await failedDelta({
      events: [
        {
          type: "error",
          error: { type: "usage_limit_reached", message: "limit" },
          status_code: 429,
          headers: { "X-Codex-Primary-Used-Percent": "100" },
        },
      ],
    })
    expect(client.http).toEqual([])
    expect(response.status).toBe(429)
    expect(getOpenAIRateLimits()?.rateLimits.get("x-codex-primary-used-percent")).toBe("100")
  })

  it("a 5xx: no HTTP send. The second one starts the cooldown", async () => {
    const { client, response } = await failedDelta(rejected(503))
    expect(response.status).toBe(503)
    client.steps.push(rejected(503))
    expect(await nextIsWs(client)).toBe(true)
    expect(client.http).toEqual([])
    expect(await nextIsWs(client)).toBe(false)
  })

  it("a 400 on a full send stays a 400", async () => {
    const client = new FakeClient()
    client.steps.push(rejected(400))
    const { response } = await turn(client, [A])
    expect(response.status).toBe(400)
    expect(client.http).toEqual([])
  })

  it("a refused handshake: 401 to the caller, others by HTTP with a cooldown", async () => {
    const first = new FakeClient()
    first.steps.push({ refuse: 401 })
    expect((await turn(first, [A])).response.status).toBe(401)
    expect(first.http).toEqual([])

    for (const status of [403, 429, 503]) {
      const client = new FakeClient()
      client.steps.push({ refuse: status })
      expect((await turn(client, [A])).response.status).toBe(200)
      expect(client.http).toHaveLength(1)
      expect(await nextIsWs(client)).toBe(false)
      clock += WS_COOLDOWN_MS
      expect(await nextIsWs(client)).toBe(true)
    }
  })

  it("a 426 stops the WebSocket for this URL, for all sessions", async () => {
    const client = new FakeClient()
    client.steps.push({ refuse: 426 })
    await turn(client, [A])
    clock += 10 * WS_COOLDOWN_MS
    await turn(client, [A], { ctx: { sessionId: "s2" } })
    expect(client.ws).toHaveLength(1)
    expect(client.http).toHaveLength(2)
  })

  it("no connection: a cooldown. A close: a cooldown after 2 in sequence", async () => {
    for (const code of ["ws_connect_failed", "ws_connect_timeout"]) {
      const { client, response } = await failedDelta({ fail: code })
      expect(response.status).toBe(200)
      expect(await nextIsWs(client)).toBe(false)
    }
    const { client } = await failedDelta({ fail: "ws_closed_before_event" })
    // A completed reply sets the count to 0.
    expect(await nextIsWs(client)).toBe(true)
    client.steps.push({ fail: "ws_closed_before_event" })
    expect(await nextIsWs(client)).toBe(true)
    client.steps.push({ fail: "ws_closed_before_event" })
    expect(await nextIsWs(client)).toBe(true)
    expect(await nextIsWs(client)).toBe(false)
  })

  it("a watchdog stall: no HTTP send now, and the next attempt uses HTTP", async () => {
    const client = new FakeClient()
    client.steps.push({ hang: true })
    const abort = new AbortController()
    const running = turn(client, [A], { signal: abort.signal })
    abort.abort(Object.assign(new Error("stall"), { kind: "time_limit" }))
    await expect(running).rejects.toThrow("stall")
    expect(client.http).toEqual([])
    expect(await nextIsWs(client)).toBe(false)
  })
})

describe("sendResponses: errors after the first event", () => {
  const created = { type: "response.created", response: { id: "resp_x", model: "m" } }
  async function late(event: unknown, client: FakeClient, input: Item[]) {
    client.steps.push({ events: [created, event] })
    const error: unknown = await turn(client, input).then(
      () => undefined,
      (thrown: unknown) => thrown,
    )
    expect(client.http).toEqual([])
    return error
  }

  it("gives the class of the status", async () => {
    const quota = { type: "error", status_code: 429, headers: { "retry-after": "7" } }
    expect(await late(quota, new FakeClient(), [A])).toMatchObject({
      errorClass: "transient",
      streamErrorType: "rate_limit_error",
      retryAfterMs: 7000,
    })
    const bad = { type: "error", status: 400, error: { message: "bad" } }
    expect(await late(bad, new FakeClient(), [A])).toMatchObject({ errorClass: "permanent" })
  })

  it("is not permanent on a delta, because a full request can succeed", async () => {
    const events = [
      { type: "error", status: 400, error: { code: "previous_response_not_found" } },
      { type: "response.failed", response: { error: { code: "invalid_prompt" } } },
    ]
    for (const event of events) {
      const client = await warm()
      expect(await late(event, client, [A, B, C])).toMatchObject({ errorClass: "transient" })
      await turn(client, [A, B, C])
      expect(isDelta(client.ws[2])).toBe(false)
    }
  })

  it("keeps a billing error permanent, also on a delta", async () => {
    const event = { type: "error", status: 429, error: { code: "insufficient_quota" } }
    expect(await late(event, await warm(), [A, B, C])).toMatchObject({ errorClass: "permanent" })
  })

  it("reads the type of an error with a status and no code, as the HTTP path does", async () => {
    const event = { type: "error", status: 429, error: { type: "insufficient_quota" } }
    expect(await late(event, new FakeClient(), [A])).toMatchObject({ errorClass: "permanent" })
  })

  it("lets core try again after the connection limit, also on a full send", async () => {
    for (const status of [400, 500, undefined]) {
      const code = "websocket_connection_limit_reached"
      const event = { type: "error", status, error: { type: "invalid_request_error", code } }
      const client = new FakeClient()
      expect(await late(event, client, [A])).toMatchObject({ errorClass: "transient" })
      const [session] = _wsStateForTest(client.webSockets).sessions.values()
      expect(session).toMatchObject({ failures: 0, cooldownUntil: 0 })
    }
  })

  it("has a short error text with no copy of the request", async () => {
    const error = { code: "invalid_prompt", message: "m".repeat(5000) }
    const response = { instructions: "SECRET 401", error }
    const thrown = await late({ type: "response.failed", response }, await warm(), [A, B, C])
    expect(thrown).toMatchObject({ skipAuthRefresh: true })
    const { message } = thrown as Error
    expect(message).toStartWith("OpenAI Responses API response.failed: invalid_prompt: mmm")
    expect(message).not.toContain("SECRET")
    expect(message.length).toBeLessThan(400)
  })

  it("starts the cooldown after 2 late server errors, with or without a status", async () => {
    const failed = { type: "response.failed", response: { error: { code: "server_error" } } }
    for (const event of [{ type: "error", status: 500 }, failed]) {
      const client = new FakeClient()
      await late(event, client, [A])
      await late(event, client, [A])
      await turn(client, [A])
      expect(client.ws).toHaveLength(2)
      expect(client.http).toHaveLength(1)
    }
  })

  it("does not count a permanent error or a rate limit as a failure", async () => {
    for (const code of ["invalid_prompt", "rate_limit_exceeded"]) {
      const client = new FakeClient()
      for (let n = 0; n < 3; n++) {
        await late({ type: "response.failed", response: { error: { code } } }, client, [A])
      }
      expect(client.ws).toHaveLength(3)
    }
  })

  it("stores the quota headers of a late error", async () => {
    const headers = { "x-codex-primary-used-percent": "99" }
    await late({ type: "error", status: 429, headers }, new FakeClient(), [A])
    expect(getOpenAIRateLimits()?.rateLimits.get("x-codex-primary-used-percent")).toBe("99")
  })

  it("gives response.failed of a full send to the translator", async () => {
    const event = { type: "response.failed", response: { error: { code: "invalid_prompt" } } }
    expect(await late(event, new FakeClient(), [A])).toBeUndefined()
  })
})

describe("sendResponses: a late frame of the reply before", () => {
  const lateItem = { type: "response.output_item.done", output_index: 0, item: said("LATE") }
  const quota = { type: "codex.rate_limits", rate_limits: { primary: { used_percent: 42 } } }

  const failed = (id?: string) => ({
    type: "response.failed",
    response: { id, error: { code: "invalid_prompt" } },
  })

  const notStarted: Record<string, unknown[]> = {
    "an item": [lateItem, ...completed("resp_b", [])],
    "the old terminal event": [{ type: "response.completed", response: { id: "resp_a" } }],
    "an old response.created": completed("resp_a", []),
    "a reply with no response.created": completed("resp_b", []).slice(1),
    "a quota event, then an item": [quota, lateItem],
    "metadata, then an item": [{ type: "codex.response.metadata" }, lateItem],
    "an unknown event": [{ type: "codex.future" }, ...completed("resp_b", [])],
    "response.failed of the old reply": [failed("resp_a")],
    "response.failed with no id": [failed(undefined)],
  }
  for (const [name, events] of Object.entries(notStarted)) {
    it(`${name} before the new reply: the full body by HTTP and a cooldown`, async () => {
      const client = await warm()
      client.steps.push({ events })
      const { response } = await turn(client, [A, B, C])
      expect(response.status).toBe(200)
      expect(client.http).toHaveLength(1)
      expect(client.http[0]!.body).toBe(JSON.stringify(bodyOf([A, B, C])))
      await turn(client, [A, B, C])
      expect(client.ws).toHaveLength(2)
      expect(client.http).toHaveLength(2)
    })
  }

  it("the old terminal event in the new reply: the reply is cut, with no record", async () => {
    const client = await warm()
    const [created, ...rest] = completed("resp_b", [said("new")])
    const old = { type: "response.completed", response: { id: "resp_a" } }
    client.steps.push({ events: [created, rest[0], old] })
    const { events } = await turn(client, [A, B, C])
    expect(events.map((event) => event.type)).toEqual([
      "response.created",
      "response.output_item.added",
    ])
    expect(client.sockets.size).toBe(0)
    await turn(client, [A, B, C])
    expect(client.http).toHaveLength(1)
  })

  it("a quota event and a keepalive before the new reply are correct", async () => {
    const client = await warm()
    client.steps.push({ events: [quota, { type: "keepalive" }, ...completed("resp_b", [])] })
    const { events } = await turn(client, [A, B, C])
    expect(events).toHaveLength(4)
    expect(client.http).toEqual([])
  })

  for (const type of [
    "codex.response.metadata",
    "response.metadata",
    "responsesapi.websocket_timing",
  ]) {
    it(`${type} before the new reply keeps the delta on the WebSocket`, async () => {
      const client = await warm()
      const metadata = { type, headers: { "openai-model": "m" } }
      client.steps.push({ events: [metadata, ...completed("resp_b", [said("four")])] })
      const { events } = await turn(client, [A, B, C])
      expect(events.at(-1)?.type).toBe("response.completed")
      await turn(client, [A, B, C, said("four"), user("five")])
      expect(client.ws.map(isDelta)).toEqual([false, true, true])
      expect(client.http).toEqual([])
      const [session] = _wsStateForTest(client.webSockets).sessions.values()
      expect(session).toMatchObject({ failures: 0, cooldownUntil: 0 })
    })
  }

  it("response.failed of the new reply can come first: no HTTP send and no cooldown", async () => {
    const client = await warm()
    client.steps.push({ events: [failed("resp_b")] })
    await expect(turn(client, [A, B, C])).rejects.toMatchObject({ errorClass: "transient" })
    expect(client.http).toEqual([])
    await turn(client, [A, B, C])
    expect(client.ws.map(isDelta)).toEqual([false, true, false])
  })

  it("a new socket has no reply before, so its first event can be different", async () => {
    const client = new FakeClient()
    client.steps.push({ events: completed("resp_a", []).slice(1) })
    await turn(client, [A])
    expect(client.http).toEqual([])
  })
})

describe("sendResponses: quota events and memory", () => {
  it("stores the quota of a codex.rate_limits event", async () => {
    const client = new FakeClient()
    const quota = { type: "codex.rate_limits", rate_limits: { primary: { used_percent: 42 } } }
    client.steps.push({ events: [quota, ...completed("resp_a", [B])] })
    await turn(client, [A])
    expect(getOpenAIRateLimits()?.rateLimits.get("x-codex-primary-used-percent")).toBe("42")
  })

  it("releases the records of sessions with no socket", async () => {
    const client = new FakeClient()
    const state = _wsStateForTest(client.webSockets)
    for (let n = 0; n < 200; n++) {
      client.steps.push(answer)
      await turn(client, [A], { ctx: { sessionId: `s${n}` } })
      // Core closes the idle socket.
      client.sockets.clear()
    }
    expect([...state.sessions.values()].filter((session) => session.record)).toHaveLength(1)
    clock += WS_COOLDOWN_MS
    state.sweep(clock)
    expect(state.sessions.size).toBe(0)
  })

  it("keeps an idle session while its socket is open", async () => {
    const client = await warm()
    clock += 2 * WS_COOLDOWN_MS
    await turn(client, [A, B, C])
    expect(isDelta(client.ws[1])).toBe(true)
  })
})
