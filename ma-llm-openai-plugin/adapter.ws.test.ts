/**
 * The WebSocket path through the full `openaiAdapter.run()`, with the real
 * transport of core and a local server.
 *
 * The server acts like OpenAI with `store: false`: each socket keeps only its
 * latest response, and an error removes it. For each turn the server rebuilds
 * the context. A test then compares that context with the HTTP body of the same
 * turn, because an incorrect context gives no error.
 *
 * @module llm-openai/adapter.ws.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { createDefaultNetworkClient } from "@minimal-agent/core/host/network"
import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type {
  CanonicalBlock,
  CanonicalMessage,
} from "@minimal-agent/core/plugin-api/llm/canonical-messages"
import type { ProviderAuth } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type { NetworkClient } from "@minimal-agent/core/plugin-api/net/types"

import { createDiagnostics } from "../node_modules/@minimal-agent/core/src/diagnostics/hub.ts"
import { assembleStreamedResponse } from "../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"
import { withAuthRefresh } from "../node_modules/@minimal-agent/core/src/llm/transport/auth-refresh.ts"
import { classifyError } from "../node_modules/@minimal-agent/core/src/llm/transport/retry-policy.ts"

import { openaiAdapter } from "./adapter.ts"
import type { CanonicalRequest } from "./lib/canonical-request.ts"
import { _resetMediaUploadCacheForTest, OPENAI_UPLOAD_THRESHOLD_ENV } from "./media-upload.ts"
import { resolveModel } from "./openai.test-helpers.ts"
import { OPENAI_WEBSOCKET_ENV } from "./responses/ws-session.ts"
import {
  type Action,
  callItem,
  failure,
  type Json,
  MARKER,
  REASONING,
  replyEvents,
  sayItem,
  startServer,
  visible,
} from "./responses/ws-test-server.ts"
import { OPENAI_BASE_URL } from "./wire-constants.ts"

// ---------------------------------------------------------------------------
// Client and conversation
// ---------------------------------------------------------------------------

const SCHEMA = {
  type: "object",
  properties: { path: { type: "string" }, limit: { type: "integer" } },
  required: ["path"],
  additionalProperties: false,
}
const API_KEY: ProviderAuth = { kind: "api-key", key: "sk-test" }
const MODEL = "gpt-5.4-nano"

let web: ReturnType<typeof startServer>
let core: ReturnType<typeof createDefaultNetworkClient>
let savedEnv: Record<string, string | undefined>
const ENV = [OPENAI_WEBSOCKET_ENV, OPENAI_UPLOAD_THRESHOLD_ENV]

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV.map((name) => [name, process.env[name]]))
  process.env[OPENAI_WEBSOCKET_ENV] = "1"
  delete process.env[OPENAI_UPLOAD_THRESHOLD_ENV]
  _resetMediaUploadCacheForTest()
  web = startServer()
  core = createDefaultNetworkClient()
})
afterEach(async () => {
  for (const name of ENV) {
    if (savedEnv[name] === undefined) delete process.env[name]
    else process.env[name] = savedEnv[name]
  }
  await core.close()
  await web.server.stop(true)
})

/** The core client, but the public OpenAI host goes to the local server. */
function localClient(): NetworkClient {
  return {
    webSockets: core.webSockets,
    request: (input) =>
      core.request({ ...input, url: input.url.replace(OPENAI_BASE_URL, web.origin) }),
  }
}

interface RunOptions {
  auth?: ProviderAuth
  sessionId?: string
  signal?: AbortSignal
  purpose?: CanonicalRequest["purpose"]
  client?: NetworkClient
  onEvent?: (event: CanonicalEvent) => void
}

