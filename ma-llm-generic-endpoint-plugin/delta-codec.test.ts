/**
 * Delta-proxy surface codec tests (`openai-chat-delta`).
 *
 * Pure unit tests: no live network. The fake network client returns a
 * canned delta SSE stream (chat chunks, `[DONE]`, then `delta.done`).
 */

import { createHash } from "node:crypto"
import { gzipSync } from "node:zlib"

import { beforeEach, describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import type { OpenAIChatRequestBody } from "@minimal-agent/core/plugin-api/llm/openai-chat"
import type { RunContext } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type {
  NetworkClient,
  NetworkRequestInput,
  NetworkResponse,
} from "@minimal-agent/core/plugin-api/net/types"

import { bootstrapGenericEndpoint, genericEndpointAdapter } from "./adapter.ts"
import {
  buildDeltaEnvelope,
  canonicalJson,
  clearDeltaSessions,
  commitDeltaTurn,
  conflictCode,
  DELTA_SURFACE_ID,
  getDeltaSession,
  messageFingerprint,
  openAIChatDeltaCodec,
  prefixHash,
  sha256Hex,
  validateDeltaRequest,
} from "./delta-codec.ts"
import { parseDeltaSse } from "./delta-sse.ts"
import type { ModelEntry } from "./lib/host-types.ts"
import { makeTestRegistry } from "./lib/test-registry.ts"

const RATE = {
  inputUSD: 1,
  outputUSD: 2,
  cacheWriteUSD: 0,
  cacheReadUSD: 0,
  webSearchPerCallUSD: 0,
}

function sseStream(raw: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(raw)
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

function mockResponse(body: string, status = 200): NetworkResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(),
    body: sseStream(body),
    transport: { id: "test" },
    async text() {
      return body
    },
    async json() {
      return JSON.parse(body)
    },
  }
}

function setEnv(env: Record<string, string | undefined>): () => void {
  const keys = ["MINIMAL_AGENT_ENDPOINT", "MINIMAL_AGENT_FORMAT"]
  const prev: Record<string, string | undefined> = {}
  for (const k of keys) prev[k] = process.env[k]
  for (const k of keys) delete process.env[k]
  for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v
  return () => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k]
      else process.env[k] = prev[k]
    }
  }
}

function makeModel(): ModelEntry {
  return {
    id: "delta-model",
    providerId: "generic-endpoint",
    surfaceId: DELTA_SURFACE_ID,
    displayName: "delta-model",
    capabilities: openAIChatDeltaCodec.defaultCapabilities,
    pricing: RATE,
    vendorIds: { firstParty: "delta-model" },
  }
}

function makeReq(text: string): CanonicalRequest {
  return {
    modelId: "delta-model",
    messages: [{ role: "user", content: [{ type: "text", text }] }],
  }
}

function chatChunk(content: string): string {
  return JSON.stringify({
    id: "c1",
    object: "chat.completion.chunk",
    created: 1,
    model: "delta-model",
    choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
  })
}

function stopChunk(): string {
  return JSON.stringify({
    id: "c1",
    object: "chat.completion.chunk",
    created: 1,
    model: "delta-model",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 1 },
  })
}

function deltaStream(done: { prefix_hash: string; prefix_len: number } | undefined): string {
  const lines = [`data: ${chatChunk("hi")}`, `data: ${stopChunk()}`, "data: [DONE]"]
  if (done) {
    lines.push(`data: ${JSON.stringify({ type: "delta.done", turn_id: "t", ...done })}`)
  }
  return `${lines.join("\n\n")}\n\n`
}

async function drain(events: AsyncIterable<CanonicalEvent>): Promise<CanonicalEvent[]> {
  const out: CanonicalEvent[] = []
  for await (const ev of events) out.push(ev)
  return out
}

function joinedText(events: CanonicalEvent[]): string {
  return events
    .filter((e): e is CanonicalEvent & { type: "text_delta" } => e.type === "text_delta")
    .map((e) => e.text)
    .join("")
}

