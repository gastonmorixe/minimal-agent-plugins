/**
 * The turn after a failed turn: it continues from the last committed prefix,
 * and sends the full history only when the stored prefix can be the cause.
 *
 * `FakeProxy` has the rules of `prepare` and `commit` in
 * `minimal-agent-delta-proxy`: it checks the hash of the prefix, stores a turn
 * only after a complete reply, and stores the reasoning of the reply.
 *
 * The rules of the shared state (`prefixBlame`, `markDeltaDirty`) have their
 * own tests in core: `plugin-api/src/llm/delta-proxy.resume.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import type { RunContext } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type { NetworkRequestInput, NetworkResponse } from "@minimal-agent/core/plugin-api/net/types"

import { bootstrapGenericEndpoint, genericEndpointAdapter } from "./adapter.ts"
import {
  canonicalJson,
  clearDeltaSessions,
  DELTA_SURFACE_ID,
  type DeltaEnvelope,
  getDeltaSession,
  MAX_DELTA_SESSIONS,
  openAIChatDeltaCodec,
  sha256Hex,
} from "./delta-codec.ts"
import type { ModelEntry } from "./lib/host-types.ts"
import { makeTestRegistry } from "./lib/test-registry.ts"

type Message = CanonicalRequest["messages"][number]
type Stored = Record<string, unknown>

const SID = "sess-resume"
const IMAGE = "iVBORw0KGgo="

const MODEL: ModelEntry = {
  id: "delta-model",
  providerId: "generic-endpoint",
  surfaceId: DELTA_SURFACE_ID,
  displayName: "delta-model",
  capabilities: openAIChatDeltaCodec.defaultCapabilities,
  pricing: openAIChatDeltaCodec.defaultPricing,
  vendorIds: { firstParty: "delta-model" },
}

function user(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] }
}

function assistant(text: string): Message {
  return { role: "assistant", content: [{ type: "text", text }] }
}

function image(text: string, mediaType = "image/png"): Message {
  return {
    role: "user",
    content: [
      { type: "text", text },
      { type: "image", source: { kind: "base64", mediaType, data: IMAGE } },
    ],
  }
}

function sse(...payloads: unknown[]): string {
  return payloads.map((p) => `data: ${typeof p === "string" ? p : JSON.stringify(p)}\n\n`).join("")
}

function chunk(delta: Record<string, unknown>, finishReason: string | null = null) {
  return {
    id: "c1",
    object: "chat.completion.chunk",
    created: 1,
    model: "delta-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
}

/** A response. With `hold`, the body stays open until the request is aborted. */
function respond(
  text: string,
  opts: { status?: number; proxy?: boolean; hold?: AbortSignal; fault?: Error } = {},
): NetworkResponse {
  const { status = 200, proxy = true, hold, fault } = opts
  let sent = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      hold?.addEventListener("abort", () => controller.error(hold.reason), { once: true })
    },
    pull(controller) {
      if (!sent) {
        sent = true
        if (text) return controller.enqueue(new TextEncoder().encode(text))
      }
      if (fault) controller.error(fault)
      else if (!hold) controller.close()
    },
  })
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(proxy ? { "x-delta-proxy": "1" } : {}),
    body,
    transport: { id: "test" },
    async text() {
      return text
    },
    async json() {
      return JSON.parse(text)
    },
  }
}

const upstreamError = (status: number, code = "upstream_error") =>
  respond(JSON.stringify({ error: { code, message: "no", upstream_status: status } }), { status })
/** The proxy refuses the body itself (`max_body_mb`). The provider gets nothing. */
const tooLargeForProxy = () => respond("length limit exceeded", { status: 413, proxy: false })
const conflict = (status: number, code: string) =>
  respond(JSON.stringify({ error: { code } }), { status })
/** An error that the proxy makes itself: no `x-delta-proxy` header, no `upstream_status`. */
const proxyError = (status: number, code: string) =>
  respond(JSON.stringify({ error: { code, message: "no" } }), { status, proxy: false })
/** An SSE error frame. A proxy after 0.2.3 adds the fields of the provider. */
const frame = (code: string, provider: Record<string, unknown> = {}) =>
  respond(
    sse(chunk({ content: "par" }), {
      error: { ...provider, code, message: "upstream stream failed" },
    }),
  )

/** How a turn ends. The default is a complete reply that the proxy stores. */
type Outcome =
  | "ok"
  /** The proxy stores the turn, but `delta.done` does not arrive. */
  | "lost"
  /** The proxy cannot store the turn: `prefix_len` 0. */
  | "unstored"
  | ((signal: AbortSignal | undefined) => NetworkResponse)