/** One conversation, with the history that core would keep. */
function conversation(options: RunOptions = {}) {
  const messages: CanonicalMessage[] = []
  const plans: string[] = []
  const requestOf = (signal?: AbortSignal): CanonicalRequest => ({
    modelId: MODEL,
    system: [{ type: "text", text: "Be short." }],
    tools: [{ name: "Read", description: "Read a file", inputSchema: SCHEMA }],
    messages: structuredClone(messages),
    signal,
  })
  const debug = {
    header: () => {},
    headers: () => {},
    body: () => {},
    kv: (key: string, value: string) => {
      if (key === "transport") plans.push(value)
    },
  }

  /** Send the history through the adapter and the real assembler of core. */
  async function send(more: RunOptions = {}) {
    const all = { ...options, ...more }
    const { auth = API_KEY, sessionId = "s1", signal, purpose, client, onEvent } = all
    const ctx = { auth, sessionId, networkClient: client ?? localClient(), debug }
    const events = openaiAdapter.run(
      { ...requestOf(signal), ...(purpose ? { purpose } : {}) },
      resolveModel(MODEL),
      ctx,
    )
    const seen = (async function* () {
      for await (const event of events) {
        onEvent?.(event)
        yield event
      }
    })()
    const assembled = assembleStreamedResponse(seen)
    let step = await assembled.next()
    while (!step.done) step = await assembled.next()
    const response = step.value
    messages.push({
      role: "assistant",
      content: response.blocks as unknown as CanonicalBlock[],
      ...(response.providerMessageId ? { providerMessageId: response.providerMessageId } : {}),
    } as CanonicalMessage)
    return response
  }

  /** The HTTP body of the present history, from a run with the switch off. */
  async function httpBody(): Promise<Json> {
    const saved = process.env[OPENAI_WEBSOCKET_ENV]
    delete process.env[OPENAI_WEBSOCKET_ENV]
    let body: Json | undefined
    const client: NetworkClient = {
      request: async (input) => {
        if (input.url.endsWith("/files")) return localClient().request(input)
        body = JSON.parse(input.body as string) as Json
        throw new Error("captured")
      },
    }
    const { auth = API_KEY, sessionId = "s1" } = options
    const ctx = { auth, sessionId, networkClient: client }
    try {
      for await (const _event of openaiAdapter.run(requestOf(), resolveModel(MODEL), ctx)) {
        // No event comes: the client throws.
      }
    } catch (error) {
      if ((error as Error).message !== "captured") throw error
    } finally {
      if (saved !== undefined) process.env[OPENAI_WEBSOCKET_ENV] = saved
    }
    return body!
  }

  const user = (...content: CanonicalBlock[]) => messages.push({ role: "user", content })
  return {
    messages,
    plans,
    send,
    httpBody,
    say: (text: string) => user({ type: "text", text }),
    user,
    result: (id: string, ...content: CanonicalBlock[]) =>
      user({
        type: "tool_result",
        toolUseId: id,
        content: content.length ? content : [{ type: "text", text: `content of ${id}` }],
      } as CanonicalBlock),
  }
}

const isDelta = (entry: { message: Json }) => entry.message.previous_response_id !== undefined
const image = (bytes: number, seed: number): CanonicalBlock => ({
  type: "image",
  source: {
    kind: "base64",
    mediaType: "image/png",
    data: Buffer.alloc(bytes, seed).toString("base64"),
  },
})

// A standalone clone has the pinned core. If that core has no pool, skip.
const hasPool = createDefaultNetworkClient().webSockets !== undefined

