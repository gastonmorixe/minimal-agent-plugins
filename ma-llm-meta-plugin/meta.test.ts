/**
 * Meta Model API provider offline tests.
 *
 * @module llm/providers/meta/meta.test
 */

import { describe, expect, it } from "bun:test"

import type { RunContext } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type { NetworkClient } from "@minimal-agent/core/plugin-api/net/types"

import {
  bootstrapMeta,
  metaAdapter,
  metaProviderPlugin,
  registerMetaAdHocModel,
} from "./adapter.ts"
import {
  buildMetaApiKeyCredential,
  buildMuseOAuthCredential,
  META_API_KEY_AUTH,
  META_MUSE_OAUTH,
  metaApiKeyAuth,
  museOAuthLogin,
  readMetaApiKey,
  readMuseOAuthAuth,
} from "./auth.ts"
import { makeTestRegistry } from "./lib/test-registry.ts"
import { listMetaBuiltinModelIds, META_DEFAULT_MODEL_ID, registerMetaModels } from "./models.ts"
import {
  clearMetaRateLimits,
  fetchMetaSessionInfo,
  parseMetaQuotaWindows,
  setMetaRateLimits,
} from "./session-info.ts"
import {
  CHAT_COMPLETIONS_URL,
  META_OPENAI_BASE,
  MODELS_URL,
  RESPONSES_URL,
} from "./wire-constants.ts"

function fakeNetworkClient(status: number, body: string, headers?: Headers) {
  return {
    async request() {
      return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => body,
        headers: headers ?? new Headers(),
      }
    },
  } as unknown as NetworkClient
}

async function drainCatch(
  gen: AsyncIterable<unknown>,
): Promise<(Error & { streamErrorType?: string }) | null> {
  try {
    for await (const _ of gen) {
      /* drain */
    }
    return null
  } catch (err) {
    return err as Error & { streamErrorType?: string }
  }
}

let reg = makeTestRegistry()
function setup() {
  reg = makeTestRegistry()
  bootstrapMeta({ models: reg.models, providers: reg.providers })
  return reg
}

describe("Meta device OAuth request timeouts", () => {
  it.each(["request", "poll"] as const)("sets a 15-second timeout for %s", async (phase) => {
    const calls: Array<{ label: string; timeoutMs?: number }> = []
    const stopped = new Error("request captured")
    const networkClient = {
      async request(input: { label: string; timeoutMs?: number }) {
        calls.push(input)
        throw stopped
      },
    }
    const flow = museOAuthLogin.deviceCode!
    const result =
      phase === "request"
        ? flow.request({ networkClient })
        : flow.complete(
            {
              verificationUrl: "https://auth.meta.com/device",
              userCode: "ABCD-EFGH",
              providerData: { deviceCode: "device-1" },
            },
            { networkClient },
          )
    await expect(result).rejects.toBe(stopped)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      label:
        phase === "request"
          ? "meta.muse.oauth.device.authorization"
          : "meta.muse.oauth.device.token",
      timeoutMs: 15_000,
    })
  })
})