class FakeProxy {
  readonly sessions = new Map<string, Stored[]>()
  readonly media = new Set<string>()
  /** The full history that reached the provider in each accepted request. */
  readonly upstream: Stored[][] = []
  readonly sent: DeltaEnvelope[] = []
  /** The rule of the provider: an answer for a history that it does not accept. */
  rule: (history: Stored[]) => NetworkResponse | undefined = () => undefined

  private hash(messages: Stored[]): string {
    return sha256Hex(canonicalJson(messages))
  }

  handle(input: NetworkRequestInput, outcome: Outcome): NetworkResponse {
    const req = JSON.parse(String(input.body)) as DeltaEnvelope
    this.sent.push(req)
    let prefix: Stored[] = []
    if (req.prefix_len > 0) {
      const stored = this.sessions.get(req.session_id)
      if (!stored) return conflict(409, "session_unknown")
      prefix = stored.slice(0, req.prefix_len)
      if (prefix.length < req.prefix_len || this.hash(prefix) !== req.prefix_hash) {
        return conflict(409, "prefix_mismatch")
      }
    }
    // An upload is visible to its own turn only, until the commit.
    const media = new Set([...this.media, ...req.media.map((m) => m.sha256)])
    for (const m of req.messages as Stored[]) {
      for (const part of Array.isArray(m.content) ? (m.content as Stored[]) : []) {
        if (part.type === "image_ref" && !media.has(String(part.sha256))) {
          return conflict(422, "media_missing")
        }
      }
    }
    const history = [...prefix, ...(req.messages as Stored[])]
    this.upstream.push(history)
    if (typeof outcome === "function") return outcome(input.signal)
    const rejected = this.rule(history)
    if (rejected) return rejected

    const n = this.upstream.length
    const reply = { role: "assistant", content: `r${n}`, reasoning_content: `think${n}` }
    const text = sse(
      chunk({ role: "assistant", reasoning_content: `think${n}` }),
      chunk({ content: `r${n}` }),
      chunk({}, "stop"),
      "[DONE]",
    )
    if (outcome === "unstored") return respond(text + sse(done("", 0)))
    const all = [...history, reply]
    this.sessions.set(req.session_id, all)
    for (const sha of media) this.media.add(sha)
    return respond(outcome === "lost" ? text : text + sse(done(this.hash(all), all.length)))
  }
}

function done(prefixHash: string, prefixLen: number) {
  return { type: "delta.done", turn_id: "t", prefix_hash: prefixHash, prefix_len: prefixLen }
}

let proxy: FakeProxy

/** Run one turn. Gives its envelopes, its text and its error. */
async function turn(
  messages: Message[],
  outcome: Outcome = "ok",
  opts: {
    signal?: AbortSignal
    onText?: () => void
    stopAtText?: boolean
    sid?: string
    /** The model id on the wire. */
    model?: string
    auth?: RunContext["auth"]
  } = {},
) {
  const from = proxy.sent.length
  let text = ""
  let error: unknown
  try {
    const events = genericEndpointAdapter.run(
      { modelId: "delta-model", messages, signal: opts.signal },
      opts.model ? { ...MODEL, vendorIds: { firstParty: opts.model } } : MODEL,
      {
        auth: opts.auth ?? { kind: "custom", headers: {} },
        sessionId: opts.sid ?? SID,
        networkClient: {
          request: async (input: NetworkRequestInput) => proxy.handle(input, outcome),
        },
      },
    )
    for await (const event of events) {
      if (event.type !== "text_delta") continue
      text += event.text
      opts.onText?.()
      if (opts.stopAtText) break
    }
  } catch (err) {
    error = err
  }
  const sent = proxy.sent.slice(from)
  return { sent, prefixes: sent.map((e) => e.prefix_len), text, error }
}

/** A user stop in the middle of a reply. */
async function abortedTurn(messages: Message[]) {
  const ac = new AbortController()
  const out = await turn(
    messages,
    (signal) => respond(sse(chunk({ content: "par" })), { hold: signal }),
    {
      signal: ac.signal,
      onText: () => ac.abort(),
    },
  )
  expect(out.error).toBeDefined()
  expect(out.text).toBe("par")
  return out
}

const roles = (history: Stored[] | undefined) => history?.map((m) => m.role)
const reasoning = (history: Stored[] | undefined) =>
  history?.flatMap((m) => (m.reasoning_content ? [m.reasoning_content] : []))