beforeEach(() => {
  clearDeltaSessions()
})

describe("delta codec helpers", () => {
  it("canonicalJson sorts keys and skips undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, undefined] } })).toBe(
      '{"a":{"c":[3,null],"d":2},"b":1}',
    )
  })

  it("prefixHash is the sha256 of the canonical JSON of the messages", () => {
    const messages = [{ role: "user", content: "hello" }]
    const expected = createHash("sha256").update(canonicalJson(messages), "utf8").digest("hex")
    expect(prefixHash(messages)).toBe(expected)
    expect(prefixHash(messages)).toHaveLength(64)
    expect(messageFingerprint(messages[0])).toBe(sha256Hex(canonicalJson(messages[0])))
  })

  it("conflictCode reads error.code and falls back to http_<status>", () => {
    expect(conflictCode(409, '{"error":{"code":"prefix_mismatch"}}')).toBe("prefix_mismatch")
    expect(conflictCode(409, "not json")).toBe("http_409")
  })
})

describe("buildDeltaEnvelope", () => {
  const body: OpenAIChatRequestBody = {
    model: "delta-model",
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "hello" },
    ],
  }

  it("sends the full history with prefix_len 0 when there is no state", () => {
    const env = buildDeltaEnvelope(body, "s1", "t1", undefined)
    expect(env.canon).toBe(1)
    expect(env.session_id).toBe("s1")
    expect(env.turn_id).toBe("t1")
    expect(env.prefix_len).toBe(0)
    expect(env.prefix_hash).toBe("")
    expect(env.messages).toEqual(body.messages)
    expect(env.media).toEqual([])
    expect(env.stream).toBe(true)
    expect(env.model).toBe("delta-model")
  })

  it("sends only the tail when the clean state matches the prefix", () => {
    const state = {
      serverPrefixHash: "abc",
      serverPrefixLen: 2,
      sentFingerprints: [
        messageFingerprint(body.messages[0]),
        messageFingerprint(body.messages[1]),
      ],
      sentMedia: new Set<string>(),
      inFlight: false,
      dirty: false,
      checkpoints: new Map<number, string>(),
    }
    const env = buildDeltaEnvelope(body, "s1", "t2", state)
    expect(env.prefix_len).toBe(2)
    expect(env.prefix_hash).toBe("abc")
    expect(env.messages).toEqual([])
  })

  it("sends the full history when the state is dirty", () => {
    const state = {
      serverPrefixHash: "abc",
      serverPrefixLen: 1,
      sentFingerprints: [messageFingerprint(body.messages[0])],
      sentMedia: new Set<string>(),
      inFlight: false,
      dirty: true,
      checkpoints: new Map<number, string>(),
    }
    const env = buildDeltaEnvelope(body, "s1", "t3", state)
    expect(env.prefix_len).toBe(0)
    expect(env.prefix_hash).toBe("")
    expect(env.messages).toEqual(body.messages)
  })
})

describe("commitDeltaTurn", () => {
  const messages = [{ role: "user", content: "hello" }]

  it("stores the server prefix after delta.done", () => {
    commitDeltaTurn("s2", messages, {
      type: "delta.done",
      turn_id: "t",
      prefix_hash: "h",
      prefix_len: 1,
    })
    const state = getDeltaSession("s2")
    expect(state?.serverPrefixHash).toBe("h")
    expect(state?.serverPrefixLen).toBe(1)
    expect(state?.dirty).toBe(false)
  })

  it("marks the session dirty when delta.done is missing", () => {
    commitDeltaTurn("s3", messages, {
      type: "delta.done",
      turn_id: "t",
      prefix_hash: "h",
      prefix_len: 1,
    })
    commitDeltaTurn("s3", messages, undefined)
    expect(getDeltaSession("s3")?.dirty).toBe(true)
  })
})

