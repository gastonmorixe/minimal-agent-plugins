/**
 * The client half of the hybrid cache protocol of `minimal-agent-delta-proxy`.
 *
 * The rule ids (P1, P2, P4, P6) are from `docs/HYBRID-CACHE.md` of the proxy.
 * Each turn goes through the adapter and the core stream assembler, and each
 * check reads the envelope that reaches the network.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import type { NetworkRequestInput, NetworkResponse } from "@minimal-agent/core/plugin-api/net/types"

import { assembleStreamedResponse } from "../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"

import { bootstrapGenericEndpoint, genericEndpointAdapter } from "./adapter.ts"
import {
  clearDeltaSessions,
  DELTA_SURFACE_ID,
  type DeltaEnvelope,
  getDeltaSession,
  messageFingerprint,
  openAIChatDeltaCodec,
  sha256Base64,
} from "./delta-codec.ts"
import type { ModelEntry } from "./lib/host-types.ts"
import { makeTestRegistry } from "./lib/test-registry.ts"

type Message = CanonicalRequest["messages"][number]
type Detail = "low" | "high" | "auto"

const SID = "sess-protocol"
const IMAGE = "iVBORw0KGgo="
const IMAGE_SHA = sha256Base64(IMAGE)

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

function imageUser(opts: { mediaType?: string; detail?: Detail } = {}): Message {
  const { mediaType = "image/png", detail } = opts
  return {
    role: "user",
    content: [
      { type: "text", text: "look" },
      { type: "image", source: { kind: "base64", mediaType, data: IMAGE, detail } },
    ],
  }
}

function toolUse(id: string, name: string, input: Record<string, unknown>): Message {
  return { role: "assistant", content: [{ type: "tool_use", id, name, input }] }
}

function toolResult(id: string): Message {
  return {
    role: "user",
    content: [{ type: "tool_result", toolUseId: id, content: [{ type: "text", text: "ok" }] }],
  }
}

function chunk(delta: Record<string, unknown>, finishReason: string | null = null): string {
  return JSON.stringify({
    id: "c1",
    object: "chat.completion.chunk",
    created: 1,
    model: "delta-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })
}

/** One streamed tool call delta. */
function call(
  index: number | undefined,
  id: string | undefined,
  name: string | undefined,
  args: string,
) {
  return chunk({ tool_calls: [{ index, id, function: { name, arguments: args } }] })
}

function done(prefixLen: number, prefixHash: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "delta.done",
    turn_id: "t",
    prefix_hash: prefixHash,
    prefix_len: prefixLen,
    ...extra,
  })
}

/** The P4 answer: the reply is complete, and the proxy stored nothing. */
const NOTHING_STORED = done(0, "", { cache_durable: false })

function sse(...payloads: string[]): string {
  return payloads.map((p) => `data: ${p}\n\n`).join("")
}

function textReply(text: string, end: string): string {
  return sse(chunk({ role: "assistant", content: text }), chunk({}, "stop"), "[DONE]", end)
}

function toolReply(calls: string[], end: string): string {
  return sse(...calls, chunk({}, "tool_calls"), "[DONE]", end)
}

function reply(body: string, status = 200): NetworkResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(),
    body: new Blob([body]).stream(),
    transport: { id: "test" },
    async text() {
      return body
    },
    async json() {
      return JSON.parse(body)
    },
  }
}

/** Start one turn. `sent` gets each envelope that reaches the network. */
function startTurn(messages: Message[], ...replies: NetworkResponse[]) {
  const sent: DeltaEnvelope[] = []
  const events = genericEndpointAdapter.run({ modelId: "delta-model", messages }, MODEL, {
    auth: { kind: "custom", headers: {} },
    sessionId: SID,
    networkClient: {
      async request(input: NetworkRequestInput) {
        sent.push(JSON.parse(String(input.body)) as DeltaEnvelope)
        const next = replies[sent.length - 1]
        if (!next) throw new Error("test: no more replies")
        return next
      },
    },
  })
  return { sent, events }
}

/** Run one turn to its end. Gives the first envelope, all envelopes and the response. */
async function turn(messages: Message[], ...bodies: string[]) {
  const { sent, events } = startTurn(messages, ...bodies.map((b) => reply(b)))
  const stream = assembleStreamedResponse(events)
  let step = await stream.next()
  while (!step.done) step = await stream.next()
  const first = sent[0]
  if (!first) throw new Error("test: no request")
  return { first, sent, response: step.value }
}