const ENV: Record<string, string> = {
  MINIMAL_AGENT_ENDPOINT: "http://localhost:1",
  MINIMAL_AGENT_FORMAT: DELTA_SURFACE_ID,
  MINIMAL_AGENT_PROXY_UPSTREAM: "https://up-a.example.com/v1",
}
const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const [key, value] of Object.entries(ENV)) {
    savedEnv[key] = process.env[key]
    process.env[key] = value
  }
  clearDeltaSessions()
  proxy = new FakeProxy()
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

/** Two committed turns: the proxy holds 4 messages. Gives the next history. */
async function twoTurns(): Promise<Message[]> {
  await turn([user("a")])
  await turn([user("a"), assistant("r1"), user("b")])
  expect(getDeltaSession(SID)).toMatchObject({ dirty: false, serverPrefixLen: 4 })
  return [user("a"), assistant("r1"), user("b"), assistant("r2"), user("c")]
}

describe("resume after a failed turn", () => {
  const network = () => {
    throw new Error("connection refused")
  }
  const FAILURES: Array<[string, Outcome]> = [
    ["a network error before the headers", network],
    ["a 429", () => upstreamError(429)],
    ["a 503", () => upstreamError(503)],
    ["a 500", () => upstreamError(500)],
    ["an upstream_error frame", () => frame("upstream_error")],
    ["an upstream_timeout frame", () => frame("upstream_timeout")],
    [
      "a reset in the stream",
      () => respond(sse(chunk({ content: "par" })), { fault: new Error("reset") }),
    ],
    ["a cut stream", () => respond(sse(chunk({ content: "par" })))],
    ["an empty stream", () => respond("")],
  ]
  for (const [name, outcome] of FAILURES) {
    it(`${name}: the repeat continues from the head and keeps the reasoning`, async () => {
      const history = await twoTurns()
      expect((await turn(history, outcome)).prefixes).toEqual([4])
      expect(getDeltaSession(SID)).toMatchObject({ dirty: true, inFlight: false })

      const next = await turn(history)
      expect(next.prefixes).toEqual([4])
      expect(next.sent[0]?.messages).toHaveLength(1)
      // Not a fork: the failed turn released the session.
      expect(next.sent[0]?.session_id).toBe(SID)
      expect(reasoning(proxy.upstream.at(-1))).toEqual(["think1", "think2"])
      expect(getDeltaSession(SID)).toMatchObject({ dirty: false, serverPrefixLen: 6 })
    })
  }

  it("a user abort in the middle of a reply, with the partial text in the history", async () => {
    const history = await twoTurns()
    await abortedTurn(history)
    const next = await turn([...history, assistant("par"), user("d")])
    expect(next.prefixes).toEqual([4])
    expect(next.sent[0]?.messages).toHaveLength(3)
    expect(roles(proxy.upstream.at(-1))).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
    ])
  })

  it("a user abort with no partial text, and an edited last message", async () => {
    const history = await twoTurns()
    await abortedTurn(history)
    const next = await turn([...history.slice(0, -1), user("other")])
    expect(next.prefixes).toEqual([4])
  })

  it("an early break of the reader", async () => {
    const history = await twoTurns()
    await turn(history, "ok", { stopAtText: true })
    expect(getDeltaSession(SID)).toMatchObject({ dirty: true, inFlight: false })
    expect((await turn(history)).prefixes).toEqual([4])
  })

  for (const status of [400, 403, 409, 500, 507]) {
    it(`a ${status} releases the session, so the next turn is not a fork`, async () => {
      const history = await twoTurns()
      for (let i = 0; i < 4; i++) {
        const { sent } = await turn(history, () => upstreamError(status))
        expect(sent.map((s) => s.session_id)).toEqual([SID])
        expect(getDeltaSession(SID)?.inFlight).toBe(false)
      }
    })
  }

  it("a rewind after a failure uses the longest checkpoint", async () => {
    const history = await twoTurns()
    await abortedTurn(history)
    const next = await turn([user("a"), assistant("r1"), user("other")])
    expect(next.prefixes).toEqual([2])
    expect(reasoning(proxy.upstream.at(-1))).toEqual(["think1"])
  })

  it("a changed old message after a failure is a full resend", async () => {
    const history = await twoTurns()
    await abortedTurn(history)
    expect((await turn([user("changed"), ...history.slice(1)])).prefixes).toEqual([0])
  })
})

