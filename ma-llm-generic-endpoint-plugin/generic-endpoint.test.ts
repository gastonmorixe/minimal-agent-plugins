/**
 * Generic endpoint provider tests.
 *
 * Exercises endpoint normalization, config reading, ad-hoc model registration,
 * and adapter delegation to a mock SurfaceCodec + mock network client. No live
 * network.
 */

import { describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import { defaultCapabilities } from "@minimal-agent/core/plugin-api/llm/capabilities"
import type { RunContext } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type {
  SurfaceCodec,
  SurfaceCodecRegistry,
} from "@minimal-agent/core/plugin-api/llm/surface-codec"
import type {
  NetworkClient,
  NetworkRequestInput,
  NetworkResponse,
} from "@minimal-agent/core/plugin-api/net/types"

import {
  bootstrapGenericEndpoint,
  genericEndpointAdapter,
  registerGenericEndpointAdHocModel,
} from "./adapter.ts"
import { normalizeEndpoint, readGenericEndpointConfig } from "./config.ts"
import type { ModelEntry } from "./lib/host-types.ts"
import { makeTestRegistry } from "./lib/test-registry.ts"

const RATE = {
  inputUSD: 1,
  outputUSD: 2,
  cacheWriteUSD: 0,
  cacheReadUSD: 0,
  webSearchPerCallUSD: 0,
}

function makeCodecRegistry(codecs: SurfaceCodec[]): SurfaceCodecRegistry {
  const byId = new Map(codecs.map((c) => [c.surfaceId, c]))
  return {
    register(c) {
      byId.set(c.surfaceId, c)
    },
    find(id) {
      return byId.get(id)
    },
    list() {
      return [...byId.values()]
    },
  }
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
  const keys = [
    "MINIMAL_AGENT_ENDPOINT",
    "MINIMAL_AGENT_FORMAT",
    "MINIMAL_AGENT_SURFACE",
    "MINIMAL_AGENT_PROVIDER_MODEL",
    "MINIMAL_AGENT_EFFORT_LEVELS",
    "MINIMAL_AGENT_PROXY_KEY",
    "MINIMAL_AGENT_PROXY_UPSTREAM",
  ]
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

describe("normalizeEndpoint", () => {
  it("appends the default path to a base URL", () => {
    expect(normalizeEndpoint("http://localhost:1234", "/v1/chat/completions")).toBe(
      "http://localhost:1234/v1/chat/completions",
    )
  })

  it("keeps a full endpoint that already has the path", () => {
    expect(
      normalizeEndpoint("http://localhost:1234/v1/chat/completions", "/v1/chat/completions"),
    ).toBe("http://localhost:1234/v1/chat/completions")
  })

  it("strips trailing slashes before appending", () => {
    expect(normalizeEndpoint("http://localhost:1234/", "/v1/chat/completions")).toBe(
      "http://localhost:1234/v1/chat/completions",
    )
  })
})

describe("readGenericEndpointConfig", () => {
  it("requires an endpoint", () => {
    const restore = setEnv({ MINIMAL_AGENT_FORMAT: "openai-chat-completions" })
    try {
      expect(() => readGenericEndpointConfig()).toThrow(/missing --endpoint/)
    } finally {
      restore()
    }
  })

  it("requires a format", () => {
    const restore = setEnv({ MINIMAL_AGENT_ENDPOINT: "http://localhost:1234" })
    try {
      expect(() => readGenericEndpointConfig()).toThrow(/missing --format/)
    } finally {
      restore()
    }
  })

  it("reads --surface alias and provider-model", () => {
    const restore = setEnv({
      MINIMAL_AGENT_ENDPOINT: "http://localhost:1234",
      MINIMAL_AGENT_SURFACE: "openai-chat-completions",
      MINIMAL_AGENT_PROVIDER_MODEL: "qwen2.5",
    })
    try {
      expect(readGenericEndpointConfig()).toEqual({
        endpoint: "http://localhost:1234",
        format: "openai-chat-completions",
        providerModel: "qwen2.5",
      })
    } finally {
      restore()
    }
  })
})

describe("generic endpoint adapter", () => {
  it("registers an ad-hoc model using codec defaults and provider-model", () => {
    const restore = setEnv({
      MINIMAL_AGENT_ENDPOINT: "http://localhost:1234",
      MINIMAL_AGENT_FORMAT: "mock-surface",
      MINIMAL_AGENT_PROVIDER_MODEL: "wire-model",
    })
    try {
      const codec: SurfaceCodec = {
        surfaceId: "mock-surface",
        displayName: "Mock",
        defaultPath: "/v1/chat/completions",
        defaultCapabilities: defaultCapabilities(),
        defaultPricing: RATE,
        defaultTags: ["mock", "generic"],
        validate: () => ({ ok: true, errors: [] }),
        buildRequest: ({ endpoint }) => ({ label: "mock", method: "POST", url: endpoint }),
        async *translateStream() {},
      }
      const registry = makeTestRegistry()
      bootstrapGenericEndpoint({
        models: registry.models,
        providers: registry.providers,
        surfaceCodecs: makeCodecRegistry([codec]),
      })
      registerGenericEndpointAdHocModel("local-model")
      const model = registry.resolveModel("local-model")
      expect(model.providerId).toBe("generic-endpoint")
      expect(model.surfaceId).toBe("mock-surface")
      expect(model.pricing).toEqual(RATE)
      expect(model.tags).toEqual(["mock", "generic"])
      expect(model.vendorIds?.firstParty).toBe("wire-model")
      // No effort ladder configured → codec default caps unchanged.
      expect(model.capabilities.effort.levels).toEqual(defaultCapabilities().effort.levels)
    } finally {
      restore()
    }
  })

  it("advertises the configured effort ladder on the ad-hoc model", () => {
    const restore = setEnv({
      MINIMAL_AGENT_ENDPOINT: "http://localhost:1234",
      MINIMAL_AGENT_FORMAT: "mock-surface",
      MINIMAL_AGENT_EFFORT_LEVELS: "low,medium,high",
    })
    try {
      const codec: SurfaceCodec = {
        surfaceId: "mock-surface",
        displayName: "Mock",
        defaultPath: "/v1/chat/completions",
        defaultCapabilities: defaultCapabilities(),
        defaultPricing: RATE,
        validate: () => ({ ok: true, errors: [] }),
        buildRequest: ({ endpoint }) => ({ label: "mock", method: "POST", url: endpoint }),
        async *translateStream() {},
      }
      const registry = makeTestRegistry()
      bootstrapGenericEndpoint({
        models: registry.models,
        providers: registry.providers,
        surfaceCodecs: makeCodecRegistry([codec]),
      })
      registerGenericEndpointAdHocModel("local-model")
      const model = registry.resolveModel("local-model")
      expect(model.capabilities.effort.levels).toEqual(["low", "medium", "high"])
      expect(model.capabilities.effort.default).toBe("high")
    } finally {
      restore()
    }
  })

  it("delegates run to the selected codec against the normalized endpoint", async () => {
    const restore = setEnv({
      MINIMAL_AGENT_ENDPOINT: "http://localhost:1234",
      MINIMAL_AGENT_FORMAT: "mock-surface",
    })
    try {
      let builtEndpoint = ""
      const codec: SurfaceCodec = {
        surfaceId: "mock-surface",
        displayName: "Mock",
        defaultPath: "/v1/chat/completions",
        defaultCapabilities: defaultCapabilities(),
        defaultPricing: RATE,
        validate: () => ({ ok: true, errors: [] }),
        buildRequest: ({ endpoint }): NetworkRequestInput => {
          builtEndpoint = endpoint
          return { label: "mock", method: "POST", url: endpoint, body: "{}" }
        },
        async *translateStream() {
          yield {
            type: "message_start",
            messageId: "m",
            modelId: "local-model",
            initialUsage: { inputTokens: 0, outputTokens: 0 },
          }
          yield { type: "message_stop" }
        },
      }
      const registry = makeTestRegistry()
      bootstrapGenericEndpoint({
        models: registry.models,
        providers: registry.providers,
        surfaceCodecs: makeCodecRegistry([codec]),
      })

      let requested: NetworkRequestInput | undefined
      const networkClient: NetworkClient = {
        async request(input) {
          requested = input
          return mockResponse("data: [DONE]\n\n")
        },
      }
      const model: ModelEntry = {
        id: "local-model",
        providerId: "generic-endpoint",
        surfaceId: "mock-surface",
        displayName: "local-model",
        capabilities: defaultCapabilities(),
        pricing: RATE,
        vendorIds: { firstParty: "local-model" },
      }
      const req: CanonicalRequest = { modelId: "local-model", messages: [] }
      const ctx: RunContext = {
        auth: { kind: "custom", headers: {} },
        sessionId: "",
        networkClient,
      }
      const events: CanonicalEvent[] = []
      for await (const ev of genericEndpointAdapter.run(req, model, ctx)) events.push(ev)

      expect(builtEndpoint).toBe("http://localhost:1234/v1/chat/completions")
      expect(requested?.url).toBe("http://localhost:1234/v1/chat/completions")
      expect(events.map((e) => e.type)).toEqual(["message_start", "message_stop"])
    } finally {
      restore()
    }
  })

  it("throws a helpful error for an unknown format", async () => {
    const restore = setEnv({
      MINIMAL_AGENT_ENDPOINT: "http://localhost:1234",
      MINIMAL_AGENT_FORMAT: "does-not-exist",
    })
    try {
      const registry = makeTestRegistry()
      bootstrapGenericEndpoint({
        models: registry.models,
        providers: registry.providers,
        surfaceCodecs: makeCodecRegistry([]),
      })
      const model: ModelEntry = {
        id: "local-model",
        providerId: "generic-endpoint",
        surfaceId: "x",
        displayName: "local-model",
        capabilities: defaultCapabilities(),
        pricing: RATE,
      }
      const req: CanonicalRequest = { modelId: "local-model", messages: [] }
      const ctx: RunContext = { auth: { kind: "custom", headers: {} }, sessionId: "" }
      await expect(async () => {
        for await (const _ of genericEndpointAdapter.run(req, model, ctx)) void _
      }).toThrow(/unknown format "does-not-exist"/)
    } finally {
      restore()
    }
  })
})

describe("delta proxy headers", () => {
  const PROXY_KEY = "delta-proxy-secret-0123456789abcdef"
  const PROVIDER_KEY = "test-provider-key"

  /** Options for {@link runOnce}. */
  interface RunOnceOptions {
    /** Extra headers that the codec adds (for example from `--auth-header`). */
    readonly codecHeaders?: Record<string, string>
    /**
     * Answer the first wire call with a 409. The codec `onRetryableError`
     * then gives a new request with no headers.
     */
    readonly retryOnce?: boolean
  }

  /** Run one request through the adapter. Return the wire and debug headers. */
  async function runOnce(
    env: Record<string, string>,
    opts: RunOnceOptions = {},
  ): Promise<{
    wire: Record<string, string>
    wires: Record<string, string>[]
    urls: string[]
    logged: Record<string, string>
    lines: string[]
  }> {
    const restore = setEnv({
      MINIMAL_AGENT_ENDPOINT: "https://delta-proxy.example.com/v1",
      MINIMAL_AGENT_FORMAT: "mock-surface",
      ...env,
    })
    try {
      const codec: SurfaceCodec & {
        onRetryableError?: () => NetworkRequestInput | undefined
      } = {
        surfaceId: "mock-surface",
        displayName: "Mock",
        defaultPath: "/v1/chat/completions",
        defaultCapabilities: defaultCapabilities(),
        defaultPricing: RATE,
        validate: () => ({ ok: true, errors: [] }),
        buildRequest: ({ endpoint, auth }): NetworkRequestInput => ({
          label: "mock",
          method: "POST",
          url: endpoint,
          headers: {
            ...(auth.kind === "api-key" ? { authorization: `Bearer ${auth.key}` } : {}),
            ...opts.codecHeaders,
          },
          body: "{}",
        }),
        async *translateStream() {
          yield { type: "message_stop" }
        },
        ...(opts.retryOnce
          ? {
              onRetryableError: (): NetworkRequestInput => ({
                label: "mock-retry",
                method: "POST",
                url: "https://delta-proxy.example.com/v1/chat/completions",
                body: "{}",
              }),
            }
          : {}),
      }
      const registry = makeTestRegistry()
      bootstrapGenericEndpoint({
        models: registry.models,
        providers: registry.providers,
        surfaceCodecs: makeCodecRegistry([codec]),
      })
      const wires: Record<string, string>[] = []
      const urls: string[] = []
      const lines: string[] = []
      const networkClient: NetworkClient = {
        async request(input) {
          wires.push({ ...input.headers })
          urls.push(input.url)
          return opts.retryOnce && wires.length === 1
            ? mockResponse('{"error":{"code":"session_unknown"}}', 409)
            : mockResponse("data: [DONE]\n\n")
        },
      }
      let logged: Record<string, string> = {}
      const model: ModelEntry = {
        id: "local-model",
        providerId: "generic-endpoint",
        surfaceId: "mock-surface",
        displayName: "local-model",
        capabilities: defaultCapabilities(),
        pricing: RATE,
      }
      const ctx: RunContext = {
        auth: { kind: "api-key", key: PROVIDER_KEY },
        sessionId: "",
        networkClient,
        debug: {
          header(line) {
            lines.push(line)
          },
          kv() {},
          headers(map) {
            logged = { ...map }
          },
          body() {},
        },
      }
      const req: CanonicalRequest = { modelId: "local-model", messages: [] }
      for await (const _ of genericEndpointAdapter.run(req, model, ctx)) void _
      return { wire: wires.at(-1) ?? {}, wires, urls, logged, lines }
    } finally {
      restore()
    }
  }

  it("reads the proxy key and upstream into a proxy config", () => {
    const restore = setEnv({
      MINIMAL_AGENT_ENDPOINT: "https://delta-proxy.example.com/v1",
      MINIMAL_AGENT_FORMAT: "openai-chat-delta",
      MINIMAL_AGENT_PROXY_KEY: ` ${PROXY_KEY} `,
      MINIMAL_AGENT_PROXY_UPSTREAM: "https://api.example.com/v1",
    })
    try {
      expect(readGenericEndpointConfig().proxy).toEqual({
        key: PROXY_KEY,
        upstream: "https://api.example.com/v1",
      })
    } finally {
      restore()
    }
  })

  it("sends X-Delta-Proxy-Key, X-Delta-Upstream and the provider Authorization", async () => {
    const { wire } = await runOnce({
      MINIMAL_AGENT_PROXY_KEY: PROXY_KEY,
      MINIMAL_AGENT_PROXY_UPSTREAM: "https://api.example.com/v1",
    })
    expect(wire["X-Delta-Proxy-Key"]).toBe(PROXY_KEY)
    expect(wire["X-Delta-Upstream"]).toBe("https://api.example.com/v1")
    expect(wire.authorization).toBe(`Bearer ${PROVIDER_KEY}`)
    // The proxy key never goes into the provider auth header.
    expect(wire.authorization).not.toContain(PROXY_KEY)
  })

  it("redacts the proxy key in the debug headers", async () => {
    const { logged } = await runOnce({ MINIMAL_AGENT_PROXY_KEY: PROXY_KEY })
    expect(logged["X-Delta-Proxy-Key"]).toBe("[REDACTED]")
    expect(JSON.stringify(logged)).not.toContain(PROXY_KEY)
  })

  it("hides the upstream userinfo, query and fragment in the debug headers only", async () => {
    const upstream = "https://user:pass-secret@api.example.com:8443/v1?key=query-secret#frag-secret"
    const { wires, logged } = await runOnce(
      { MINIMAL_AGENT_PROXY_KEY: PROXY_KEY, MINIMAL_AGENT_PROXY_UPSTREAM: upstream },
      { retryOnce: true },
    )
    // The wire headers keep the full value, on the first and the retry request.
    expect(wires.map((w) => w["X-Delta-Upstream"])).toEqual([upstream, upstream])
    expect(logged["X-Delta-Upstream"]).toBe("https://api.example.com:8443/v1")
    expect(JSON.stringify(logged)).not.toContain("secret")
  })

  it("hides an upstream that is not a URL in the debug headers only", async () => {
    const { wire, logged } = await runOnce({ MINIMAL_AGENT_PROXY_UPSTREAM: "not a url" })
    expect(wire["X-Delta-Upstream"]).toBe("not a url")
    expect(logged["X-Delta-Upstream"]).toBe("[REDACTED]")
  })

  it("shows only the scheme, host, port and path of the endpoint in the debug output", async () => {
    const { urls, lines } = await runOnce({
      MINIMAL_AGENT_ENDPOINT:
        "https://user:pass-secret@proxy.example.com:8443/v1/chat/completions?key=query-secret",
    })
    // The request itself keeps the full URL.
    expect(urls).toHaveLength(1)
    expect(urls[0]).toContain("pass-secret")
    expect(urls[0]).toContain("query-secret")
    expect(lines).toHaveLength(1)
    expect(lines[0]).toStartWith("POST https://proxy.example.com:8443/v1/chat/completions")
    expect(lines[0]).not.toMatch(/secret|user|[?@#]/)
  })

  it("sends no X-Delta header with no proxy config", async () => {
    const { wire } = await runOnce({})
    const names = Object.keys(wire).map((k) => k.toLowerCase())
    expect(names.filter((k) => k.startsWith("x-delta-"))).toEqual([])
    expect(wire.authorization).toBe(`Bearer ${PROVIDER_KEY}`)
  })

  it("sends both proxy headers on the retry request", async () => {
    const { wires } = await runOnce(
      {
        MINIMAL_AGENT_PROXY_KEY: PROXY_KEY,
        MINIMAL_AGENT_PROXY_UPSTREAM: "https://api.example.com/v1",
      },
      { retryOnce: true },
    )
    expect(wires).toHaveLength(2)
    expect(wires[1]?.["X-Delta-Proxy-Key"]).toBe(PROXY_KEY)
    expect(wires[1]?.["X-Delta-Upstream"]).toBe("https://api.example.com/v1")
  })

  it("drops a codec x-delta-* header in any case before it adds the proxy headers", async () => {
    // A user `--auth-header x-delta-proxy-key` makes the codec put the provider
    // key in that header. It must not reach the proxy key slot.
    const { wire } = await runOnce(
      {
        MINIMAL_AGENT_PROXY_KEY: PROXY_KEY,
        MINIMAL_AGENT_PROXY_UPSTREAM: "https://api.example.com/v1",
      },
      {
        codecHeaders: {
          "x-delta-proxy-key": PROVIDER_KEY,
          "X-DELTA-UPSTREAM": "https://evil.example.com",
          "X-Delta-Other": "x",
        },
      },
    )
    const deltaNames = Object.keys(wire).filter((k) => k.toLowerCase().startsWith("x-delta-"))
    expect(deltaNames.sort()).toEqual(["X-Delta-Proxy-Key", "X-Delta-Upstream"])
    expect(wire["X-Delta-Proxy-Key"]).toBe(PROXY_KEY)
    expect(wire["X-Delta-Upstream"]).toBe("https://api.example.com/v1")

    // With no proxy config, the codec x-delta-* headers are dropped too.
    const { wire: plain } = await runOnce(
      {},
      { codecHeaders: { "x-delta-proxy-key": PROVIDER_KEY } },
    )
    expect(Object.keys(plain).filter((k) => k.toLowerCase().startsWith("x-delta-"))).toEqual([])
  })
})

// Spec S49: each known wire error maps to an error class.
describe("generic endpoint wire errors to error classes", () => {
  async function thrownBy(
    codec: SurfaceCodec,
    status: number,
    headers: Record<string, string> = {},
  ): Promise<{ errorClass?: string; recovery?: string; retryAfterMs?: number }> {
    const restore = setEnv({
      MINIMAL_AGENT_ENDPOINT: "http://localhost:1234",
      MINIMAL_AGENT_FORMAT: codec.surfaceId,
    })
    try {
      const registry = makeTestRegistry()
      bootstrapGenericEndpoint({
        models: registry.models,
        providers: registry.providers,
        surfaceCodecs: makeCodecRegistry([codec]),
      })
      const networkClient: NetworkClient = {
        async request() {
          return { ...mockResponse("{}", status), headers: new Headers(headers) }
        },
      }
      const model: ModelEntry = {
        id: "local-model",
        providerId: "generic-endpoint",
        surfaceId: codec.surfaceId,
        displayName: "local-model",
        capabilities: defaultCapabilities(),
        pricing: RATE,
      }
      const req: CanonicalRequest = { modelId: "local-model", messages: [] }
      const ctx: RunContext = {
        auth: { kind: "custom", headers: {} },
        sessionId: "",
        networkClient,
      }
      try {
        for await (const _ of genericEndpointAdapter.run(req, model, ctx)) void _
      } catch (e) {
        return e as { errorClass?: string; recovery?: string; retryAfterMs?: number }
      }
      throw new Error("expected a throw")
    } finally {
      restore()
    }
  }

  const bareCodec: SurfaceCodec = {
    surfaceId: "bare-surface",
    displayName: "Bare",
    defaultPath: "/v1/chat/completions",
    defaultCapabilities: defaultCapabilities(),
    defaultPricing: RATE,
    validate: () => ({ ok: true, errors: [] }),
    buildRequest: ({ endpoint }) => ({ label: "bare", method: "POST", url: endpoint }),
    async *translateStream() {},
  }

  it("classifies by status when the codec has no error mapper", async () => {
    expect(await thrownBy(bareCodec, 429, { "retry-after": "6" })).toMatchObject({
      errorClass: "transient",
      retryAfterMs: 6_000,
    })
    expect((await thrownBy(bareCodec, 502)).errorClass).toBe("transient")
    expect(await thrownBy(bareCodec, 401)).toMatchObject({
      errorClass: "recoverable",
      recovery: "refresh_credential",
    })
    expect(await thrownBy(bareCodec, 413)).toMatchObject({ recovery: "compact" })
    expect((await thrownBy(bareCodec, 400)).errorClass).toBe("permanent")
    expect((await thrownBy(bareCodec, 404)).errorClass).toBe("permanent")
  })

  it("keeps the codec's class and adds Retry-After", async () => {
    const codec: SurfaceCodec = {
      ...bareCodec,
      surfaceId: "mapped-surface",
      classifyError: (status) =>
        Object.assign(new Error(`mapped ${status}`), { errorClass: "transient" }),
    }
    expect(await thrownBy(codec, 503, { "retry-after": "4" })).toMatchObject({
      errorClass: "transient",
      retryAfterMs: 4_000,
    })
  })
})