function mediaHashes(envelope: DeltaEnvelope): string[] {
  return envelope.media.map((m) => m.sha256)
}

function expectFullResend(envelope: DeltaEnvelope, messageCount: number): void {
  expect(envelope.prefix_len).toBe(0)
  expect(envelope.prefix_hash).toBe("")
  expect(envelope.messages).toHaveLength(messageCount)
}

const ENV: Record<string, string> = {
  MINIMAL_AGENT_ENDPOINT: "http://localhost:8787",
  MINIMAL_AGENT_FORMAT: DELTA_SURFACE_ID,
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
})

describe("P1: the fingerprint covers every field of an image part", () => {
  function part(url: string, extra: Record<string, unknown> = {}, outer = {}) {
    return {
      role: "user",
      content: [{ type: "image_url", image_url: { url, ...extra }, ...outer }],
    }
  }
  const PNG = `data:image/png;base64,${IMAGE}`
  const base = messageFingerprint(part(PNG))

  it("changes with detail, media type, bytes, and any other field", () => {
    const variants = [
      part(PNG, { detail: "low" }),
      part(PNG, { detail: "high" }),
      part(`data:image/jpeg;base64,${IMAGE}`),
      part("data:image/png;base64,AAAA"),
      part(PNG, { other: 1 }),
      part(PNG, {}, { other: 1 }),
    ].map(messageFingerprint)
    expect(new Set([base, ...variants]).size).toBe(variants.length + 1)
  })

  it("does not change with the base64 text form of the same bytes", () => {
    expect(messageFingerprint(part("data:image/png;base64,iVBORw0KGgo"))).toBe(base)
    expect(messageFingerprint(part("data:image/png;base64,iVBO\nRw0KGgo="))).toBe(base)
    expect(messageFingerprint(part(PNG, { detail: undefined }))).toBe(base)
  })

  it("image_ref carries media_type and detail", async () => {
    const { first } = await turn(
      [imageUser({ mediaType: "image/webp", detail: "high" }), imageUser()],
      textReply("hi", done(3, "h1")),
    )
    const refs = (first.messages as Array<{ content: unknown[] }>).map((m) => m.content[1])
    expect(refs).toEqual([
      { type: "image_ref", sha256: IMAGE_SHA, media_type: "image/webp", detail: "high" },
      { type: "image_ref", sha256: IMAGE_SHA, media_type: "image/png" },
    ])
  })

  const CHANGES: Array<[string, Message, string[]]> = [
    ["detail", imageUser({ detail: "low" }), []],
    ["media type", imageUser({ mediaType: "image/jpeg", detail: "high" }), ["image/jpeg"]],
  ]
  for (const [name, changed, uploads] of CHANGES) {
    it(`a changed ${name} is not resumed`, async () => {
      const original = imageUser({ detail: "high" })
      await turn([original], textReply("hi", done(2, "h1")))
      const { first } = await turn(
        [changed, assistant("hi"), user("next")],
        textReply("ok", done(4, "h2")),
      )
      expectFullResend(first, 3)
      // An older proxy takes the type from the upload, so a new type goes again.
      expect(first.media.map((m) => m.media_type)).toEqual(uploads)
    })
  }
})