describe("delta.done is lost, but the proxy stored the turn", () => {
  it("loses only the reasoning of that reply, with no double message", async () => {
    const history = await twoTurns()
    expect((await turn(history, "lost")).text).toBe("r3")
    expect(proxy.sessions.get(SID)).toHaveLength(6)

    const next = await turn([...history, assistant("r3"), user("d")])
    expect(next.prefixes).toEqual([4])
    const full = proxy.upstream.at(-1)
    expect(full?.map((m) => m.content)).toEqual(["a", "r1", "b", "r2", "c", "r3", "d"])
    expect(reasoning(full)).toEqual(["think1", "think2"])
    expect(getDeltaSession(SID)?.serverPrefixLen).toBe(8)
  })

  it("a lost turn after a rewind gives one 409, then one full resend", async () => {
    const history = await twoTurns()
    // The proxy now holds another branch after message 2.
    await turn([user("a"), assistant("r1"), user("other")], "lost")
    const back = await turn(history)
    expect(back.prefixes).toEqual([4, 0])
    expect(back.error).toBeUndefined()
    expect((await turn([...history, assistant(back.text), user("d")])).prefixes).toEqual([6])
  })
})

describe("the full resend stays", () => {
  it("after a reply that the proxy did not store, also when the repeat fails", async () => {
    const history = await twoTurns()
    // Also the answer to a new turn while the old one still runs in the proxy.
    expect((await turn(history, "unstored")).prefixes).toEqual([4])
    const next = [...history, assistant("r3"), user("d")]
    await abortedTurn(next)
    expect((await turn(next)).prefixes).toEqual([0])
  })

  it("a failed turn, then a not stored turn", async () => {
    const history = await twoTurns()
    await abortedTurn(history)
    expect((await turn(history, "unstored")).prefixes).toEqual([4])
    expect((await turn([...history, assistant("r4"), user("d")])).prefixes).toEqual([0])
  })

  for (const code of ["session_unknown", "prefix_mismatch"]) {
    it(`409 ${code} after a failure: one extra request, and none in the next turns`, async () => {
      const history = await twoTurns()
      await abortedTurn(history)
      if (code === "session_unknown") proxy.sessions.clear()
      else proxy.sessions.set(SID, [{ role: "user", content: "x" }])

      const failed = await turn(history, () => upstreamError(503))
      expect(failed.prefixes).toEqual([4, 0])
      expect(failed.error).toBeDefined()
      expect((await turn(history, () => upstreamError(503))).prefixes).toEqual([0])
      expect((await turn(history)).prefixes).toEqual([0])
    })
  }

  it("a server that is not the proxy: it reads no prefix, so it must get all messages", async () => {
    const history = await twoTurns()
    await turn(history, () =>
      respond(sse(chunk({ content: "x" }), chunk({}, "stop"), "[DONE]"), { proxy: false }),
    )
    const next = [...history, assistant("x"), user("d")]
    expect((await turn(next)).prefixes).toEqual([0])
  })

  it("an evicted session", async () => {
    const history = await twoTurns()
    await abortedTurn(history)
    for (let i = 0; i < MAX_DELTA_SESSIONS; i++) await turn([user("a")], "ok", { sid: `s${i}` })
    expect(getDeltaSession(SID)).toBeUndefined()
    expect((await turn(history)).prefixes).toEqual([0])
  })
})