describe("delta adapter run", () => {
  it("streams chat chunks, captures delta.done, and commits the prefix", async () => {
    const restore = setEnv({
      MINIMAL_AGENT_ENDPOINT: "http://localhost:8787",
      MINIMAL_AGENT_FORMAT: DELTA_SURFACE_ID,
    })
    try {
      const registry = makeTestRegistry()
      bootstrapGenericEndpoint({
        models: registry.models,
        providers: registry.providers,
        surfaceCodecs: (() => {
          const byId = new Map<string, typeof openAIChatDeltaCodec>()
          return {
            register(c) {
              byId.set(c.surfaceId, c as typeof openAIChatDeltaCodec)
            },
            find(id) {
              return byId.get(id)
            },
            list() {
              return [...byId.values()]
            },
          }
        })(),
      })
      const calls: NetworkRequestInput[] = []
      const networkClient: NetworkClient = {
        async request(input) {
          calls.push(input)
          return mockResponse(deltaStream({ prefix_hash: "h1", prefix_len: 2 }))
        },
      }
      const ctx: RunContext = {
        auth: { kind: "custom", headers: {} },
        sessionId: "sess-1",
        networkClient,
      }
      const events = await drain(genericEndpointAdapter.run(makeReq("hello"), makeModel(), ctx))
      expect(joinedText(events)).toBe("hi")
      expect(calls).toHaveLength(1)
      expect(calls[0]?.url).toBe("http://localhost:8787/v1/delta/chat/completions")
      const sent = JSON.parse(String(calls[0]?.body)) as Record<string, unknown>
      expect(sent.canon).toBe(1)
      expect(sent.prefix_len).toBe(0)
      expect(sent.session_id).toBe("sess-1")
      expect(getDeltaSession("sess-1")?.serverPrefixHash).toBe("h1")
      expect(getDeltaSession("sess-1")?.dirty).toBe(false)
    } finally {
      restore()
    }
  })

  it("retries inline on 409 session_unknown with a full resend", async () => {
    const restore = setEnv({
      MINIMAL_AGENT_ENDPOINT: "http://localhost:8787",
      MINIMAL_AGENT_FORMAT: DELTA_SURFACE_ID,
    })
    try {
      const registry = makeTestRegistry()
      bootstrapGenericEndpoint({
        models: registry.models,
        providers: registry.providers,
        surfaceCodecs: (() => {
          const byId = new Map<string, typeof openAIChatDeltaCodec>()
          return {
            register(c) {
              byId.set(c.surfaceId, c as typeof openAIChatDeltaCodec)
            },
            find(id) {
              return byId.get(id)
            },
            list() {
              return [...byId.values()]
            },
          }
        })(),
      })
      const calls: NetworkRequestInput[] = []
      const networkClient: NetworkClient = {
        async request(input) {
          calls.push(input)
          if (calls.length === 1) {
            return mockResponse('{"error":{"code":"session_unknown"}}', 409)
          }
          return mockResponse(deltaStream({ prefix_hash: "h2", prefix_len: 2 }))
        },
      }
      const ctx: RunContext = {
        auth: { kind: "custom", headers: {} },
        sessionId: "sess-2",
        networkClient,
      }
      const events = await drain(genericEndpointAdapter.run(makeReq("hello"), makeModel(), ctx))
      expect(joinedText(events)).toBe("hi")
      expect(calls).toHaveLength(2)
      const retry = JSON.parse(String(calls[1]?.body)) as Record<string, unknown>
      expect(retry.prefix_len).toBe(0)
      expect(getDeltaSession("sess-2")?.serverPrefixHash).toBe("h2")
    } finally {
      restore()
    }
  })
})

// ---------------------------------------------------------------------------
// A9 review tests: retries, forks, failure cleanup, SSE reader, checkpoints.
// ---------------------------------------------------------------------------

function makeRegistry(): ReturnType<typeof makeTestRegistry> {
  const registry = makeTestRegistry()
  bootstrapGenericEndpoint({
    models: registry.models,
    providers: registry.providers,
    surfaceCodecs: (() => {
      const byId = new Map<string, typeof openAIChatDeltaCodec>()
      return {
        register(c) {
          byId.set(c.surfaceId, c as typeof openAIChatDeltaCodec)
        },
        find(id) {
          return byId.get(id)
        },
        list() {
          return [...byId.values()]
        },
      }
    })(),
  })
  return registry
}