describe("P2: the last assistant message is compared before a resume", () => {
  const ASK = [user("a"), assistant("one"), user("b")]

  /** Turn 1 stores a checkpoint at 2. Turn 2 streams tool calls and stores 4 messages. */
  async function streamTools(calls: string[]) {
    await turn([user("a")], textReply("one", done(2, "h1")))
    return turn(ASK, toolReply(calls, done(4, "h2")))
  }

  /** The envelope after the client adds its own copy of the assistant message. */
  async function resumeWith(own: Message, ...tail: Message[]) {
    const { first } = await turn([...ASK, own, ...tail], textReply("end", done(6, "h3")))
    return first
  }

  it("resumes when only the JSON text differs (spaces, key order, escapes)", async () => {
    const { response } = await streamTools([
      call(0, "c1", "Read", '{ "path": "\\u0061", '),
      call(0, undefined, undefined, '"limit": 1.0 }'),
    ])
    expect(response.blocks).toMatchObject([{ type: "tool_use", input: { path: "a", limit: 1 } }])
    const next = await resumeWith(toolUse("c1", "Read", { limit: 1, path: "a" }), toolResult("c1"))
    expect(next.prefix_len).toBe(4)
    expect(next.prefix_hash).toBe("h2")
    expect(next.messages).toHaveLength(1)
  })

  const STREAMED = [call(0, "c1", "Read", '{"path":"a"}')]
  const DIFFERENT: Array<[string, string[], Message]> = [
    ["a different argument", STREAMED, toolUse("c1", "Read", { path: "b" })],
    ["a different argument type", STREAMED, toolUse("c1", "Read", { path: ["a"] })],
    ["a missing argument", STREAMED, toolUse("c1", "Read", {})],
    ["a different tool name", STREAMED, toolUse("c1", "Write", { path: "a" })],
    ["a different id", STREAMED, toolUse("c9", "Read", { path: "a" })],
    ["no tool call", STREAMED, assistant("")],
    ["cut arguments", [call(0, "c1", "Read", '{"path":"a')], toolUse("c1", "Read", {})],
    ["empty arguments", [call(0, "c1", "Read", "")], toolUse("c1", "Read", {})],
    // The proxy joins the parts of a name and keeps the last id.
    [
      "a name that the proxy joined",
      [call(0, "c1", "Read", "{}"), call(0, undefined, "Read", "")],
      toolUse("c1", "Read", {}),
    ],
    [
      "an id that changed in the stream",
      [call(0, "c1", "Read", "{}"), call(0, "c2", undefined, "")],
      toolUse("c1", "Read", {}),
    ],
    // The proxy fills the missing index 0 with an empty call.
    ["a gap in the call indexes", [call(1, "c1", "Read", "{}")], toolUse("c1", "Read", {})],
  ]
  for (const [name, calls, own] of DIFFERENT) {
    it(`uses the earlier checkpoint for ${name}`, async () => {
      await streamTools(calls)
      const next = await resumeWith(own, toolResult("c1"))
      expect(next.prefix_len).toBe(2)
      expect(next.prefix_hash).toBe("h1")
      expect(next.messages).toHaveLength(3)
    })
  }

  it("checks each of two parallel calls", async () => {
    const calls = [call(0, "c1", "Read", '{"n":1}'), call(1, "c2", "Read", '{"n":2}')]
    const own = (n: number): Message => ({
      role: "assistant",
      content: [
        { type: "tool_use", id: "c1", name: "Read", input: { n: 1 } },
        { type: "tool_use", id: "c2", name: "Read", input: { n } },
      ],
    })
    await streamTools(calls)
    expect((await resumeWith(own(2), toolResult("c1"))).prefix_len).toBe(4)
    clearDeltaSessions()
    await streamTools(calls)
    expect((await resumeWith(own(3), toolResult("c1"))).prefix_len).toBe(2)
  })

  it("resumes after each tool call of a provider that sends no index", async () => {
    const history = [user("a")]
    const prefixes: number[] = []
    for (let n = 0; n < 5; n++) {
      const id = `c${n}`
      const calls = [
        call(undefined, id, "Read", '{"n":'),
        call(undefined, undefined, undefined, `${n}}`),
      ]
      const { first } = await turn(history, toolReply(calls, done(2 * n + 2, `h${n}`)))
      prefixes.push(first.prefix_len)
      history.push(toolUse(id, "Read", { n }), toolResult(id))
    }
    expect(prefixes).toEqual([0, 2, 4, 6, 8])
  })

  // The proxy stores calls with no index as one call at position 0: the last
  // id, and the joined names and arguments. Core keeps the first id and name.
  const NO_INDEX: Array<[string, string[]]> = [
    [
      "with no index",
      [call(undefined, "c1", "Read", '{"n":1}'), call(undefined, "c2", "Read", '{"n":2}')],
    ],
    [
      "with no index and one argument text",
      [call(undefined, "c1", "Read", "{}"), call(undefined, "c2", "Read", "")],
    ],
    [
      "where only the first has an index",
      [call(0, "c1", "Read", "{}"), call(undefined, "c2", "Read", "{}")],
    ],
  ]
  for (const [name, calls] of NO_INDEX) {
    it(`does not resume after two calls ${name}`, async () => {
      const { response } = await streamTools(calls)
      const own: Message = { role: "assistant", content: response.blocks as Message["content"] }
      const next = await resumeWith(own, toolResult("c1"))
      expect(next.prefix_len).toBe(2)
      expect(next.prefix_hash).toBe("h1")
    })
  }

  it("does not throw on arguments that are too deep to compare", async () => {
    const depth = 90_000
    await streamTools([call(0, "c1", "Read", `{"a":${"[".repeat(depth)}${"]".repeat(depth)}}`)])
    expect((await resumeWith(toolUse("c1", "Read", {}), toolResult("c1"))).prefix_len).toBe(2)
  })

  it("does a full resend with no checkpoint, once, then resumes", async () => {
    await turn([user("a")], toolReply(STREAMED, done(2, "h1")))
    const history = [user("a"), toolUse("c1", "Read", { path: "b" }), toolResult("c1")]
    const second = await turn(history, textReply("ok", done(4, "h2")))
    expect(second.sent).toHaveLength(1)
    expectFullResend(second.first, 3)

    const third = await turn(
      [...history, assistant("ok"), user("next")],
      textReply("end", done(6, "h3")),
    )
    expect(third.sent).toHaveLength(1)
    expect(third.first.prefix_len).toBe(4)
    expect(third.first.prefix_hash).toBe("h2")
  })
})