describe("meta plugin shape", () => {
  it("exports plugin id with api-key and Muse Code oauth", () => {
    expect(metaProviderPlugin.id).toBe("meta")
    expect(metaProviderPlugin.shortCode).toBe("meta")
    expect(metaProviderPlugin.apiKeyAuth?.serviceId).toBe(META_API_KEY_AUTH.serviceId)
    expect(metaProviderPlugin.oauthLogin?.serviceId).toBe(META_MUSE_OAUTH.serviceId)
    expect(metaProviderPlugin.oauthLogin?.displayName).toBe(META_MUSE_OAUTH.displayName)
    expect(metaProviderPlugin.oauthLogin?.deviceCode).toBeDefined()
    expect(metaProviderPlugin.listLiveModels).toBeDefined()
  })

  it("exposes chat + responses surfaces", () => {
    expect(metaAdapter.surfaces).toEqual(["openai-chat-completions", "openai-responses"])
  })

  it("registers Muse Spark Responses + Chat companions", () => {
    const r = makeTestRegistry()
    const ids = registerMetaModels(r.models)
    expect(ids).toHaveLength(16)
    expect(ids).toEqual(listMetaBuiltinModelIds())
    expect(ids).toContain("muse-wonder-1.0")
    expect(ids).toContain("muse-wonder-1.0-chat")
    expect(ids).toContain("muse-ember-1.0")
    expect(ids).toContain("muse-ember-1.0-chat")
    expect(ids).toContain("muse-spark-1.3")
    expect(ids).toContain("muse-spark-1.3-chat")
    expect(ids).toContain("muse-spark-1.3-contributor")
    expect(ids).toContain("muse-spark-1.3-contributor-chat")
    expect(ids).toContain("muse-spark-1.2")
    expect(ids).toContain("muse-spark-1.2-chat")
    expect(ids).toContain("muse-spark-1.1")
    expect(ids).toContain("muse-spark-1.1-chat")
    expect(ids).toContain("muse-spark-1.2-contributor")
    expect(ids).toContain("muse-spark-1.2-contributor-chat")
    expect(listMetaBuiltinModelIds()).toHaveLength(16)
    expect(META_DEFAULT_MODEL_ID).toBe("muse-spark-1.3")
  })

  it("registers Muse Ember 1.1 on both surfaces without moving the Ember alias", () => {
    const r = setup()
    for (const id of ["muse-ember-1.1", "muse-ember-1.1-chat"]) {
      const model = r.resolveModel(id)
      expect(model.vendorIds?.firstParty).toBe("muse-ember-1.1")
      expect(model.surfaceId).toBe(
        id.endsWith("-chat") ? "openai-chat-completions" : "openai-responses",
      )
      expect(model.capabilities.contextWindow).toBe(1_048_576)
      expect(model.capabilities.maxOutputTokens).toBe(524_288)
      expect(model.capabilities.effort.default).toBe("max")
      expect(model.capabilities.inputMimeTypes).toContain("video/mp4")
      expect(model.pricing).toMatchObject({ inputUSD: 0.07, outputUSD: 0.35, cacheReadUSD: 0.002 })
    }
    expect(r.resolveModel("muse-ember-1.0").aliases).toContain("ember")
  })

  it("bootstrap registers adapter + models", () => {
    const r = setup()
    expect(r.resolveProvider("meta").id).toBe("meta")
    expect(r.resolveModel("muse-spark-1.3").providerId).toBe("meta")
    expect(r.resolveModel("muse-spark-1.3").surfaceId).toBe("openai-responses")
    expect(r.resolveModel("muse-spark-1.3").capabilities.thinking.visible).toBe(true)
    expect(r.resolveModel("muse-spark-1.3").capabilities.serverSideHistory).toBe(false)
    expect(r.resolveModel("muse-spark-1.3").vendorIds?.firstParty).toBe("muse-spark-1.3")
    // Docs 2026-10-04: Standard 1.3 alone accepts effort `max`
    expect(r.resolveModel("muse-spark-1.3").capabilities.effort.levels).toContain("max")
    expect(r.resolveModel("muse-spark-1.3-contributor").capabilities.effort.levels).not.toContain(
      "max",
    )
    expect(r.resolveModel("muse-spark-1.3-chat").surfaceId).toBe("openai-chat-completions")
    expect(r.resolveModel("muse-spark-1.3-chat").capabilities.thinking.visible).toBe(false)
    expect(r.resolveModel("muse-spark-1.3-chat").vendorIds?.firstParty).toBe("muse-spark-1.3")
    expect(r.resolveModel("muse-spark-1.2").surfaceId).toBe("openai-responses")
    // models.dev 2026-11-15: Wonder $4/$20, Ember 524288 output, both effort `max`
    const wonder = r.resolveModel("muse-wonder-1.0")
    expect(wonder.surfaceId).toBe("openai-responses")
    expect(wonder.pricing.inputUSD).toBe(4)
    expect(wonder.pricing.outputUSD).toBe(20)
    expect(wonder.capabilities.effort.levels).toContain("max")
    const ember = r.resolveModel("muse-ember-1.0")
    expect(ember.capabilities.maxOutputTokens).toBe(524_288)
    expect(ember.pricing.inputUSD).toBe(0.1)
    expect(r.resolveModel("muse-ember-1.0-chat").vendorIds?.firstParty).toBe("muse-ember-1.0")
  })

  it("ad-hoc model registers bare Meta slug", () => {
    const r = setup()
    registerMetaAdHocModel("muse-spark-9.9")
    expect(r.resolveModel("muse-spark-9.9").id).toBe("muse-spark-9.9")
  })

  it("modelVersionToken strips muse-spark- prefix", () => {
    expect(metaProviderPlugin.modelVersionToken?.("muse-spark-1.3")).toBe("1.3")
    expect(metaProviderPlugin.modelVersionToken?.("muse-spark-1.3-contributor")).toBe(
      "1.3-contributor",
    )
    expect(metaProviderPlugin.modelVersionToken?.("muse-spark-1.2")).toBe("1.2")
    expect(metaProviderPlugin.modelVersionToken?.("other")).toBeUndefined()
  })

  it("recommends scout/balanced/deep from tags", () => {
    setup()
    const recs = metaAdapter.recommendSubagentModels?.() ?? []
    const byRole = Object.fromEntries(recs.map((r) => [r.role, r.modelId]))
    expect(byRole.scout).toBe("muse-spark-1.3-contributor")
    expect(byRole.balanced).toBe("muse-spark-1.1")
    expect(byRole.deep).toBe("muse-spark-1.3")
  })
})