describe("a stored prefix that the provider rejects", () => {
  for (const status of [400, 413, 422]) {
    it(`a permanent ${status} reaches the full resend in the next turn, with no loop`, async () => {
      const history = await twoTurns()
      const reject = () => upstreamError(status)
      expect((await turn(history, reject)).prefixes).toEqual([4])
      expect((await turn(history, reject)).prefixes).toEqual([0])
      // The full resend failed too, so the prefix is not the cause.
      expect((await turn(history)).prefixes).toEqual([4])
      expect(getDeltaSession(SID)?.serverPrefixLen).toBe(6)
    })
  }

  const SUSPECT: Array<[string, Outcome]> = [
    ["a 500", () => upstreamError(500)],
    // A content filter can answer 403.
    ["a 403", () => upstreamError(403)],
    ["an upstream 502", () => upstreamError(502)],
    // The proxy gives this code for a provider error event and for a reset.
    ["an upstream_error frame", () => frame("upstream_error")],
    ["an upstream_too_large frame", () => frame("upstream_too_large")],
    ["an unknown provider code", () => frame("content_policy_violation")],
  ]
  for (const [name, outcome] of SUSPECT) {
    it(`${name}, two times with no commit, then a full resend`, async () => {
      const history = await twoTurns()
      expect((await turn(history, outcome)).prefixes).toEqual([4])
      // An abort between them does not start the count again.
      await abortedTurn(history)
      expect((await turn(history, outcome)).prefixes).toEqual([4])
      const last = await turn(history)
      expect(last.prefixes).toEqual([0])
      // The commit of the full resend starts the count at 0.
      const next = [...history, assistant(last.text), user("d")]
      expect((await turn(next, outcome)).prefixes).toEqual([6])
      expect((await turn(next)).prefixes).toEqual([6])
    })
  }

  it("a 413 of the proxy itself keeps the prefix for the next small message", async () => {
    const history = await twoTurns()
    const big = [...history.slice(0, -1), user("too large")]
    for (let i = 0; i < 3; i++) {
      expect((await turn(big, tooLargeForProxy)).prefixes).toEqual([4])
    }
    const small = await turn(history)
    expect(small.prefixes).toEqual([4])
    expect(small.error).toBeUndefined()
  })

  it("a commit starts the count again", async () => {
    const history = await twoTurns()
    await turn(history, () => upstreamError(500))
    await turn(history)
    const next = [...history, assistant("r4"), user("d")]
    await turn(next, () => upstreamError(500))
    expect((await turn(next)).prefixes).toEqual([6])
  })

  const NOT_COUNTED: Array<[string, Outcome]> = [
    ["429", () => upstreamError(429)],
    ["503", () => upstreamError(503)],
    ["an upstream 409 that is not a proxy conflict", () => upstreamError(409, "session_busy")],
    ["an unreachable upstream", () => upstreamError(502, "upstream_unreachable")],
    ["a timeout", () => upstreamError(504, "upstream_timeout")],
    ["a 522", () => upstreamError(522)],
    ["a 524", () => upstreamError(524)],
    ["a 400 insufficient_quota", () => upstreamError(400, "insufficient_quota")],
    ["a 400 rate_limit_exceeded", () => upstreamError(400, "rate_limit_exceeded")],
    ["an upstream_timeout frame", () => frame("upstream_timeout")],
  ]
  for (const [name, outcome] of NOT_COUNTED) {
    it(`${name} three times, then a success: each request keeps the prefix`, async () => {
      const history = await twoTurns()
      for (let i = 0; i < 3; i++) expect((await turn(history, outcome)).prefixes).toEqual([4])
      expect((await turn(history)).prefixes).toEqual([4])
    })
  }

  it("507: three requests with the prefix, three full sends, then the prefix again", async () => {
    const history = await twoTurns()
    const full = () => upstreamError(507)
    // The count of a 500 is separate.
    const outcomes: Outcome[] = [full, () => upstreamError(500), full, full, full, full, full, "ok"]
    const seen: number[][] = []
    for (const outcome of outcomes) seen.push((await turn(history, outcome)).prefixes)
    expect(seen).toEqual([[4], [4], [4], [4], [0], [0], [0], [4]])
  })

  it("user aborts are not counted", async () => {
    const history = await twoTurns()
    for (let i = 0; i < 4; i++) await abortedTurn(history)
    expect((await turn(history)).prefixes).toEqual([4])
  })

  it("a user abort that comes together with an error frame is not counted", async () => {
    const history = await twoTurns()
    for (let i = 0; i < 3; i++) {
      const ac = new AbortController()
      const out = await turn(history, () => frame("upstream_error"), {
        signal: ac.signal,
        onText: () => ac.abort(),
      })
      expect(out.prefixes).toEqual([4])
      // The codec reads the error frame after the abort.
      expect(String(out.error)).toContain("upstream_error")
    }
    expect((await turn(history)).prefixes).toEqual([4])
  })

  for (const code of ["context_length_exceeded", "invalid_prompt", "bad_request"]) {
    it(`a ${code} frame gives a full resend at once`, async () => {
      const history = await twoTurns()
      expect((await turn(history, () => frame(code))).prefixes).toEqual([4])
      expect((await turn(history)).prefixes).toEqual([0])
    })
  }

  it("a 400 to a request with no prefix does not drop the stored prefix", async () => {
    const history = await twoTurns()
    expect((await turn([user("side")], () => upstreamError(400))).prefixes).toEqual([0])
    expect((await turn(history)).prefixes).toEqual([4])
  })

  for (const code of ["bad_headers", "bad_upstream", "bad_envelope"]) {
    it(`a 400 ${code} of the proxy itself keeps the prefix`, async () => {
      const history = await twoTurns()
      for (let i = 0; i < 3; i++) {
        expect((await turn(history, () => proxyError(400, code))).prefixes).toEqual([4])
      }
      expect((await turn(history)).prefixes).toEqual([4])
    })
  }

  // The same provider error, from the live proxy (no fields) and from a new one.
  const upstreamFrame = (provider?: Record<string, unknown>) => () =>
    frame("upstream_error", provider)

  it("a rejected request in a stream: at once with the provider fields, else after two", async () => {
    const rejected = { type: "invalid_request_error", provider_code: 400 }
    const history = await twoTurns()
    expect((await turn(history, upstreamFrame(rejected))).prefixes).toEqual([4])
    const full = await turn(history)
    expect(full.prefixes).toEqual([0])

    const next = [...history, assistant(full.text), user("d")]
    expect((await turn(next, upstreamFrame())).prefixes).toEqual([6])
    expect((await turn(next, upstreamFrame())).prefixes).toEqual([6])
    expect((await turn(next)).prefixes).toEqual([0])
  })

  // A rate limit never drops the prefix. A 507 drops it after three.
  for (const [type, provider_code, times, after] of [
    ["rate_limit_error", 429, 4, 4],
    ["api_error", 507, 3, 0],
  ] as const) {
    it(`a ${provider_code} in a stream, ${times} times, with the provider fields`, async () => {
      const history = await twoTurns()
      const failed = upstreamFrame({ type, provider_code })
      for (let i = 0; i < times; i++) expect((await turn(history, failed)).prefixes).toEqual([4])
      expect((await turn(history)).prefixes).toEqual([after])
    })
  }
})

