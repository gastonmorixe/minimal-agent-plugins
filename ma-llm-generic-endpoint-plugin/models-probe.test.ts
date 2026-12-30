import { afterEach, describe, expect, it } from "bun:test"

import { defaultCapabilities } from "@minimal-agent/core/plugin-api/llm/capabilities"
import type { ModelRegistrar } from "@minimal-agent/core/plugin-api/llm/provider-plugin"
import type {
  SurfaceCodec,
  SurfaceCodecRegistry,
} from "@minimal-agent/core/plugin-api/llm/surface-codec"

import {
  genericEndpointProviderPlugin,
  probeGenericEndpointModel,
  registerGenericEndpointAdHocModel,
} from "./adapter.ts"
import type { ModelEntry } from "./lib/host-types.ts"
import {
  buildModelsProbeHeaders,
  extractModelLimits,
  fetchGenericEndpointModelLimits,
  modelsEndpointFor,
} from "./models-probe.ts"
import { PRICING_GENERIC_ENDPOINT } from "./pricing.ts"

const TEST_CODEC: SurfaceCodec = {
  surfaceId: "openai-chat-completions",
  displayName: "Test OpenAI Chat",
  defaultPath: "/v1/chat/completions",
  defaultCapabilities: {
    ...defaultCapabilities(),
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    outputTokensShareContextWindow: true,
  },
  defaultPricing: PRICING_GENERIC_ENDPOINT,
  validate: () => ({ ok: true, errors: [] }),
  buildRequest: ({ endpoint }) => ({ label: "test", method: "POST", url: endpoint }),
  async *translateStream() {},
}

const ENV_KEYS = [
  "MINIMAL_AGENT_ENDPOINT",
  "MINIMAL_AGENT_FORMAT",
  "MINIMAL_AGENT_PROVIDER_MODEL",
  "MINIMAL_AGENT_CONTEXT_WINDOW",
  "MINIMAL_AGENT_MAX_OUTPUT_TOKENS",
  "MINIMAL_AGENT_PROXY_KEY",
  "MINIMAL_AGENT_PROXY_UPSTREAM",
] as const

const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}
const origFetch = globalThis.fetch

function setEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>): void {
  for (const key of ENV_KEYS) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key]
    const next = overrides[key]
    if (next === undefined) delete process.env[key]
    else process.env[key] = next
  }
}

afterEach(() => {
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) delete process.env[key]
    else process.env[key] = val
    delete savedEnv[key as (typeof ENV_KEYS)[number]]
  }
  globalThis.fetch = origFetch
})

describe("modelsEndpointFor", () => {
  it("maps standard generation endpoints to sibling /models", () => {
    expect(modelsEndpointFor("http://127.0.0.1:8000/v1/chat/completions")).toBe(
      "http://127.0.0.1:8000/v1/models",
    )
    expect(modelsEndpointFor("https://api.example.com/v1/responses")).toBe(
      "https://api.example.com/v1/models",
    )
    expect(modelsEndpointFor("https://api.example.com/api/v1/completions/")).toBe(
      "https://api.example.com/api/v1/models",
    )
    expect(modelsEndpointFor("https://proxy.example.com/v1/delta/chat/completions")).toBe(
      "https://proxy.example.com/v1/models",
    )
    expect(modelsEndpointFor("https://api.example.com/v1/messages?api-version=2026")).toBe(
      "https://api.example.com/v1/models?api-version=2026",
    )
  })

  it("returns null for invalid URLs or unrecognized paths", () => {
    expect(modelsEndpointFor("not a url")).toBeNull()
    expect(modelsEndpointFor("http://127.0.0.1:8000/custom/infer")).toBeNull()
  })
})