function makeClient(
  handler: (input: NetworkRequestInput, call: number) => NetworkResponse | Promise<NetworkResponse>,
): { client: NetworkClient; calls: NetworkRequestInput[] } {
  const calls: NetworkRequestInput[] = []
  const client: NetworkClient = {
    async request(input) {
      calls.push(input)
      return handler(input, calls.length)
    },
  }
  return { client, calls }
}

function makeCtx(client: NetworkClient, sessionId: string): RunContext {
  return { auth: { kind: "custom", headers: {} }, sessionId, networkClient: client }
}

function sentBody(call: NetworkRequestInput | undefined): Record<string, unknown> {
  return JSON.parse(String(call?.body)) as Record<string, unknown>
}

async function withEnv<T>(fn: () => Promise<T>): Promise<T> {
  const restore = setEnv({
    MINIMAL_AGENT_ENDPOINT: "http://localhost:8787",
    MINIMAL_AGENT_FORMAT: DELTA_SURFACE_ID,
  })
  try {
    return await fn()
  } finally {
    restore()
  }
}

function userMsg(text: string): CanonicalRequest["messages"][number] {
  return { role: "user", content: [{ type: "text", text }] }
}

function assistantMsg(text: string): CanonicalRequest["messages"][number] {
  return { role: "assistant", content: [{ type: "text", text }] }
}

function imageUserMsg(text: string, image: string): CanonicalRequest["messages"][number] {
  return {
    role: "user",
    content: [
      { type: "text", text },
      {
        type: "image",
        source: { kind: "base64", mediaType: "image/png", data: image },
      },
    ],
  }
}

describe("delta turns and prefix", () => {
  it("turn 1 full, turn 2 tail, turn 3 no media for a repeated image", async () => {
    await withEnv(async () => {
      makeRegistry()
      const image = "iVBORw0KGgo="
      const { client, calls } = makeClient((_input, call) => {
        return mockResponse(
          deltaStream({ prefix_hash: `h${call}`, prefix_len: call === 1 ? 2 : 4 }),
        )
      })
      const ctx = makeCtx(client, "sess-turns")
      const req1: CanonicalRequest = { modelId: "delta-model", messages: [userMsg("hi")] }
      await drain(genericEndpointAdapter.run(req1, makeModel(), ctx))
      expect(sentBody(calls[0]).prefix_len).toBe(0)

      const req2: CanonicalRequest = {
        modelId: "delta-model",
        messages: [userMsg("hi"), assistantMsg("hi"), userMsg("again")],
      }
      // The server appends its own assistant message after the sent tail.
      await drain(genericEndpointAdapter.run(req2, makeModel(), ctx))
      const b2 = sentBody(calls[1])
      expect(b2.prefix_len).toBe(2)
      expect(b2.prefix_hash).toBe("h1")
      expect((b2.messages as unknown[]).length).toBe(1)

      const req3: CanonicalRequest = {
        modelId: "delta-model",
        messages: [
          userMsg("hi"),
          assistantMsg("hi"),
          userMsg("again"),
          assistantMsg("hi"),
          imageUserMsg("look", image),
        ],
      }
      await drain(genericEndpointAdapter.run(req3, makeModel(), ctx))
      const b3 = sentBody(calls[2])
      expect(b3.prefix_len).toBe(4)
      // The new image in the tail is uploaded; the earlier image is not repeated.
      expect((b3.media as unknown[]).length).toBe(1)
      const tail = b3.messages as Array<{ content: Array<{ type: string }> }>
      expect(tail.some((m) => m.content.some((p) => p.type === "image_ref"))).toBe(true)
    })
  })

  it("rewinds to a checkpoint when the prefix diverges", () => {
    const sent = [
      { role: "user", content: "a" },
      { role: "assistant", content: "b" },
      { role: "user", content: "c" },
    ]
    commitDeltaTurn("sess-cp", sent, {
      type: "delta.done",
      turn_id: "t",
      prefix_hash: "h3",
      prefix_len: 3,
    })
    const state = getDeltaSession("sess-cp")
    expect(state).toBeDefined()
    if (!state) return
    state.checkpoints.set(2, "h2")
    const body: OpenAIChatRequestBody = {
      model: "delta-model",
      messages: [
        { role: "user", content: "a" },
        { role: "assistant", content: "b" },
        { role: "user", content: "other" },
      ],
    }
    const env = buildDeltaEnvelope(body, "sess-cp", "t2", state)
    expect(env.prefix_len).toBe(2)
    expect(env.prefix_hash).toBe("h2")
  })
})