/** DeepSeek with `tools` gives this 400: https://api-docs.deepseek.com/guides/thinking_mode/ */
const requiresReasoning =
  (reject = () => upstreamError(400, "invalid_request_error")) =>
  (history: Stored[]) =>
    history.some((m) => m.role === "assistant" && !m.reasoning_content) ? reject() : undefined

describe("a provider that requires the reasoning", () => {
  const CASES: Array<[string, string, Outcome, number]> = [
    ["one bad message", "bad", () => upstreamError(400), 1],
    ["two 500", "c", () => upstreamError(500), 2],
    ["two upstream_error frames", "c", () => frame("upstream_error"), 2],
  ]
  for (const [name, text, outcome, times] of CASES) {
    it(`${name}: one 400 for the full send, then the stored prefix again`, async () => {
      const history = await twoTurns()
      proxy.rule = requiresReasoning()
      const failing = [...history.slice(0, -1), user(text)]
      for (let i = 0; i < times; i++) {
        expect((await turn(failing, outcome)).prefixes).toEqual([4])
      }
      const full = await turn(history)
      expect(full.prefixes).toEqual([0])
      expect(full.error).toBeDefined()
      const back = await turn(history)
      expect(back.prefixes).toEqual([4])
      expect(back.error).toBeUndefined()
      expect(reasoning(proxy.upstream.at(-1))).toEqual(["think1", "think2"])
      const next = await turn([...history, assistant(back.text), user("d")])
      expect(next.prefixes).toEqual([6])
      expect(next.error).toBeUndefined()
    })
  }

  it("a proxy that hides the cause in a frame: two full sends, then the prefix", async () => {
    const history = await twoTurns()
    proxy.rule = requiresReasoning(() => frame("upstream_error"))
    await turn(history, () => upstreamError(400))
    expect((await turn(history)).prefixes).toEqual([0])
    expect((await turn(history)).prefixes).toEqual([0])
    const back = await turn(history)
    expect(back.prefixes).toEqual([4])
    expect(back.error).toBeUndefined()
  })

  it("a message that always fails: one request for each turn, never more", async () => {
    const history = await twoTurns()
    const prefixes: number[][] = []
    for (let i = 0; i < 6; i++) {
      prefixes.push((await turn(history, () => upstreamError(400))).prefixes)
    }
    expect(prefixes).toEqual([[4], [0], [4], [0], [4], [0]])
  })

  it("after the way back: no prefix for an edited history, and all images after a 409", async () => {
    await turn([image("a")])
    const next = [image("a"), assistant("r1"), image("b")]
    for (let i = 0; i < 2; i++) await turn(next, () => upstreamError(400))
    const edited = await turn([user("x"), ...next.slice(1)], () => upstreamError(503))
    expect(edited.prefixes).toEqual([0])
    proxy.sessions.clear()
    proxy.media.clear()
    const again = await turn(next)
    expect(again.sent.map((e) => [e.prefix_len, e.messages.length, e.media.length])).toEqual([
      [2, 1, 1],
      [0, 3, 1],
    ])
    expect(again.error).toBeUndefined()
  })
})