describe("P4: a complete reply that the proxy did not store", () => {
  it("keeps a text reply, then resends all with all media", async () => {
    const one = await turn([imageUser()], textReply("one", done(2, "h1")))
    expect(mediaHashes(one.first)).toEqual([IMAGE_SHA])

    const history = [imageUser(), assistant("one"), user("b")]
    const two = await turn(history, textReply("two", NOTHING_STORED))
    expect(two.first.prefix_len).toBe(2)
    expect(two.sent).toHaveLength(1)
    expect(two.response).toMatchObject({ text: "two", stopReason: "end_turn", stopDetails: null })
    expect(getDeltaSession(SID)).toMatchObject({ inFlight: false, cacheDurable: false })

    const next = [...history, assistant("two"), user("c")]
    const three = await turn(next, textReply("three", done(6, "h3")))
    expect(three.sent).toHaveLength(1)
    expectFullResend(three.first, 5)
    expect(mediaHashes(three.first)).toEqual([IMAGE_SHA])

    const four = await turn(
      [...next, assistant("three"), user("d")],
      textReply("four", done(8, "h4")),
    )
    expect(four.first.prefix_len).toBe(6)
    expect(four.first.media).toEqual([])
  })

  it("keeps a tool call reply, then resends all with all media", async () => {
    const one = await turn(
      [imageUser()],
      toolReply([call(0, "c1", "Read", '{"path":"a"}')], NOTHING_STORED),
    )
    expect(one.sent).toHaveLength(1)
    expect(one.response.stopReason).toBe("tool_use")
    expect(one.response.blocks).toMatchObject([
      { type: "tool_use", id: "c1", name: "Read", input: { path: "a" } },
    ])

    const two = await turn(
      [imageUser(), toolUse("c1", "Read", { path: "a" }), toolResult("c1")],
      textReply("ok", done(4, "h2")),
    )
    expect(two.sent).toHaveLength(1)
    expectFullResend(two.first, 3)
    expect(mediaHashes(two.first)).toEqual([IMAGE_SHA])
  })

  it("keeps the reply when the upstream sent no finish_reason", async () => {
    const body = sse(chunk({ content: "hi" }), "[DONE]", NOTHING_STORED)
    const { response } = await turn([user("a")], body)
    expect(response).toMatchObject({ text: "hi", stopDetails: null })
  })

  it("stays a full resend for each turn while the proxy stores nothing", async () => {
    const history = [imageUser()]
    for (let i = 0; i < 4; i++) {
      const { first, sent, response } = await turn(history, textReply(`r${i}`, NOTHING_STORED))
      expect(sent).toHaveLength(1)
      expect(response.text).toBe(`r${i}`)
      expectFullResend(first, history.length)
      expect(mediaHashes(first)).toEqual([IMAGE_SHA])
      history.push(assistant(`r${i}`), user("more"))
    }
  })

  it("a fork keeps its reply and does not change the main session", async () => {
    await turn([imageUser()], textReply("one", done(2, "h1")))
    const history = [imageUser(), assistant("one"), user("b")]
    const main = startTurn(history, reply(textReply("two", done(4, "h2"))))
    const events = main.events[Symbol.asyncIterator]()
    await events.next()

    const fork = await turn([imageUser(), user("side")], textReply("side", NOTHING_STORED))
    expect(fork.first.session_id).toContain(":fork:")
    expect(fork.response.text).toBe("side")
    expectFullResend(fork.first, 2)
    expect(mediaHashes(fork.first)).toEqual([IMAGE_SHA])
    expect(getDeltaSession(SID)?.inFlight).toBe(true)

    while (!(await events.next()).done) {
      // Read the main turn to its end.
    }
    const next = await turn(
      [...history, assistant("two"), user("c")],
      textReply("three", done(6, "h3")),
    )
    expect(next.first.session_id).toBe(SID)
    expect(next.first.prefix_len).toBe(4)
    expect(next.first.prefix_hash).toBe("h2")
  })

  it("the main turn is not stored while a fork runs", async () => {
    await turn([imageUser()], textReply("one", done(2, "h1")))
    const history = [imageUser(), assistant("one"), user("b")]
    const main = startTurn(history, reply(textReply("two", NOTHING_STORED)))
    const events = main.events[Symbol.asyncIterator]()
    await events.next()
    await turn([user("side")], textReply("side", done(2, "hf")))
    while (!(await events.next()).done) {
      // Read the main turn to its end.
    }
    const next = await turn(
      [...history, assistant("two"), user("c")],
      textReply("three", done(6, "h3")),
    )
    expectFullResend(next.first, 5)
    expect(mediaHashes(next.first)).toEqual([IMAGE_SHA])
  })

  it("a rewind after it does not use an old checkpoint", async () => {
    const start = [imageUser(), assistant("one"), user("b")]
    await turn([imageUser()], textReply("one", done(2, "h1")))
    await turn(start, textReply("two", done(4, "h2")))
    await turn([...start, assistant("two"), user("c")], textReply("three", NOTHING_STORED))

    const rewound = await turn(
      [imageUser(), assistant("one"), user("other")],
      textReply("new", done(4, "h4")),
    )
    expect(rewound.sent).toHaveLength(1)
    expectFullResend(rewound.first, 3)
    expect(mediaHashes(rewound.first)).toEqual([IMAGE_SHA])
  })

  it("a rewound turn that is not stored gives a full resend next", async () => {
    const start = [imageUser(), assistant("one"), user("b")]
    await turn([imageUser()], textReply("one", done(2, "h1")))
    await turn(start, textReply("two", done(4, "h2")))

    const other = [imageUser(), assistant("one"), user("other")]
    const rewound = await turn(other, textReply("new", NOTHING_STORED))
    expect(rewound.first.prefix_len).toBe(2)
    expect(rewound.response.text).toBe("new")

    const next = await turn(
      [...other, assistant("new"), user("c")],
      textReply("end", done(6, "h5")),
    )
    expectFullResend(next.first, 5)
    expect(mediaHashes(next.first)).toEqual([IMAGE_SHA])
  })
})