describe("delta retries", () => {
  it("422 media_missing retries the tail with media, then full on attempt 1", async () => {
    await withEnv(async () => {
      makeRegistry()
      const image = "iVBORw0KGgo="
      const { client, calls } = makeClient((_input, call) => {
        if (call === 1) return mockResponse('{"error":{"code":"media_missing"}}', 422)
        if (call === 2) return mockResponse('{"error":{"code":"media_missing"}}', 422)
        return mockResponse(deltaStream({ prefix_hash: "hx", prefix_len: 2 }))
      })
      const ctx = makeCtx(client, "sess-media")
      const req: CanonicalRequest = {
        modelId: "delta-model",
        messages: [imageUserMsg("hi", image)],
      }
      const events = await drain(genericEndpointAdapter.run(req, makeModel(), ctx))
      expect(joinedText(events)).toBe("hi")
      expect(calls).toHaveLength(3)
      expect((sentBody(calls[1]).media as unknown[]).length).toBe(1)
      expect((sentBody(calls[2]).media as unknown[]).length).toBe(1)
    })
  })

  it("409 prefix_mismatch resends full and 409 turn_in_flight retries once", async () => {
    await withEnv(async () => {
      makeRegistry()
      const { client, calls } = makeClient((_input, call) => {
        if (call === 1) return mockResponse('{"error":{"code":"prefix_mismatch"}}', 409)
        return mockResponse(deltaStream({ prefix_hash: "hm", prefix_len: 2 }))
      })
      const ctx = makeCtx(client, "sess-retry")
      const events = await drain(
        genericEndpointAdapter.run(
          { modelId: "delta-model", messages: [userMsg("hi")] },
          makeModel(),
          ctx,
        ),
      )
      expect(joinedText(events)).toBe("hi")
      expect(calls).toHaveLength(2)
      expect(sentBody(calls[1]).prefix_len).toBe(0)

      const { client: c2, calls: calls2 } = makeClient((_input, call) => {
        if (call === 1) return mockResponse('{"error":{"code":"turn_in_flight"}}', 409)
        return mockResponse(deltaStream({ prefix_hash: "hi", prefix_len: 2 }))
      })
      const ctx2 = makeCtx(c2, "sess-flight")
      const events2 = await drain(
        genericEndpointAdapter.run(
          { modelId: "delta-model", messages: [userMsg("hi")] },
          makeModel(),
          ctx2,
        ),
      )
      expect(joinedText(events2)).toBe("hi")
      expect(calls2).toHaveLength(2)

      const { client: c3, calls: calls3 } = makeClient(() =>
        mockResponse('{"error":{"code":"turn_in_flight"}}', 409),
      )
      const ctx3 = makeCtx(c3, "sess-flight2")
      await expect(async () => {
        for await (const _ of genericEndpointAdapter.run(
          { modelId: "delta-model", messages: [userMsg("hi")] },
          makeModel(),
          ctx3,
        ))
          void _
      }).toThrow()
      expect(calls3).toHaveLength(2)
    })
  })

  it("stops after 2 retries and does not retry an upstream 422", async () => {
    await withEnv(async () => {
      makeRegistry()
      const { client, calls } = makeClient(() =>
        mockResponse('{"error":{"code":"session_unknown"}}', 409),
      )
      const ctx = makeCtx(client, "sess-cap")
      await expect(async () => {
        for await (const _ of genericEndpointAdapter.run(
          { modelId: "delta-model", messages: [userMsg("hi")] },
          makeModel(),
          ctx,
        ))
          void _
      }).toThrow()
      expect(calls).toHaveLength(3)

      const { client: c2, calls: calls2 } = makeClient(() =>
        mockResponse('{"error":{"code":"unprocessable"}}', 422),
      )
      const ctx2 = makeCtx(c2, "sess-upstream")
      await expect(async () => {
        for await (const _ of genericEndpointAdapter.run(
          { modelId: "delta-model", messages: [userMsg("hi")] },
          makeModel(),
          ctx2,
        ))
          void _
      }).toThrow()
      expect(calls2).toHaveLength(1)
    })
  })
})