describe("meta auth", () => {
  it("round-trips API key secrets", () => {
    const cred = buildMetaApiKeyCredential("LLM_test_key")
    expect(cred.serviceId).toBe("meta-api-key")
    expect(readMetaApiKey(cred.secrets)).toBe("LLM_test_key")
    expect(metaApiKeyAuth.inspectCredential?.(cred.secrets).usable).toBe(true)
  })

  it("builds Muse OAuth secrets and prefers minted api key at runtime", () => {
    const built = buildMuseOAuthCredential({
      access_token: "oidc-access",
      refresh_token: "oidc-refresh",
      expires_in: 3600,
      api_key: "LLM_minted_from_muse",
      api_base_url: "https://api.meta.ai/v1",
      user_email: "user@example.com",
      is_subs_active: true,
      subs_tier_name: "Everyday",
    })
    expect(built.credential.serviceId).toBe(META_MUSE_OAUTH.serviceId)
    expect(built.credential.secrets.apiKey).toBe("LLM_minted_from_muse")
    const auth = readMuseOAuthAuth(built.credential.secrets)
    expect(auth).toEqual({ kind: "api-key", key: "LLM_minted_from_muse" })
    expect(museOAuthLogin.inspectCredential?.(built.credential.secrets).usable).toBe(true)
  })

  it("device request + complete polls then mints", async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = []
    let tokenPolls = 0
    const client = {
      async request(input: { url: string; method: string; body?: string }) {
        calls.push({ url: input.url, method: input.method, body: input.body })
        if (input.url.includes("/oidc/device/authorization/")) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                device_code: "dev-1",
                user_code: "ABCD-EFGH",
                verification_uri: "https://auth.meta.com/device",
                verification_uri_complete: "https://auth.meta.com/device?user_code=ABCD-EFGH",
                expires_in: 600,
                interval: 1,
              }
            },
            async text() {
              return ""
            },
          }
        }
        if (input.url.includes("/oidc/device/token/")) {
          tokenPolls += 1
          if (tokenPolls === 1) {
            return {
              ok: false,
              status: 400,
              async text() {
                return JSON.stringify({ error: "authorization_pending" })
              },
            }
          }
          return {
            ok: true,
            status: 200,
            async text() {
              return JSON.stringify({
                access_token: "oidc-access",
                refresh_token: "oidc-refresh",
                expires_in: 3600,
              })
            },
          }
        }
        if (input.url.includes("/muse-code/key")) {
          return {
            ok: true,
            status: 200,
            async text() {
              return JSON.stringify({
                api_key: "LLM_minted",
                user_email: "a@b.c",
                is_subs_active: true,
                subs_tier_name: "Everyday",
              })
            },
          }
        }
        throw new Error(`unexpected url ${input.url}`)
      },
    }

    const challenge = await museOAuthLogin.deviceCode!.request({ networkClient: client })
    expect(challenge.userCode).toBe("ABCD-EFGH")
    expect(challenge.verificationUrl).toContain("user_code=ABCD-EFGH")
    expect(challenge.providerData?.deviceCode).toBe("dev-1")

    const built = await museOAuthLogin.deviceCode!.complete(challenge, { networkClient: client })
    expect(built.credential.secrets.apiKey).toBe("LLM_minted")
    expect(built.credential.secrets.accessToken).toBe("oidc-access")
    expect(calls.some((c) => c.url.includes("/muse-code/key"))).toBe(true)
  })
})

describe("meta wire constants", () => {
  it("points at api.meta.ai/v1", () => {
    expect(META_OPENAI_BASE).toBe("https://api.meta.ai/v1")
    expect(CHAT_COMPLETIONS_URL).toBe("https://api.meta.ai/v1/chat/completions")
    expect(RESPONSES_URL).toBe("https://api.meta.ai/v1/responses")
    expect(MODELS_URL).toBe("https://api.meta.ai/v1/models")
  })
})

describe("meta session-info", () => {
  it("parses OpenAI-style rate-limit headers into req/tok windows", () => {
    const rl = new Map([
      ["x-ratelimit-limit-requests", "3000"],
      ["x-ratelimit-remaining-requests", "2990"],
      ["x-ratelimit-limit-tokens", "4000000"],
      ["x-ratelimit-remaining-tokens", "3990000"],
    ])
    const windows = parseMetaQuotaWindows(rl)
    expect(windows.map((w) => w.id)).toEqual(["req", "tok"])
    expect(windows[0]!.utilization).toBeCloseTo(10 / 3000, 6)
  })

  it("fetchSessionInfo returns context + quota from header cache", async () => {
    clearMetaRateLimits()
    setMetaRateLimits(
      new Headers({
        "x-ratelimit-limit-requests": "3000",
        "x-ratelimit-remaining-requests": "3000",
        "x-ratelimit-limit-tokens": "4000000",
        "x-ratelimit-remaining-tokens": "4000000",
      }),
    )
    setup()
    const info = await fetchMetaSessionInfo({
      modelId: "muse-spark-1.2",
      signal: undefined,
    })
    expect(info?.contextWindow).toBe(1_048_576)
    expect(info?.modelLabel).toBe("Muse Spark 1.2")
    expect(info?.quota?.windows?.length).toBe(2)
    clearMetaRateLimits()
  })
})