describe("a tool call that the server refused (todo 035)", () => {
  /** The last chunk of an MTPLX server: the facts are next to `finish_reason`. */
  const refusedEnd = JSON.stringify({
    ...(JSON.parse(chunk({}, "stop")) as Record<string, unknown>),
    mtplx_stats: { tool_calls_dropped: 1, tool_calls_dropped_reason: "undeclared_parameter" },
  })
  const refused = (...end: string[]) =>
    sse(chunk({ role: "assistant", content: "notice" }), refusedEnd, "[DONE]", ...end)
  const NOT_RUN = { type: "tool_calls_not_run", message: "undeclared_parameter" }

  it("reaches the response as stopDetails, and the turn is stored", async () => {
    const one = await turn([user("a")], refused(done(2, "h1")))
    expect(one.response).toMatchObject({
      text: "notice",
      stopReason: "end_turn",
      stopDetails: NOT_RUN,
    })
    const two = await turn(
      [user("a"), assistant("notice"), user("again")],
      textReply("ok", done(4, "h2")),
    )
    expect(two.first.prefix_len).toBe(2)
    expect(two.response.stopDetails).toBeNull()
  })

  it("also when the end of the reply comes before delta.done", async () => {
    const body = new ReadableStream<Uint8Array>({
      async start(c) {
        const enc = new TextEncoder()
        c.enqueue(enc.encode(refused()))
        await Bun.sleep(80)
        c.enqueue(enc.encode(sse(done(2, "h1"))))
        c.close()
      },
    })
    const { events } = startTurn([user("a")], { ...reply(""), body })
    const stream = assembleStreamedResponse(events)
    let step = await stream.next()
    while (!step.done) step = await stream.next()
    expect(step.value.stopDetails).toEqual(NOT_RUN)
  })
})