describe("delta failure cleanup", () => {
  it("request() throw clears inFlight and marks dirty", async () => {
    await withEnv(async () => {
      makeRegistry()
      const { client } = makeClient(() => {
        throw new Error("network down")
      })
      const ctx = makeCtx(client, "sess-fail1")
      await expect(async () => {
        for await (const _ of genericEndpointAdapter.run(
          { modelId: "delta-model", messages: [userMsg("hi")] },
          makeModel(),
          ctx,
        ))
          void _
      }).toThrow()
      expect(getDeltaSession("sess-fail1")?.inFlight).toBe(false)
      expect(getDeltaSession("sess-fail1")?.dirty).toBe(true)
    })
  })

  it("response.text() throw clears inFlight and marks dirty", async () => {
    await withEnv(async () => {
      makeRegistry()
      const bad: NetworkResponse = {
        status: 409,
        ok: false,
        headers: new Headers(),
        body: sseStream(""),
        transport: { id: "test" },
        async text() {
          throw new Error("body lost")
        },
        async json<T = unknown>() {
          return {} as T
        },
      }
      const { client } = makeClient(() => bad)
      const ctx = makeCtx(client, "sess-fail2")
      await expect(async () => {
        for await (const _ of genericEndpointAdapter.run(
          { modelId: "delta-model", messages: [userMsg("hi")] },
          makeModel(),
          ctx,
        ))
          void _
      }).toThrow()
      expect(getDeltaSession("sess-fail2")?.inFlight).toBe(false)
      expect(getDeltaSession("sess-fail2")?.dirty).toBe(true)
    })
  })

  it("early break clears inFlight and marks dirty", async () => {
    await withEnv(async () => {
      makeRegistry()
      const { client } = makeClient(() =>
        mockResponse(deltaStream({ prefix_hash: "h", prefix_len: 2 })),
      )
      const ctx = makeCtx(client, "sess-fail3")
      for await (const _ of genericEndpointAdapter.run(
        { modelId: "delta-model", messages: [userMsg("hi")] },
        makeModel(),
        ctx,
      )) {
        break
      }
      expect(getDeltaSession("sess-fail3")?.inFlight).toBe(false)
      expect(getDeltaSession("sess-fail3")?.dirty).toBe(true)
    })
  })

  it("mid-stream error marks dirty", async () => {
    await withEnv(async () => {
      makeRegistry()
      const raw = `data: ${chatChunk("hi")}\n\ndata: not-json\n\n`
      const { client } = makeClient(() => ({
        ...mockResponse(raw),
        body: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode(raw))
            c.error(new Error("stream broke"))
          },
        }),
      }))
      const ctx = makeCtx(client, "sess-fail4")
      await expect(async () => {
        for await (const _ of genericEndpointAdapter.run(
          { modelId: "delta-model", messages: [userMsg("hi")] },
          makeModel(),
          ctx,
        ))
          void _
      }).toThrow()
      expect(getDeltaSession("sess-fail4")?.dirty).toBe(true)
    })
  })
})