describe("a full send that fails for a cause that is not the prefix", () => {
  const timeout = () => {
    throw new DOMException("too slow", "TimeoutError")
  }
  const TOO_LARGE_OR_SLOW: Array<[string, Outcome]> = [
    ["a 503", () => upstreamError(503)],
    ["a 504", () => upstreamError(504)],
    ["a 524", () => upstreamError(524)],
    ["a proxy 413", tooLargeForProxy],
    ["a timeout before the headers", timeout],
    ["an empty stream", () => respond("")],
    ["a cut stream", () => respond(sse(chunk({ content: "par" })))],
  ]
  for (const [name, outcome] of TOO_LARGE_OR_SLOW) {
    it(`${name}, two times: the prefix comes back`, async () => {
      const history = await twoTurns()
      expect((await turn(history, () => upstreamError(400))).prefixes).toEqual([4])
      expect((await turn(history, outcome)).prefixes).toEqual([0])
      expect((await turn(history, outcome)).prefixes).toEqual([0])
      const back = await turn(history)
      expect(back.prefixes).toEqual([4])
      expect(back.error).toBeUndefined()
      expect(reasoning(proxy.upstream.at(-1))).toEqual(["think1", "think2"])
    })

    it(`${name} for a request with the prefix never drops it`, async () => {
      const history = await twoTurns()
      for (let i = 0; i < 6; i++) expect((await turn(history, outcome)).prefixes).toEqual([4])
      expect((await turn(history)).prefixes).toEqual([4])
    })
  }

  it("a user abort or an early break is not counted", async () => {
    const history = await twoTurns()
    await turn(history, () => upstreamError(400))
    for (let i = 0; i < 3; i++) await abortedTurn(history)
    for (let i = 0; i < 3; i++) {
      const ac = new AbortController()
      const stop = () => {
        ac.abort()
        throw ac.signal.reason
      }
      expect((await turn(history, stop, { signal: ac.signal })).prefixes).toEqual([0])
    }
    const partial = () => respond(sse(chunk({ content: "par" })))
    for (let i = 0; i < 3; i++) await turn(history, partial, { stopAtText: true })
    expect((await turn(history)).prefixes).toEqual([0])
  })

  it("a complete reply with no delta.done is not counted: the full send works", async () => {
    const history = await twoTurns()
    await turn(history, () => upstreamError(400))
    for (let i = 0; i < 4; i++) expect((await turn(history, "lost")).prefixes).toEqual([0])
    // The proxy holds the history of the full send. The old prefix gives one 409.
    const next = [...history, assistant("r7"), user("d")]
    expect((await turn(next, () => upstreamError(400))).prefixes).toEqual([0])
    expect(await turn(next)).toMatchObject({ prefixes: [4, 0], error: undefined })
    const contents = proxy.upstream.at(-1)?.map((m) => m.content)
    expect(contents).toEqual(["a", "r1", "b", "r2", "c", "r7", "d"])
    expect(reasoning(proxy.upstream.at(-1))).toEqual([])
  })

  it("a bad prefix and two 429: one more failed request, then it recovers", async () => {
    const history = await twoTurns()
    proxy.rule = (h) => (reasoning(h)?.includes("think2") ? upstreamError(400) : undefined)
    const limited = () => upstreamError(429)
    const seen: string[] = []
    for (const outcome of ["ok", limited, limited, "ok", "ok"] as Outcome[]) {
      const { prefixes, error } = await turn(history, outcome)
      seen.push(`${prefixes}:${error ? "fail" : "ok"}`)
    }
    expect(seen).toEqual(["4:fail", "0:fail", "0:fail", "4:fail", "0:ok"])
  })
})

describe("a failure after a compaction", () => {
  it("the old prefix is never used for the new history", async () => {
    const history = await twoTurns()
    const compacted = [user("summary"), user("c")]
    await turn(history, () => upstreamError(400, "context_length_exceeded"))
    for (const outcome of [() => upstreamError(400), () => upstreamError(500)]) {
      expect((await turn(compacted, outcome)).prefixes).toEqual([0])
    }
    const ok = await turn(compacted)
    expect(ok.prefixes).toEqual([0])
    expect(reasoning(proxy.upstream.at(-1))).toEqual([])
    expect((await turn([...compacted, assistant(ok.text), user("d")])).prefixes).toEqual([3])
  })
})