describe("buildModelsProbeHeaders", () => {
  it("forwards api-key, oauth, custom headers, and delta proxy headers", () => {
    expect(buildModelsProbeHeaders({ kind: "api-key", key: "mtplx-secret" })).toEqual({
      accept: "application/json",
      authorization: "Bearer mtplx-secret",
    })
    expect(
      buildModelsProbeHeaders(
        {
          kind: "custom",
          headers: { "x-api-key": "k1", "X-Delta-Proxy-Key": "forged" },
        },
        { key: "real-proxy-key", upstream: "https://up.example.com/v1" },
      ),
    ).toEqual({
      accept: "application/json",
      "x-api-key": "k1",
      "X-Delta-Proxy-Key": "real-proxy-key",
      "X-Delta-Upstream": "https://up.example.com/v1",
    })
  })
})

describe("extractModelLimits", () => {
  it("extracts MTPLX single-model context_length even when --model is a local alias", () => {
    const mtplxBody = {
      object: "list",
      data: [
        {
          id: "mtplx-qwen4-35b-a3b-optimized-speed-fp16",
          object: "model",
          context_length: 794_624,
          max_context_length: 794_624,
          max_model_len: 794_624,
        },
      ],
    }
    expect(extractModelLimits(mtplxBody, "Swift-Qwen4-35B-A3B-MLX-4bit")).toEqual({
      contextWindow: 794_624,
    })
  })

  it("prefers exact providerModel/modelId match in multi-model catalogs and does not guess", () => {
    const body = {
      data: [
        { id: "small-model", max_model_len: 32_768, max_completion_tokens: 4_096 },
        { id: "big-model", context_window: 262_144, max_output_tokens: 65_536 },
      ],
    }
    expect(extractModelLimits(body, "local-alias", "big-model")).toEqual({
      contextWindow: 262_144,
      maxOutputTokens: 65_536,
    })
    expect(extractModelLimits(body, "SMALL-MODEL")).toEqual({
      contextWindow: 32_768,
      maxOutputTokens: 4_096,
    })
    expect(extractModelLimits(body, "unknown-model")).toBeNull()
  })

  it("supports llama.cpp meta.n_ctx_train and OpenRouter top_provider fields", () => {
    expect(
      extractModelLimits({ data: [{ id: "m1", meta: { n_ctx_train: 131_072 } }] }, "m1"),
    ).toEqual({ contextWindow: 131_072 })
    expect(
      extractModelLimits(
        {
          data: [
            {
              id: "m2",
              top_provider: { context_length: 200_000, max_completion_tokens: 16_000 },
            },
          ],
        },
        "m2",
      ),
    ).toEqual({ contextWindow: 200_000, maxOutputTokens: 16_000 })
  })

  it("ignores non-positive or non-integer values", () => {
    expect(
      extractModelLimits(
        { data: [{ id: "m1", context_length: 0, max_model_len: -5, max_output_tokens: 1.5 }] },
        "m1",
      ),
    ).toBeNull()
  })
})