describe("delta fork isolation", () => {
  it("a concurrent turn uses a fork wire session and does not commit", async () => {
    await withEnv(async () => {
      makeRegistry()
      const { client, calls } = makeClient((_input, call) => {
        return mockResponse(deltaStream({ prefix_hash: `hf${call}`, prefix_len: 2 }))
      })
      const ctx = makeCtx(client, "sess-fork")
      const reqA: CanonicalRequest = { modelId: "delta-model", messages: [userMsg("a")] }
      const reqB: CanonicalRequest = { modelId: "delta-model", messages: [userMsg("b")] }
      const first = genericEndpointAdapter.run(reqA, makeModel(), ctx)
      const it1 = first[Symbol.asyncIterator]()
      await it1.next()
      const eventsB = await drain(genericEndpointAdapter.run(reqB, makeModel(), ctx))
      expect(joinedText(eventsB)).toBe("hi")
      const bB = sentBody(calls[1])
      expect(String(bB.session_id)).toContain(":fork:")
      while (!(await it1.next()).done) {
        // drain
      }
      expect(getDeltaSession("sess-fork")?.serverPrefixHash).toBe("hf1")
    })
  })
})

describe("delta-sse reader", () => {
  function bytes(s: string): Uint8Array {
    return new TextEncoder().encode(s)
  }

  async function collect(stream: ReadableStream<Uint8Array>, encoding: string | null = null) {
    let done: unknown
    const chunks: unknown[] = []
    for await (const c of parseDeltaSse(stream, encoding, (d) => {
      done = d
    })) {
      chunks.push(c)
    }
    return { chunks, done }
  }

  it("handles CRLF, data: without space, split chunks, and swallows delta.done", async () => {
    const raw = [
      `data:${chatChunk("a")}\r\n\r\n`,
      `data: ${chatChunk("b")}\r\n\r\n`,
      "data: [DONE]\r\n\r\n",
      `data: ${JSON.stringify({ type: "delta.done", turn_id: "t", prefix_hash: "h", prefix_len: 2 })}\r\n\r\n`,
    ].join("")
    const b = bytes(raw)
    const parts = [b.slice(0, 5), b.slice(5, 40), b.slice(40)]
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (const p of parts) c.enqueue(p)
        c.close()
      },
    })
    const { chunks, done } = await collect(stream)
    expect(chunks).toHaveLength(2)
    expect(done).toEqual({ type: "delta.done", turn_id: "t", prefix_hash: "h", prefix_len: 2 })
  })

  it("decodes gzip even when the first chunk is the 1-byte magic prefix", async () => {
    const raw = `data: ${chatChunk("z")}\n\ndata: [DONE]\n\n`
    const gz = gzipSync(bytes(raw))
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(gz.slice(0, 1))
        c.enqueue(gz.slice(1))
        c.close()
      },
    })
    const { chunks } = await collect(stream, "gzip")
    expect(chunks).toHaveLength(1)
  })

  it("cancels the upstream on early break", async () => {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes(`data: ${chatChunk("x")}\n\n`))
        c.enqueue(bytes(`data: ${chatChunk("y")}\n\n`))
      },
      cancel() {
        cancelled = true
      },
    })
    for await (const _ of parseDeltaSse(stream, null, () => {})) {
      break
    }
    expect(cancelled).toBe(true)
  })
})

describe("delta validation and tags", () => {
  it("validateDeltaRequest accepts a plain request and rejects previousResponseId", () => {
    const model = makeModel()
    expect(
      validateDeltaRequest({ modelId: "delta-model", messages: [userMsg("hi")] }, model).ok,
    ).toBe(true)
    const res = validateDeltaRequest(
      { modelId: "delta-model", messages: [userMsg("hi")], previousResponseId: "r1" },
      model,
    )
    expect(res.ok).toBe(false)
  })

  it("default tags omit llm-stream", () => {
    expect(openAIChatDeltaCodec.defaultTags).not.toContain("llm-stream")
  })
})