describe("meta adapter errors", () => {
  it("tags 401 invalid_api_key with helpful message", async () => {
    setup()
    const model = reg.resolveModel("muse-spark-1.2")
    const err = await drainCatch(
      metaAdapter.run(
        {
          modelId: model.id,
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          stream: true,
        },
        model,
        {
          auth: { kind: "api-key", key: "bad" },
          networkClient: fakeNetworkClient(
            401,
            JSON.stringify({
              error: { message: "Incorrect API key", type: "invalid_api_key", code: null },
            }),
          ),
        } as RunContext,
      ),
    )
    expect(err?.message).toMatch(/invalid API key/i)
    expect(err?.message).toMatch(/dev\.meta\.ai/)
  })

  it("rejects missing api-key", async () => {
    setup()
    const model = reg.resolveModel("muse-spark-1.2")
    const err = await drainCatch(
      metaAdapter.run(
        {
          modelId: model.id,
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          stream: true,
        },
        model,
        {
          auth: { kind: "api-key", key: "" },
          networkClient: fakeNetworkClient(200, ""),
        } as RunContext,
      ),
    )
    expect(err?.message).toMatch(/missing api-key/i)
  })

  it("POSTs Responses and omits previous_response_id by default", async () => {
    setup()
    const model = reg.resolveModel("muse-spark-1.2")
    let postedUrl = ""
    let postedBody = ""
    const client = {
      async request(input: { url: string; body?: string }) {
        postedUrl = input.url
        postedBody = input.body ?? ""
        throw new Error("request captured")
      },
    } as unknown as NetworkClient
    await drainCatch(
      metaAdapter.run(
        {
          modelId: model.id,
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          previousResponseId: "resp_should_not_wire",
          stream: true,
        },
        model,
        {
          auth: { kind: "api-key", key: "LLM_test" },
          sessionId: "sess-meta-cache-1",
          networkClient: client,
        } as RunContext,
      ),
    )
    expect(postedUrl).toBe(RESPONSES_URL)
    const body = JSON.parse(postedBody) as {
      store?: boolean
      previous_response_id?: string
      include?: string[]
      model?: string
      prompt_cache_key?: string
    }
    expect(body.model).toBe("muse-spark-1.2")
    expect(body.store).toBe(false)
    expect(body.previous_response_id).toBeUndefined()
    expect(body.include).toContain("reasoning.encrypted_content")
    // OpenAI-parity: when request metadata.sessionId is unset, stamp from ctx.
    expect(body.prompt_cache_key).toBe("sess-meta-cache-1")
  })

  it("Responses prompt_cache_key prefers metadata.sessionId over ctx.sessionId", async () => {
    setup()
    const model = reg.resolveModel("muse-spark-1.3")
    let postedBody = ""
    const client = {
      async request(input: { body?: string }) {
        postedBody = input.body ?? ""
        throw new Error("request captured")
      },
    } as unknown as NetworkClient
    await drainCatch(
      metaAdapter.run(
        {
          modelId: model.id,
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          metadata: { sessionId: "from-metadata" },
          stream: true,
        },
        model,
        {
          auth: { kind: "api-key", key: "LLM_test" },
          sessionId: "from-ctx",
          networkClient: client,
        } as RunContext,
      ),
    )
    const body = JSON.parse(postedBody) as { prompt_cache_key?: string }
    expect(body.prompt_cache_key).toBe("from-metadata")
  })

  it("POSTs Chat Completions for *-chat companions", async () => {
    setup()
    const model = reg.resolveModel("muse-spark-1.2-chat")
    let postedUrl = ""
    let postedBody = ""
    const client = {
      async request(input: { url: string; body?: string }) {
        postedUrl = input.url
        postedBody = input.body ?? ""
        throw new Error("request captured")
      },
    } as unknown as NetworkClient
    await drainCatch(
      metaAdapter.run(
        {
          modelId: model.id,
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          stream: true,
        },
        model,
        {
          auth: { kind: "api-key", key: "LLM_test" },
          networkClient: client,
        } as RunContext,
      ),
    )
    expect(postedUrl).toBe(CHAT_COMPLETIONS_URL)
    const body = JSON.parse(postedBody) as { model?: string }
    expect(body.model).toBe("muse-spark-1.2")
  })
})