describe("fetchGenericEndpointModelLimits & probeGenericEndpointModel", () => {
  it("fetches /v1/models with auth and returns null on failure without throwing", async () => {
    let seenUrl = ""
    let seenAuth = ""
    const okFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = String(input)
      seenAuth = (init?.headers as Record<string, string>)?.authorization ?? ""
      return new Response(
        JSON.stringify({ data: [{ id: "served", context_length: 512_000, max_tokens: 32_768 }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as unknown as typeof fetch

    const limits = await fetchGenericEndpointModelLimits({
      normalizedEndpoint: "http://127.0.0.1:8000/v1/chat/completions",
      auth: { kind: "api-key", key: "tok-123" },
      modelId: "my-alias",
      fetchFn: okFetch,
    })
    expect(seenUrl).toBe("http://127.0.0.1:8000/v1/models")
    expect(seenAuth).toBe("Bearer tok-123")
    expect(limits).toEqual({ contextWindow: 512_000, maxOutputTokens: 32_768 })

    const errFetch = (async () => {
      throw new Error("ECONNREFUSED")
    }) as unknown as typeof fetch
    expect(
      await fetchGenericEndpointModelLimits({
        normalizedEndpoint: "http://127.0.0.1:8000/v1/chat/completions",
        auth: { kind: "custom", headers: {} },
        modelId: "my-alias",
        fetchFn: errFetch,
      }),
    ).toBeNull()
  })

  it("overlays probed limits onto the registered ad-hoc model while keeping explicit env overrides", async () => {
    const registered = new Map<string, ModelEntry>()
    const models: ModelRegistrar = {
      register(entry) {
        registered.set(entry.id, entry)
      },
      setDefault() {},
    }
    const codecs = new Map<string, SurfaceCodec>([[TEST_CODEC.surfaceId, TEST_CODEC]])
    const surfaceCodecs: SurfaceCodecRegistry = {
      register(c) {
        codecs.set(c.surfaceId, c)
      },
      find: (id) => codecs.get(id),
      list: () => [...codecs.values()],
    }
    genericEndpointProviderPlugin.register({
      models,
      providers: { register() {} },
      surfaceCodecs,
    })

    setEnv({
      MINIMAL_AGENT_ENDPOINT: "http://127.0.0.1:8000/v1/chat/completions",
      MINIMAL_AGENT_FORMAT: "openai-chat-completions",
      MINIMAL_AGENT_MAX_OUTPUT_TOKENS: "40000",
    })

    registerGenericEndpointAdHocModel("Swift-Qwen4-35B-A3B-MLX-4bit")
    expect(registered.get("Swift-Qwen4-35B-A3B-MLX-4bit")?.capabilities.contextWindow).toBe(128_000)
    expect(registered.get("Swift-Qwen4-35B-A3B-MLX-4bit")?.capabilities.maxOutputTokens).toBe(
      40_000,
    )

    let fetched = 0
    globalThis.fetch = (async () => {
      fetched++
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "mtplx-qwen4-35b-a3b-optimized-speed-fp16",
              context_length: 794_624,
              max_output_tokens: 8_192,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }) as unknown as typeof fetch

    probeGenericEndpointModel({
      auth: { kind: "api-key", key: "mtplx-key" },
      modelId: "Swift-Qwen4-35B-A3B-MLX-4bit",
    })
    await Bun.sleep(20)

    expect(fetched).toBe(1)
    // Probed contextWindow adopted; explicit MINIMAL_AGENT_MAX_OUTPUT_TOKENS wins over probed 8_192.
    expect(registered.get("Swift-Qwen4-35B-A3B-MLX-4bit")?.capabilities.contextWindow).toBe(794_624)
    expect(registered.get("Swift-Qwen4-35B-A3B-MLX-4bit")?.capabilities.maxOutputTokens).toBe(
      40_000,
    )

    // A new startup probe must replace the previous limit, not the explicit override.
    globalThis.fetch = (async () => {
      fetched++
      return Response.json({
        data: [{ id: "Swift-Qwen4-35B-A3B-MLX-4bit", context_length: 65_536 }],
      })
    }) as unknown as typeof fetch
    genericEndpointProviderPlugin.onStartupProbe?.({
      auth: { kind: "custom", headers: {} },
      modelId: "Swift-Qwen4-35B-A3B-MLX-4bit",
    })
    await Bun.sleep(0)
    const refreshed = registered.get("Swift-Qwen4-35B-A3B-MLX-4bit")?.capabilities
    expect(refreshed?.contextWindow).toBe(65_536)
    expect(refreshed?.maxOutputTokens).toBe(40_000)
    expect(fetched).toBe(2)

    // When both limits are explicitly set, probe skips network I/O entirely.
    setEnv({
      MINIMAL_AGENT_ENDPOINT: "http://127.0.0.1:8000/v1/chat/completions",
      MINIMAL_AGENT_FORMAT: "openai-chat-completions",
      MINIMAL_AGENT_CONTEXT_WINDOW: "500000",
      MINIMAL_AGENT_MAX_OUTPUT_TOKENS: "40000",
    })
    probeGenericEndpointModel({
      auth: { kind: "api-key", key: "mtplx-key" },
      modelId: "Swift-Qwen4-35B-A3B-MLX-4bit",
    })
    await Bun.sleep(20)
    expect(fetched).toBe(2)
  })
})