describe.skipIf(!hasPool)("adapter run(): WebSocket", () => {
  it("runs a tool loop with deltas, and the server has the context of HTTP", async () => {
    web.actions.push(
      { output: [REASONING, callItem("c1", "a")] },
      { output: [REASONING, sayItem("next"), callItem("c2", "b"), callItem("c3", "c")] },
      { output: [sayItem(`done${MARKER}`)] },
      { output: [sayItem("bye")] },
    )
    const talk = conversation()
    const check = async () => {
      const body = await talk.httpBody()
      const response = await talk.send()
      const { context, message } = web.messages.at(-1)!
      expect(visible(context)).toEqual(visible(body.input as Json[]))
      // Each property of the HTTP body goes with a delta too.
      const { input: _input, stream: _stream, ...props } = body
      expect(message).toMatchObject(props)
      expect(message).not.toHaveProperty("stream")
      return response
    }
    talk.say("read a")
    expect((await check()).blocks).toMatchObject([{ type: "tool_use", input: { path: "a" } }])
    talk.result("c1")
    await check()
    talk.user(
      ...(["c2", "c3"].map((toolUseId) => ({
        type: "tool_result",
        toolUseId,
        content: [{ type: "text", text: "x" }],
      })) as CanonicalBlock[]),
    )
    expect((await check()).text).toBe("done")
    talk.say("thanks")
    await check()

    expect(web.posts).toEqual([])
    expect(web.handshakes).toHaveLength(1)
    expect(web.messages.map(isDelta)).toEqual([false, true, true, true])
    expect(web.messages.map(({ message }) => (message.input as Json[]).length)).toEqual([
      1, 1, 2, 1,
    ])
    expect(talk.plans[0]).toBe("ws full (no record)")
    expect(talk.plans[1]).toBe("ws delta (1 of 3 items)")
  })

  it("sends in full after an edit of the history", async () => {
    const talk = conversation()
    talk.say("one")
    await talk.send()
    talk.say("two")
    await talk.send()
    talk.messages.splice(0, 1, { role: "user", content: [{ type: "text", text: "summary" }] })
    talk.say("three")
    await talk.send()
    expect(web.messages.map(isDelta)).toEqual([false, true, false])
  })

  it("changes base64 to file_id in a session: full one time, then deltas", async () => {
    const talk = conversation()
    const MB = 1024 * 1024
    // 3 MB in total stays inline. 5 MB starts the upload of the two images.
    talk.user(image(3 * MB, 1), { type: "text", text: "look" })
    web.actions.push({ output: [callItem("c1", "a")] }, { output: [callItem("c2", "b")] })
    await talk.send()
    talk.result("c1", { type: "text", text: "shot" }, image(2 * MB, 2))
    const body = await talk.httpBody()
    await talk.send()
    expect(visible(web.messages[1]!.context)).toEqual(visible(body.input as Json[]))
    talk.result("c2")
    await talk.send()
    talk.say("go on")
    await talk.send()
    expect(web.uploads()).toBe(2)
    expect(web.messages.map(isDelta)).toEqual([false, false, true, true])
    expect(talk.plans[1]).toBe("ws full (old input changed)")
    expect(JSON.stringify(web.messages[1]!.message)).toContain('"file_id":"file-up1"')
    expect(web.posts).toEqual([])
  })

  it("sends the inline retry after a missing file by HTTP", async () => {
    process.env[OPENAI_UPLOAD_THRESHOLD_ENV] = "0"
    const talk = conversation()
    talk.say("hello")
    await talk.send()
    talk.user(image(2000, 1))
    web.actions.push({
      error: {
        status: 404,
        error: {
          type: "invalid_request_error",
          code: null,
          message: "Files [file-up1] were not found",
        },
      },
    })
    expect((await talk.send()).text).toBe("ok")
    expect(web.messages).toHaveLength(2)
    expect(isDelta(web.messages[1]!)).toBe(true)
    expect(web.posts).toHaveLength(1)
    const sent = JSON.stringify(web.posts[0]!.body)
    expect(sent).toContain("data:image/png;base64,")
    expect(sent).toContain("hello")
    expect(talk.plans.at(-1)).toBe("http (forced)")
    talk.say("more")
    await talk.send()
    expect(isDelta(web.messages[2]!)).toBe(false)
  })

  it("uses HTTP after a refused handshake with 426 and 429", async () => {
    for (const status of [426, 429]) {
      web.refusals.push(status)
      const talk = conversation({ sessionId: `refused-${status}`, client: localClient() })
      talk.say("one")
      expect((await talk.send()).text).toBe("ok")
      talk.say("two")
      await talk.send()
      expect(talk.plans).toEqual([
        "ws full (no record)",
        `http (handshake ${status})`,
        status === 426 ? "http (upgrade refused before)" : "http (cooldown)",
      ])
      // The 426 is for the full process. Use a new pool for the next status.
      await core.close()
      core = createDefaultNetworkClient()
    }
    expect(web.handshakes).toHaveLength(2)
    expect(web.posts).toHaveLength(4)
    expect(web.posts[0]!.body.input).toHaveLength(1)
  })

  it("gives a refused 401 to core, and a new token opens a new socket", async () => {
    const auth = { kind: "oauth" as const, token: "old", baseUrl: `${web.origin}/codex` }
    const talk = conversation({ auth })
    web.refusals.push(401)
    talk.say("one")
    const error = await failure(talk.send())
    expect(error.message).toBe('OpenAI Responses API 401: {"error":{"message":"refused"}}')
    expect(classifyError(error)).toMatchObject({
      errorClass: "recoverable",
      recovery: "refresh_credential",
    })
    expect(web.posts).toEqual([])
    // Core changes the token in place.
    auth.token = "new"
    await talk.send()
    expect(web.handshakes.map((headers) => headers.get("authorization"))).toEqual([
      "Bearer old",
      "Bearer new",
    ])
  })

  it("sends by HTTP when the socket closes before the first event", async () => {
    const talk = conversation()
    talk.say("one")
    await talk.send()
    talk.say("two")
    web.actions.push({ closeBefore: true })
    expect((await talk.send()).text).toBe("ok")
    expect(talk.plans.at(-1)).toBe("http (ws_closed_before_event)")
    expect(web.posts[0]!.body.input).toHaveLength(3)
  })

  it("keeps the text when the socket closes after the first event", async () => {
    const talk = conversation()
    talk.say("one")
    const partial = replyEvents("resp_x", [sayItem("part")]).slice(0, 4)
    web.actions.push({ closeAfter: partial })
    const response = await talk.send()
    expect(response.text).toBe("part")
    expect(response.stopDetails?.type).toBe("stream_closed_without_terminal")
    talk.say("two")
    await talk.send()
    // No second request for the first turn, and no record from it.
    expect(web.posts).toEqual([])
    expect(web.messages.map(isDelta)).toEqual([false, false])
  })

  it("stops at a user abort, closes the socket, and then sends in full", async () => {
    const talk = conversation()
    talk.say("one")
    await talk.send()
    talk.say("two")
    web.actions.push({ hang: replyEvents("resp_x", [sayItem("part")]).slice(0, 4) })
    const abort = new AbortController()
    const run = talk.send({
      signal: abort.signal,
      onEvent: (event) => {
        if (event.type === "text_delta") abort.abort()
      },
    })
    expect((await failure(run)).name).toBe("AbortError")
    while (web.closed() === 0) await Bun.sleep(5)
    await talk.send()
    expect(web.posts).toEqual([])
    expect(web.messages.map(isDelta)).toEqual([false, true, false])
  })

  it("keeps two sessions apart when they run at the same time", async () => {
    const run = async (sessionId: string) => {
      const talk = conversation({ sessionId })
      for (let n = 0; n < 4; n++) {
        talk.say(`${sessionId} turn ${n}`)
        await talk.send()
      }
    }
    await Promise.all([run("alpha"), run("beta")])
    expect(web.handshakes).toHaveLength(2)
    expect(web.posts).toEqual([])
    expect(web.messages.filter(isDelta)).toHaveLength(6)
    for (const { context } of web.messages) {
      const text = JSON.stringify(context)
      expect(text.includes("alpha") && text.includes("beta")).toBe(false)
    }
  })

  it("sends the API key headers and the OAuth headers in the handshake", async () => {
    const talk = conversation()
    talk.say("one")
    await talk.send()
    const oauth = conversation({
      auth: {
        kind: "oauth",
        token: "AT",
        baseUrl: `${web.origin}/codex`,
        headers: { "ChatGPT-Account-ID": "acct-1" },
      },
      sessionId: "s-oauth",
    })
    oauth.say("one")
    await oauth.send()
    oauth.say("two")
    await oauth.send()
    const [key, login] = web.handshakes
    expect(key!.get("authorization")).toBe("Bearer sk-test")
    expect(key!.get("openai-beta")).toBeNull()
    expect(Object.fromEntries(login!)).toMatchObject({
      authorization: "Bearer AT",
      "chatgpt-account-id": "acct-1",
      "openai-beta": "responses_websockets=2026-02-06",
      "session-id": "s-oauth",
      "thread-id": "s-oauth",
    })
    for (const headers of [key!, login!]) {
      expect(headers.get("accept")).not.toBe("text/event-stream")
      expect(headers.get("content-type")).toBeNull()
    }
    expect(web.messages.map(isDelta)).toEqual([false, false, true])
    // The guide says that an API key does not send `stream`. Codex sends it with a login.
    expect(web.messages.map(({ message }) => message.stream)).toEqual([undefined, true, true])
    // The instructions are the developer item for OAuth, so the chain holds them.
    expect(web.messages[2]!.context[0]).toMatchObject({ role: "developer" })
  })

  it("gives core the same text and class as HTTP for an error", async () => {
    const error = { type: "usage_limit_reached", message: "The usage limit has been reached" }
    const wire = { status: 429, error }
    const errors: Array<Error & Json> = []
    for (const on of ["1", "0"]) {
      process.env[OPENAI_WEBSOCKET_ENV] = on
      const talk = conversation({ sessionId: `error-${on}` })
      talk.say("one")
      web.actions.push({ error: wire })
      errors.push(await failure(talk.send()))
    }
    const [ws, http] = errors
    expect(web.messages).toHaveLength(1)
    expect(web.posts).toHaveLength(1)
    expect(http!.message).toBe(`OpenAI Responses API 429: ${JSON.stringify(wire)}`)
    expect(ws!.message).toBe(
      `OpenAI Responses API 429: ${JSON.stringify({ type: "error", ...wire })}`,
    )
    const { error: _ws, ...wsClass } = classifyError(ws)!
    const { error: _http, ...httpClass } = classifyError(http)!
    expect(wsClass).toEqual(httpClass)
    expect(wsClass).toMatchObject({ errorClass: "transient", cause: "rate_limit_error" })
  })

  it("gives a flat first error the class of the nested error", async () => {
    let session = 0
    const classOf = async (on: "0" | "1", error: Json) => {
      process.env[OPENAI_WEBSOCKET_ENV] = on
      const talk = conversation({ sessionId: `flat-${session++}` })
      talk.say("one")
      web.actions.push({ error })
      const { errorClass, recovery } = classifyError(await failure(talk.send()))!
      return { errorClass, recovery }
    }
    for (const code of ["insufficient_quota", "rate_limit_exceeded"]) {
      const http = await classOf("0", { status: 429, error: { code, message: "m" } })
      expect(await classOf("1", { status: 429, error: { code, message: "m" } })).toEqual(http)
      expect(await classOf("1", { status: 429, code, message: "m" })).toEqual(http)
      expect(http.errorClass).toBe(code === "insufficient_quota" ? "permanent" : "transient")
    }
  })

  it("does not refresh the token or send again in the attempt after visible text", async () => {
    const partial = replyEvents("resp_x", [sayItem("PARTIAL")]).slice(0, 4)
    const unauthorized = { type: "error", status: 401, error: { code: "invalid_api_key" } }
    const echo = {
      type: "response.failed",
      response: {
        id: "resp_x",
        instructions: "An HTTP 401 means: log in.",
        error: { code: "invalid_prompt", message: "bad" },
      },
    }
    for (const [name, event] of Object.entries({ unauthorized, echo })) {
      const seen: unknown[] = []
      for (const on of ["0", "1"]) {
        process.env[OPENAI_WEBSOCKET_ENV] = on
        let refreshes = 0
        const auth: ProviderAuth = {
          kind: "oauth",
          token: "AT",
          baseUrl: `${web.origin}/codex`,
          refresh: async () => ({ token: `AT${++refreshes}` }),
        }
        const talk = conversation({ auth, sessionId: `${name}-${on}` })
        // The second turn is a delta on the WebSocket.
        talk.say("one")
        await talk.send()
        talk.say("two")
        const before = web.posts.length + web.messages.length
        web.actions.push({ closeAfter: [...partial, event] })
        let text = ""
        const attempt = async function* () {
          yield ""
          return await talk.send({
            onEvent: (ev) => {
              if (ev.type === "text_delta") text += ev.text
            },
          })
        }
        const diagnostics = createDiagnostics({ emit: () => {} }, { sessionId: "s1" })
        const run = async () => {
          for await (const _text of withAuthRefresh(attempt, { auth }, { diagnostics })) void _text
        }
        await failure(run())
        seen.push({ refreshes, text, sends: web.posts.length + web.messages.length - before })
      }
      expect({ name, seen }).toEqual({
        name,
        seen: Array(2).fill({ refreshes: 0, text: "PARTIAL", sends: 1 }),
      })
    }
  })

  it("refreshes the token one time when metadata comes before a 401 on a new socket", async () => {
    const unauthorized = { type: "error", status: 401, error: { code: "invalid_api_key" } }
    for (const metadata of [[], [{ type: "codex.response.metadata", headers: {} }]]) {
      let refreshes = 0
      const auth: ProviderAuth = {
        kind: "oauth",
        token: "AT",
        baseUrl: `${web.origin}/codex`,
        refresh: async () => ({ token: `AT${++refreshes}` }),
      }
      const talk = conversation({ auth, sessionId: `metadata-${metadata.length}` })
      talk.say("one")
      web.actions.push({ frames: () => [...metadata, unauthorized] })
      let text = ""
      const attempt = async function* () {
        yield ""
        const response = await talk.send()
        text = response.text
        return response
      }
      const diagnostics = createDiagnostics({ emit: () => {} }, { sessionId: "s1" })
      const before = web.messages.length
      for await (const _text of withAuthRefresh(attempt, { auth }, { diagnostics })) void _text
      const sends = web.messages.length - before
      expect({ refreshes, text, sends }).toEqual({ refreshes: 1, text: "ok", sends: 2 })
    }
    expect(web.posts).toEqual([])
  })

  it("gives the same canonical events with metadata before and in the reply", async () => {
    const seen: CanonicalEvent[][] = []
    for (const on of [false, true]) {
      const talk = conversation({ sessionId: `meta-${on}` })
      talk.say("one")
      await talk.send()
      talk.say("two")
      web.actions.push({
        frames: () =>
          replyEvents("resp_same", [sayItem("ok")]).flatMap((event) =>
            on
              ? [
                  { type: "codex.response.metadata", headers: {} },
                  { type: "response.metadata", response_id: "resp_same", metadata: {} },
                  { type: "responsesapi.websocket_timing", timing_metrics: {} },
                  event,
                ]
              : [event],
          ),
      })
      const events: CanonicalEvent[] = []
      await talk.send({ onEvent: (event) => events.push(event) })
      seen.push(events)
      expect(talk.plans).toEqual(["ws full (no record)", "ws delta (1 of 3 items)"])
    }
    expect(seen[1]).toEqual(seen[0]!)
    expect(web.posts).toEqual([])
  })

  it("sends in full by HTTP when a late frame of the last reply comes first", async () => {
    const late = { type: "response.output_item.done", output_index: 0, item: sayItem("LATE") }
    const lateText = { type: "response.output_text.delta", delta: "LATE" }
    const talk = conversation()
    talk.say("one")
    await talk.send()
    talk.say("two")
    const body = await talk.httpBody()
    web.actions.push({
      frames: (id) => [late, lateText, ...replyEvents(id, [sayItem("from the socket")])],
    })
    expect((await talk.send()).text).toBe("ok")
    expect(web.posts).toHaveLength(1)
    expect(web.posts[0]!.body.input).toEqual(body.input)
    talk.say("three")
    await talk.send()
    expect(talk.plans.slice(1)).toEqual([
      "ws delta (1 of 3 items)",
      "http (frame of a different reply)",
      "http (cooldown)",
    ])
  })

  it("cuts the reply when the terminal event of the last reply comes in it", async () => {
    const talk = conversation()
    talk.say("one")
    await talk.send()
    talk.say("two")
    web.actions.push({
      frames: (id, previous) => {
        const events = replyEvents(id, [sayItem("part")])
        const old = { type: "response.completed", response: { id: previous, output: [] } }
        return [...events.slice(0, 4), old, ...events.slice(4)]
      },
    })
    const response = await talk.send()
    expect(response.text).toBe("part")
    expect(response.stopDetails?.type).toBe("stream_closed_without_terminal")
    talk.say("three")
    const body = await talk.httpBody()
    await talk.send()
    expect(web.posts).toHaveLength(1)
    expect(web.posts[0]!.body.input).toEqual(body.input)
  })

  it("sends in full after a frame that the parser lost", async () => {
    const talk = conversation()
    talk.say("one")
    web.actions.push({
      frames: (id) => {
        const [created, ...rest] = replyEvents(id, [sayItem("ok")])
        return [created!, "{broken", ...rest]
      },
    })
    expect((await talk.send()).text).toBe("ok")
    talk.say("two")
    await talk.send()
    expect(web.messages.map(isDelta)).toEqual([false, false])
  })

  it("gives an error with no status the class that it has on the SSE path", async () => {
    const created = { type: "response.created", response: { id: "resp_x", model: "m" } }
    const codes = [
      "invalid_prompt",
      "image_parse_error",
      "context_length_exceeded",
      "invalid_api_key",
      "rate_limit_exceeded",
      "insufficient_quota",
      "server_error",
      "overloaded",
      "timeout",
      "a_future_code",
    ]
    let session = 0
    const classOf = async (on: "0" | "1", events: Json[]) => {
      process.env[OPENAI_WEBSOCKET_ENV] = on
      const talk = conversation({ sessionId: `class-${session++}` })
      talk.say("one")
      web.actions.push({ closeAfter: events })
      const { errorClass, recovery, cause } = classifyError(await failure(talk.send()))!
      // The cause selects the retry curve. For a permanent error it is only a label.
      return { errorClass, recovery, cause: errorClass === "transient" ? cause : undefined }
    }
    for (const code of codes) {
      for (const event of [
        { type: "error", code, message: "m" },
        { type: "error", error: { code, message: "m" } },
      ]) {
        const today = await classOf("0", [created, event])
        const first = await classOf("1", [event])
        const late = await classOf("1", [created, event])
        expect({ code, first, late }).toEqual({ code, first: today, late: today })
      }
    }
    // Each code was one HTTP request and two WebSocket requests for each shape.
    expect(web.posts).toHaveLength(2 * codes.length)
    expect(web.messages).toHaveLength(4 * codes.length)
  })

  /** The last WebSocket request is full, and it has the history of the HTTP body. */
  const expectFull = (body: Json) => {
    const { message } = web.messages.at(-1)!
    expect(message).not.toHaveProperty("previous_response_id")
    expect(message.input).toEqual(body.input)
  }

  for (const code of [1000, 1006] as const) {
    it(`sends the full history after a reply that was cut with close code ${code}`, async () => {
      const talk = conversation()
      talk.say("one")
      await talk.send()
      talk.say("two")
      const partial = replyEvents("resp_x", [sayItem("part")]).slice(0, 4)
      web.actions.push({ closeAfter: partial, code })
      const cut = await talk.send()
      expect(cut.text).toBe("part")
      expect(cut.stopDetails?.type).toBe("stream_closed_without_terminal")
      talk.say("three")
      const body = await talk.httpBody()
      expect(body.input).toHaveLength(5)
      await talk.send()
      expect(web.messages.map(isDelta)).toEqual([false, true, false])
      expectFull(body)
      expect(web.posts).toEqual([])
    })
  }

  it("sends the full history after max_output_tokens in a tool call", async () => {
    const talk = conversation()
    talk.say("one")
    await talk.send()
    talk.say("two")
    const ref = { output_index: 1, item_id: "i1" }
    web.actions.push({
      hang: [
        ...replyEvents("resp_x", [sayItem("part")]).slice(0, -1),
        {
          type: "response.output_item.added",
          ...ref,
          item: { type: "function_call", id: "i1", call_id: "c9", name: "Read", arguments: "" },
        },
        { type: "response.function_call_arguments.delta", ...ref, delta: '{"path":' },
        {
          type: "response.incomplete",
          response: { id: "resp_x", incomplete_details: { reason: "max_output_tokens" } },
        },
      ],
    })
    const cut = await talk.send()
    expect(cut).toMatchObject({ stopReason: "max_tokens", truncatedToolBatch: true })
    // Core does not run the cut call. It keeps the text and asks the model to continue.
    const last = talk.messages.at(-1)!
    last.content = last.content.filter((block) => block.type === "text")
    talk.say("continue")
    const body = await talk.httpBody()
    expect(body.input).toHaveLength(5)
    await talk.send()
    expect(web.messages.map(isDelta)).toEqual([false, true, false])
    expectFull(body)
  })

  it("sends in full after a compaction, then deltas again", async () => {
    const talk = conversation()
    for (const text of ["one", "two", "three"]) {
      talk.say(text)
      await talk.send()
    }
    // The summary call of core goes by HTTP and does not touch the chain.
    talk.say("Write a summary.")
    await talk.send({ purpose: "compaction" })
    expect(web.posts).toHaveLength(1)
    const kept = talk.messages.slice(4, 6)
    talk.messages.splice(0)
    talk.say("Summary of the old messages.")
    talk.messages.push(...kept)
    talk.say("four")
    const body = await talk.httpBody()
    await talk.send()
    expect(talk.plans.at(-1)).toStartWith("ws full (")
    expectFull(body)
    expect(JSON.stringify(web.messages.at(-1)!.context)).not.toContain('"one"')
    talk.say("five")
    await talk.send()
    expect(web.messages.map(isDelta)).toEqual([false, true, true, false, true])
  })

  describe("a tool ended the run", () => {
    const created = { type: "response.created", response: { id: "resp_x", model: "m" } }
    const overloaded = { status: 503, error: { code: "server_error", message: "m" } }
    const gone = { status: 400, error: { code: "previous_response_not_found", message: "m" } }
    /** Ids of the tool results in a request, in sequence. */
    const results = (input: unknown) =>
      (input as Json[])
        .filter((item) => item.type === "function_call_output")
        .map((item) => item.call_id)

    const cases: Array<{ name: string; action: Action; retryBy: "core" | "plugin" }> = [
      { name: "a 503", action: { error: overloaded }, retryBy: "core" },
      {
        name: "a late 503",
        action: { closeAfter: [created, { type: "error", ...overloaded }] },
        retryBy: "core",
      },
      { name: "a lost parent", action: { error: gone }, retryBy: "plugin" },
    ]
    for (const { name, action, retryBy } of cases) {
      it(`sends each tool result one time, also after ${name}`, async () => {
        const talk = conversation()
        talk.say("read")
        web.actions.push({ output: [callItem("c1", "a"), callItem("c2", "b")] })
        await talk.send()
        // Core puts the results and the message of the next run in one user turn.
        const result = (toolUseId: string) => ({
          type: "tool_result",
          toolUseId,
          content: [{ type: "text", text: `content of ${toolUseId}` }],
        })
        const blocks = [result("c1"), result("c2"), { type: "text", text: "new question" }]
        talk.user(...(blocks as CanonicalBlock[]))
        const body = await talk.httpBody()
        web.actions.push(action)

        const run = talk.send()
        if (retryBy === "core") {
          expect(classifyError(await failure(run))).toMatchObject({ errorClass: "transient" })
          expect(web.posts).toEqual([])
          await talk.send()
        } else await run

        const delta = web.messages[1]!
        expect(isDelta(delta)).toBe(true)
        expect(delta.message.input).toEqual((body.input as Json[]).slice(-3))
        expect(results(delta.message.input)).toEqual(["c1", "c2"])
        const full = retryBy === "core" ? web.messages[2]!.message : web.posts[0]!.body
        expect(full).not.toHaveProperty("previous_response_id")
        expect(full.input).toEqual(body.input)
        expect(results(full.input)).toEqual(["c1", "c2"])
        expect(web.messages).toHaveLength(retryBy === "core" ? 3 : 2)
      })
    }
  })

  it("corrects a parent that the server lost, with no error for core", async () => {
    const talk = conversation()
    talk.say("one")
    await talk.send()
    talk.say("two")
    web.actions.push({
      error: {
        status: 400,
        error: { type: "invalid_request_error", code: "previous_response_not_found" },
      },
    })
    expect((await talk.send()).text).toBe("ok")
    expect(web.posts[0]!.body.input).toHaveLength(3)
  })
})