describe("a change of the target", () => {
  type Change = { env?: Record<string, string>; model?: string; auth?: RunContext["auth"] }
  const CHANGES: Array<[string, Change]> = [
    ["model", { model: "other-model" }],
    ["endpoint", { env: { MINIMAL_AGENT_ENDPOINT: "http://localhost:2" } }],
    ["upstream", { env: { MINIMAL_AGENT_PROXY_UPSTREAM: "https://up-b.example.com/v1" } }],
    ["credential", { auth: { kind: "api-key", key: "top-secret" } }],
  ]
  const STARTS: Array<[string, (history: Message[]) => Promise<unknown>]> = [
    ["a good turn", async () => {}],
    ["an abort", abortedTurn],
    ["a 400", (history) => turn(history, () => upstreamError(400))],
  ]
  for (const [start, before] of STARTS) {
    for (const [name, { env = {}, ...opts }] of CHANGES) {
      it(`${name}, after ${start}: a full send, also on the way back`, async () => {
        const history = await twoTurns()
        await before(history)
        Object.assign(process.env, env)
        for (let i = 0; i < 2; i++) {
          expect((await turn(history, () => upstreamError(400), opts)).prefixes).toEqual([0])
        }
        const changed = await turn(history, "ok", opts)
        expect(changed.prefixes).toEqual([0])
        expect(reasoning(proxy.upstream.at(-1))).toEqual([])
        const next = [...history, assistant(changed.text), user("d")]
        expect((await turn(next, "ok", opts)).prefixes).toEqual([6])

        Object.assign(process.env, ENV)
        expect((await turn(history)).prefixes).toEqual([0])
      })
    }
  }

  it("keeps no credential in the state", async () => {
    await turn([user("a")], "ok", { auth: { kind: "api-key", key: "top-secret" } })
    const state = getDeltaSession(SID)
    expect(state?.scopeKey).toBeString()
    expect(JSON.stringify(state)).not.toContain("secret")
  })
})

describe("media after a failed turn", () => {
  const uploads = (envelope: DeltaEnvelope | undefined) => envelope?.media.map((m) => m.media_type)

  it("a committed image is not sent again after a failed turn with no image", async () => {
    await turn([image("a")])
    const second = [image("a"), assistant("r1"), user("b")]
    await abortedTurn(second)
    const same = await turn([...second.slice(0, 2), image("again")])
    expect(same.prefixes).toEqual([2])
    expect(uploads(same.sent[0])).toEqual([])
  })

  it("an image that only the failed turn sent goes again, with no 422", async () => {
    await turn([user("a")])
    const next = [user("a"), assistant("r1"), image("look")]
    expect(uploads((await abortedTurn(next)).sent[0])).toEqual(["image/png"])
    expect(getDeltaSession(SID)?.sentMedia.size).toBe(0)
    const again = await turn(next)
    expect(again.prefixes).toEqual([2])
    expect(uploads(again.sent[0])).toEqual(["image/png"])
    expect(getDeltaSession(SID)?.sentMedia.size).toBe(1)
  })

  it("a failed upload of the same bytes with a new type: the old type goes again", async () => {
    // An older proxy uses the type of the last upload, which is now not known.
    await turn([image("a")])
    const base = [image("a"), assistant("r1")]
    await turn([...base, image("b", "image/jpeg")], () => upstreamError(503))
    const next = await turn([...base, image("c")])
    expect(next.prefixes).toEqual([2])
    expect(uploads(next.sent[0])).toEqual(["image/png"])
  })

  it("422 media_missing after a failure keeps the prefix and uploads the tail", async () => {
    await turn([image("a")])
    const next = [image("a"), assistant("r1"), image("again")]
    await abortedTurn(next)
    proxy.media.clear()
    const again = await turn(next)
    expect(again.prefixes).toEqual([2, 2])
    expect(again.sent.map(uploads)).toEqual([[], ["image/png"]])
    expect(again.error).toBeUndefined()
  })
})

describe("forks and older proxies", () => {
  it("a failed fork does not change the main session", async () => {
    const history = await twoTurns()
    const ac = new AbortController()
    let fork: Awaited<ReturnType<typeof turn>> | undefined
    const events = genericEndpointAdapter.run(
      { modelId: "delta-model", messages: history, signal: ac.signal },
      MODEL,
      {
        auth: { kind: "custom", headers: {} },
        sessionId: SID,
        networkClient: { request: async (input: NetworkRequestInput) => proxy.handle(input, "ok") },
      },
    )
    for await (const _ of events) {
      fork ??= await turn([user("side")], () => upstreamError(400))
    }
    expect(fork?.sent[0]?.session_id).toContain(":fork:")
    expect(getDeltaSession(SID)).toMatchObject({ dirty: false, serverPrefixLen: 6 })
    expect((await turn([...history, assistant("r3"), user("d")])).prefixes).toEqual([6])
  })

  it("409 turn_in_flight after an abort: one repeat with the same prefix, then an error", async () => {
    const history = await twoTurns()
    await abortedTurn(history)
    const busy = await turn(history, () => conflict(409, "turn_in_flight"))
    expect(busy.prefixes).toEqual([4, 4])
    expect(busy.error).toBeDefined()
    expect((await turn(history)).prefixes).toEqual([4])
  })
})
