/**
 * OpenAI provider tests — registry, bootstrap, routing, auth, validation.
 *
 * Stream fixture / modality / service-tier coverage lives in
 * `openai.stream-fixtures.test.ts` (split for max-lines).
 */

import { describe, expect, it } from "bun:test"

import { userText } from "@minimal-agent/core/plugin-api/llm/canonical-messages"

import { bootstrapOpenAI, openaiAdapter, openaiProviderPlugin } from "./adapter.ts"
import {
  buildOpenAIApiKeyCredential,
  OPENAI_API_KEY_AUTH,
  openAIApiKeyAuth,
  openAIOAuthLogin,
  readOpenAIApiKey,
} from "./auth.ts"
import type { CanonicalRequest } from "./lib/canonical-request.ts"
import { makeTestRegistry } from "./lib/test-registry.ts"
import { findOpenAIModelByTags, registerOpenAIModels } from "./models.ts"
import {
  captureOpenAIResponseRequest,
  clearModelRegistry,
  clearProviderRegistry,
  findModel,
  resolveModel,
  resolveProvider,
} from "./openai.test-helpers.ts"
import { REMOTE_COMPACT_ENABLED } from "./responses/compact.ts"
import { buildOpenAIResponsesBody } from "./responses/request-body.ts"

// ---------------------------------------------------------------------------
// Registry + bootstrap
// ---------------------------------------------------------------------------

describe("OpenAI device OAuth request timeouts", () => {
  it.each(["request", "poll"] as const)("sets a 15-second timeout for %s", async (phase) => {
    const calls: Array<{ label: string; timeoutMs?: number }> = []
    const stopped = new Error("request captured")
    const networkClient = {
      async request(input: { label: string; timeoutMs?: number }) {
        calls.push(input)
        throw stopped
      },
    }
    const flow = openAIOAuthLogin.deviceCode!
    const result =
      phase === "request"
        ? flow.request({ networkClient })
        : flow.complete(
            {
              verificationUrl: "https://auth.openai.com/codex/device",
              userCode: "ABCD-EFGH",
              providerData: { deviceAuthId: "device-1" },
            },
            { networkClient },
          )
    await expect(result).rejects.toBe(stopped)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      label: phase === "request" ? "openai.oauth.device.usercode" : "openai.oauth.device.poll",
      timeoutMs: 15_000,
    })
  })
})

describe("registerOpenAIModels", () => {
  it("registers gpt-6 Astra on the Responses surface with current capability + pricing data", () => {
    const reg = makeTestRegistry()
    const ids = registerOpenAIModels(reg.models)

    expect(ids).toContain("gpt-6-astra")
    const m = reg.resolveModel("astra")
    expect(m.id).toBe("gpt-6-astra")
    expect(m.providerId).toBe("openai")
    expect(m.surfaceId).toBe("openai-responses")
    expect(m.capabilities.contextWindow).toBe(1_050_000)
    expect(m.capabilities.maxOutputTokens).toBe(128_000)
    expect(m.capabilities.effort.levels).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"])
    expect(m.capabilities.effort.default).toBe("low")
    expect(m.capabilities.thinking.visible).toBe(true)
    expect(m.capabilities.speedFast).toBe(true)
    expect(m.knowledgeCutoff).toBe("2026-04-30")
    expect(m.pricing.inputUSD).toBe(10)
    expect(m.pricing.outputUSD).toBe(50)
    expect(m.pricing.cacheWriteUSD).toBe(12.5)
    expect(m.pricing.cacheReadUSD).toBe(1)

    const chat = reg.resolveModel("astra-chat")
    expect(chat.id).toBe("gpt-6-astra-chat")
    expect(chat.surfaceId).toBe("openai-chat-completions")
    expect(chat.vendorIds?.firstParty).toBe("gpt-6-astra")
    expect(chat.capabilities.thinking.visible).toBe(false)
  })

  it("keeps GPT-6.3 Astra limits and fixed effort on both surfaces", () => {
    const reg = makeTestRegistry()
    registerOpenAIModels(reg.models)
    for (const alias of ["astra-6.3", "astra-6.3-chat"]) {
      const model = reg.resolveModel(alias)
      const chat = alias.endsWith("-chat")
      expect(model.vendorIds?.firstParty).toBe("gpt-6.3-astra")
      expect(model.surfaceId).toBe(chat ? "openai-chat-completions" : "openai-responses")
      expect(model.knowledgeCutoff).toBe("2026-05-18")
      expect(model.capabilities).toMatchObject({
        contextWindow: 1_050_000,
        maxOutputTokens: 128_000,
        effort: { levels: ["low", "medium", "high", "xhigh", "max"], default: "low" },
        speedFast: true,
        thinking: { visible: !chat },
        modalities: { image: true, audio: false, video: false },
        structuredOutputs: true,
      })
      expect(model.pricing).toMatchObject({
        inputUSD: 8,
        outputUSD: 40,
        cacheReadUSD: 0.4,
        cacheWriteUSD: 10,
      })
    }
  })

  it("registers gpt-6.2 Astra + Sol alongside the 6.1 generation", () => {
    const reg = makeTestRegistry()
    const ids = registerOpenAIModels(reg.models)
    // Live /v1/models 2026-11-18: gpt-6.2-astra + gpt-6.2-sol, no shutdown date.
    for (const id of ["gpt-6.2-astra", "gpt-6.2-astra-chat", "gpt-6.2-sol", "gpt-6.2-sol-chat"]) {
      expect(ids).toContain(id)
    }
    const astra62 = reg.resolveModel("gpt-6.2-astra")
    expect(astra62.surfaceId).toBe("openai-responses")
    expect(astra62.vendorIds?.firstParty).toBe("gpt-6.2-astra")
    expect(astra62.capabilities.contextWindow).toBe(1_050_000)
    expect(astra62.capabilities.effort.levels).toEqual(["low", "medium", "high", "xhigh", "max"])
    expect(astra62.capabilities.effort.default).toBe("low")
    expect(astra62.capabilities.speedFast).toBe(true)
    expect(astra62.pricing.inputUSD).toBe(8)
    expect(astra62.pricing.outputUSD).toBe(40)
    expect(astra62.pricing.cacheReadUSD).toBe(0.4)
    expect(astra62.knowledgeCutoff).toBe("2026-05-18")
    expect(reg.resolveModel("gpt-6.2-astra-chat").surfaceId).toBe("openai-chat-completions")
    expect(reg.resolveModel("gpt-6.2-astra-chat").vendorIds?.firstParty).toBe("gpt-6.2-astra")

    const sol62 = reg.resolveModel("gpt-6.2-sol")
    expect(sol62.surfaceId).toBe("openai-responses")
    expect(sol62.capabilities.effort.levels).toEqual(["low", "medium", "high", "xhigh", "max"])
    expect(sol62.capabilities.effort.default).toBe("medium")
    expect(sol62.pricing.inputUSD).toBe(2)
    expect(sol62.pricing.outputUSD).toBe(10)
    expect(sol62.pricing.cacheReadUSD).toBe(0.1)
    expect(sol62.knowledgeCutoff).toBe("2026-06-01")
    const sol62chat = reg.resolveModel("gpt-6.2-sol-chat")
    expect(sol62chat.surfaceId).toBe("openai-chat-completions")
    expect(sol62chat.vendorIds?.firstParty).toBe("gpt-6.2-sol")
    expect(sol62chat.capabilities.tools.userDefined).toBe(false)
    expect(sol62chat.capabilities.effort.levels).toEqual(["low", "medium", "high", "xhigh"])
  })

  it("registers gpt-6.1 Sol, gpt-6.1 Terra, gpt-6 Sol and gpt-6 Luna with model-card data", () => {
    const reg = makeTestRegistry()
    const ids = registerOpenAIModels(reg.models)
    expect(ids).toEqual(
      expect.arrayContaining([
        "gpt-6.1-sol",
        "gpt-6.1-sol-chat",
        "gpt-6.1-terra",
        "gpt-6.1-terra-chat",
        "gpt-6-sol",
        "gpt-6-sol-chat",
        "gpt-6-luna",
        "gpt-6-luna-chat",
      ]),
    )
    const sol61 = reg.resolveModel("gpt-6.1-sol")
    expect(sol61.surfaceId).toBe("openai-responses")
    expect(sol61.capabilities.effort.levels).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ])
    expect(sol61.capabilities.effort.default).toBe("medium")
    expect(sol61.capabilities.speedFast).toBe(true)
    expect(sol61.pricing.inputUSD).toBe(2)
    expect(sol61.pricing.outputUSD).toBe(10)
    expect(sol61.pricing.cacheReadUSD).toBe(0.1)
    expect(reg.resolveModel("gpt-6.1-sol-chat").vendorIds?.firstParty).toBe("gpt-6.1-sol")

    const sol6 = reg.resolveModel("gpt-6-sol")
    expect(sol6.capabilities.effort.levels).toContain("none")
    expect(sol6.capabilities.effort.levels).toContain("ultra")
    expect(sol6.capabilities.speedFast).toBe(true)
    expect(sol6.pricing.cacheReadUSD).toBe(0.2)

    const luna = reg.resolveModel("gpt-6-luna")
    expect(luna.capabilities.effort.levels).toContain("none")
    expect(luna.capabilities.effort.levels).not.toContain("ultra")
    expect(luna.capabilities.speedFast).toBe(true)
    expect(luna.pricing.inputUSD).toBe(0.1)
    expect(luna.pricing.outputUSD).toBe(0.5)
    expect(luna.knowledgeCutoff).toBe("2026-05-18")

    const terra61 = reg.resolveModel("gpt-6.1-terra")
    expect(terra61.surfaceId).toBe("openai-responses")
    expect(terra61.capabilities.effort.levels).toEqual([
      "none",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ])
    expect(terra61.capabilities.effort.default).toBe("medium")
    expect(terra61.capabilities.contextWindow).toBe(1_050_000)
    expect(terra61.pricing.inputUSD).toBe(1)
    expect(terra61.pricing.outputUSD).toBe(5)
    expect(terra61.pricing.cacheReadUSD).toBe(0.05)
    expect(terra61.vendorIds?.firstParty).toBe("gpt-6.1-terra")
    const terra61chat = reg.resolveModel("gpt-6.1-terra-chat")
    expect(terra61chat.surfaceId).toBe("openai-chat-completions")
    expect(terra61chat.vendorIds?.firstParty).toBe("gpt-6.1-terra")
    expect(terra61chat.capabilities.tools.userDefined).toBe(false)
    expect(terra61chat.capabilities.effort.levels).toEqual(["low", "medium", "high", "xhigh"])
  })

  it("registers gpt-5.6 Sol on the Responses surface with current capability + pricing data", () => {
    const reg = makeTestRegistry()
    const ids = registerOpenAIModels(reg.models)

    expect(ids).toContain("gpt-5.6-sol")
    const m = reg.resolveModel("gpt-5.6")
    expect(m.id).toBe("gpt-5.6-sol")
    expect(m.providerId).toBe("openai")
    expect(m.surfaceId).toBe("openai-responses")
    expect(m.capabilities.contextWindow).toBe(1_050_000)
    expect(m.capabilities.maxOutputTokens).toBe(128_000)
    expect(m.capabilities.effort.levels).toEqual([
      "none",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ])
    expect(m.capabilities.thinking.visible).toBe(true)
    expect(m.capabilities.speedFast).toBe(true)
    expect(m.knowledgeCutoff).toBe("2026-02-16")
    expect(m.pricing.inputUSD).toBe(4)
    expect(m.pricing.outputUSD).toBe(20)
    expect(m.pricing.cacheWriteUSD).toBe(5)
    expect(m.pricing.cacheReadUSD).toBe(0.4)
  })

  it("registers the gpt-5.6 family tiers and maps Chat aliases to real model ids", () => {
    const reg = makeTestRegistry()
    const ids = registerOpenAIModels(reg.models)

    expect(ids).toEqual(
      expect.arrayContaining([
        "gpt-6.2-astra",
        "gpt-6.2-astra-chat",
        "gpt-6.2-sol",
        "gpt-6.2-sol-chat",
        "gpt-6-astra",
        "gpt-6-astra-chat",
        "gpt-5.6-sol",
        "gpt-5.6-terra",
        "gpt-5.6-luna",
        "gpt-5.5-pro",
        "gpt-5.4-pro",
        "gpt-5.4",
        "gpt-5.4-mini",
        "gpt-5.4-nano",
      ]),
    )
    expect(reg.resolveModel("gpt-5.6-terra").pricing.inputUSD).toBe(2)
    expect(reg.resolveModel("gpt-5.6-terra").pricing.outputUSD).toBe(12)
    expect(reg.resolveModel("gpt-5.6-luna").pricing.inputUSD).toBe(0.2)
    expect(reg.resolveModel("gpt-5.6-luna").pricing.outputUSD).toBe(1.2)
    expect(reg.resolveModel("gpt-5.6-terra").capabilities.effort.levels).toContain("ultra")
    expect(reg.resolveModel("gpt-5.6-luna").capabilities.effort.levels).toEqual([
      "none",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ])

    const chat = reg.resolveModel("gpt-5.6-chat")
    expect(chat.id).toBe("gpt-5.6-sol-chat")
    expect(chat.surfaceId).toBe("openai-chat-completions")
    expect(chat.vendorIds?.firstParty).toBe("gpt-5.6-sol")
    expect(chat.capabilities.thinking.visible).toBe(false)
    expect(chat.capabilities.serverSideHistory).toBe(false)

    const pro = reg.resolveModel("gpt-5.4-pro")
    expect(pro.surfaceId).toBe("openai-responses")
    expect(pro.pricing.inputUSD).toBe(30)
    expect(pro.pricing.outputUSD).toBe(180)
    expect(pro.capabilities.effort.levels).toEqual(["medium", "high", "xhigh"])
  })

  it("keeps gpt-5.5 and gpt-5.5-chat for compatibility", () => {
    const reg = makeTestRegistry()
    registerOpenAIModels(reg.models)

    const responses = reg.resolveModel("gpt-5.5")
    expect(responses.surfaceId).toBe("openai-responses")
    expect(responses.pricing.outputUSD).toBe(30)

    const chat = reg.resolveModel("gpt-5.5-chat")
    expect(chat.surfaceId).toBe("openai-chat-completions")
    expect(chat.vendorIds?.firstParty).toBe("gpt-5.5")
  })

  it("marks every OpenAI model as sharing one context window for input + output", () => {
    // OpenAI validates `input_tokens + max_output_tokens <= context_window`
    // and rejects over-budget requests with `context_length_exceeded`. The
    // agent's output-budget clamp keys off this capability flag, so EVERY
    // OpenAI surface (Chat AND Responses, including the gpt-5.5 flagship
    // that triggered the original incident) must declare it. A missing flag
    // on a Responses table silently disables the clamp for that model.
    const reg = makeTestRegistry()
    const ids = registerOpenAIModels(reg.models)

    for (const id of ids) {
      const m = reg.resolveModel(id)
      expect(
        m.capabilities.outputTokensShareContextWindow,
        `${id} must set outputTokensShareContextWindow`,
      ).toBe(true)
    }
  })
})

describe("bootstrapOpenAI", () => {
  it("registers the adapter with both surfaces and the model catalog", () => {
    clearModelRegistry()
    clearProviderRegistry()
    bootstrapOpenAI()

    const adapter = resolveProvider("openai")
    expect(adapter.surfaces).toContain("openai-chat-completions")
    expect(adapter.surfaces).toContain("openai-responses")
    expect(findModel("gpt-5.6")?.id).toBe("gpt-5.6-sol")
    expect(findModel("gpt-5.6-chat")?.surfaceId).toBe("openai-chat-completions")
    expect(findModel("gpt-4o")?.surfaceId).toBe("openai-chat-completions")
    expect(findModel("o3")?.surfaceId).toBe("openai-responses")
  })

  it("registers no remote compaction while its switch is off", () => {
    expect(REMOTE_COMPACT_ENABLED).toBe(false)
    expect(resolveProvider("openai").compact).toBeUndefined()
    expect(openaiAdapter.compact).toBeFunction()
  })
})

describe("OpenAI title profile", () => {
  it("uses Luna at low effort with strict structured output for titles", () => {
    const profile = openaiAdapter.recommendUtilityModel()
    expect(profile).toEqual({
      modelId: "gpt-6-luna",
      effort: "low",
      structured: "json_schema",
      stream: "required",
    })
    if (!profile) throw new Error("OpenAI is missing its title profile")
    const model = resolveModel(profile.modelId)
    expect(model.providerId).toBe("openai")
    expect(model.surfaceId).toBe("openai-responses")
    expect(model.capabilities.structuredOutputs).toBe(true)

    const schema = {
      type: "object",
      properties: { title: { type: "string" } },
      required: ["title"],
      additionalProperties: false,
    }
    const request: CanonicalRequest = {
      modelId: model.id,
      purpose: "title",
      messages: [userText("Explain why basil leaves wilt")],
      thinking: { mode: "off" },
      effort: profile.effort,
      stream: profile.stream === "required",
      outputFormat: { type: "json_schema", name: "session_title", schema, strict: true },
    }
    expect(buildOpenAIResponsesBody(request, model)).toMatchObject({
      model: "gpt-6-luna",
      reasoning: { effort: "low" },
      stream: true,
      text: { format: { type: "json_schema", name: "session_title", schema, strict: true } },
    })
  })
})

describe("openaiAdapter request routing", () => {
  it("routes OAuth Responses traffic to the Codex backend path and forwards auth metadata", async () => {
    const request = await captureOpenAIResponseRequest(
      {
        kind: "oauth",
        token: "AT",
        baseUrl: "https://chatgpt.com/backend-api/codex/",
        headers: { "ChatGPT-Account-ID": "acct-1" },
      },
      { generation: { maxOutputTokens: 64 } },
    )

    expect(request.url).toBe("https://chatgpt.com/backend-api/codex/responses")
    expect(request.headers?.authorization).toBe("Bearer AT")
    expect(request.headers?.["ChatGPT-Account-ID"]).toBe("acct-1")
    const body = JSON.parse(String(request.body))
    expect(body.model).toBe("gpt-5.5")
    expect(body).not.toHaveProperty("instructions")
    // With no system prompt there is no developer item.
    expect(body.input).toHaveLength(1)
    expect(body.input[0].role).toBe("user")
    expect(body.store).toBe(false)
    expect(body.max_output_tokens).toBeUndefined()
  })

  it("sends the system prompt as input[0] on OAuth and as instructions on an API key", async () => {
    const system = [
      { type: "text" as const, text: "Rule A." },
      { type: "text" as const, text: "Rule B." },
    ]
    const oauth = { kind: "oauth" as const, token: "AT", baseUrl: "https://chatgpt.com/x" }
    const read = async (...args: Parameters<typeof captureOpenAIResponseRequest>) =>
      JSON.parse(String((await captureOpenAIResponseRequest(...args)).body))

    const first = await read(oauth, { system })
    expect(first).not.toHaveProperty("instructions")
    expect(first.input).toHaveLength(2)
    expect(first.input[0]).toEqual({
      type: "message",
      id: expect.stringMatching(/^msg_[0-9a-f]{32}$/),
      role: "developer",
      content: [{ type: "input_text", text: "Rule A.\n\nRule B." }],
    })

    // The same text gives the same id. A different text gives a different id.
    const again = await read(oauth, { system, messages: [userText("other")] })
    expect(again.input[0]).toEqual(first.input[0])
    const changed = await read(oauth, { system: system.slice(0, 1) })
    expect(changed.input[0].id).not.toBe(first.input[0].id)

    const apiKey = await read({ kind: "api-key", key: "sk-test" }, { system })
    expect(apiKey.instructions).toBe("Rule A.\n\nRule B.")
    expect(apiKey.input).toHaveLength(1)
    expect(apiKey.input[0].role).toBe("user")
  })

  it("keeps API-key Responses traffic on the public API path", async () => {
    const request = await captureOpenAIResponseRequest(
      { kind: "api-key", key: "sk-test" },
      { generation: { maxOutputTokens: 64 } },
    )

    expect(request.url).toBe("https://api.openai.com/v1/responses")
    expect(request.headers?.authorization).toBe("Bearer sk-test")
    const body = JSON.parse(String(request.body))
    expect(body.model).toBe("gpt-5.5")
    expect(body.instructions).toBe("")
    expect(body.store).toBe(false)
    expect(body.max_output_tokens).toBe(64)
  })

  it("drops previous_response_id on the OAuth/store:false path (no server-side chain)", async () => {
    // OAuth forces store:false. previous_response_id requires a stored prior
    // turn, so shipping it would 400 / silently desync. The adapter must strip
    // it. This is the combination the original incident ran under
    // (ChatGPT-Codex OAuth, store:false), where stateful resend was never
    // possible regardless of the canonical pointer.
    const request = await captureOpenAIResponseRequest(
      {
        kind: "oauth",
        token: "AT",
        baseUrl: "https://chatgpt.com/backend-api/codex/",
        headers: { "ChatGPT-Account-ID": "acct-1" },
      },
      { previousResponseId: "resp_prev" },
    )

    const body = JSON.parse(String(request.body))
    expect(body.store).toBe(false)
    expect(body.previous_response_id).toBeUndefined()
  })

  it("drops previous_response_id on the default API-key path (store defaults false)", async () => {
    // Even on API-key auth, store defaults to false, so the same invariant
    // holds: no server-side chain => no pointer. Closing the stateful loop
    // would require deliberately setting vendor.openai.store=true AND a
    // delta-resend agent loop, both out of scope here.
    const request = await captureOpenAIResponseRequest(
      { kind: "api-key", key: "sk-test" },
      { previousResponseId: "resp_prev" },
    )

    const body = JSON.parse(String(request.body))
    expect(body.store).toBe(false)
    expect(body.previous_response_id).toBeUndefined()
  })

  it("keeps previous_response_id when store is explicitly true (vendor opt-in)", async () => {
    // The pointer is honored only when the server actually kept the prior
    // turn (store:true). In OpenAI's reference Codex client that is Azure-only
    // (codex-rs/core/src/client.rs:883: store = is_azure_responses_endpoint());
    // we additionally expose vendor.openai.store=true as an explicit opt-in.
    // store:true is the precondition — NOT auth.kind. API-key alone is still
    // store:false.
    const request = await captureOpenAIResponseRequest(
      { kind: "api-key", key: "sk-test" },
      { previousResponseId: "resp_prev", vendor: { openai: { store: true } } },
    )

    const body = JSON.parse(String(request.body))
    expect(body.store).toBe(true)
    expect(body.previous_response_id).toBe("resp_prev")
  })
})

describe("openaiProviderPlugin auth strategy", () => {
  it("exposes API-key auth and OAuth login strategies", () => {
    expect(openaiProviderPlugin.apiKeyAuth).toBe(openAIApiKeyAuth)
    expect(openaiProviderPlugin.oauthLogin).toBe(openAIOAuthLogin)
  })

  it("declares the OpenAI API-key credential codec", () => {
    expect(openAIApiKeyAuth.serviceId).toBe(OPENAI_API_KEY_AUTH.serviceId)
    expect(openAIApiKeyAuth.displayName).toBe("OpenAI API Key")

    const write = buildOpenAIApiKeyCredential("sk-test")
    expect(write).toEqual({
      serviceId: "openai-api-key",
      displayName: "OpenAI API Key",
      secrets: { tokenType: "api-key", apiKey: "sk-test" },
    })
    expect(readOpenAIApiKey(write.secrets)).toBe("sk-test")
    expect(readOpenAIApiKey({ tokenType: "api-key" })).toBeNull()
    expect(openAIApiKeyAuth.inspectCredential?.(write.secrets)).toEqual({ usable: true })
    expect(openAIApiKeyAuth.inspectCredential?.({ tokenType: "api-key" })).toEqual({
      usable: false,
    })
  })

  it("declares Codex-compatible OpenAI OAuth login settings", () => {
    const config = openAIOAuthLogin.config()
    expect(config.clientId).toBe("app_EMoamEEZ73f0CkXaXp7hrann")
    expect(config.authorizeUrl).toBe("https://auth.openai.com/oauth/authorize")
    expect(config.tokenUrl).toBe("https://auth.openai.com/oauth/token")
    expect(config.tokenRequestEncoding).toBe("form")
    expect(config.tokenRequestIncludesState).toBe(false)
    expect(config.scopes).toContain("offline_access")
  })

  it("inspects OAuth credentials without exposing tokens", () => {
    const info = openAIOAuthLogin.inspectCredential?.({
      tokenType: "oauth",
      accessToken: "AT",
      refreshToken: "RT",
      expiresAt: 1_700_000_000_000,
      accountId: "acct-1",
      userId: "user-1",
      scopes: ["openid", "profile"],
    })

    expect(info).toEqual({
      usable: true,
      expiresAt: 1_700_000_000_000,
      hasRefreshToken: true,
      accountId: "acct-1",
      scopes: ["openid", "profile"],
    })
    expect(JSON.stringify(info)).not.toContain("AT")
    expect(JSON.stringify(info)).not.toContain("RT")
  })

  it("aborts device-code polling while waiting for authorization", async () => {
    const ac = new AbortController()
    let requests = 0
    const networkClient = {
      async request() {
        requests++
        return {
          ok: false,
          status: 403,
          headers: new Headers(),
          body: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
          transport: { id: "test" },
          text: async () => "authorization pending",
          json: async () => ({}),
        }
      },
    }

    const promise = openAIOAuthLogin.deviceCode!.complete(
      {
        verificationUrl: "https://auth.example.test/device",
        userCode: "ABCD-EFGH",
        pollIntervalMs: 60_000,
        providerData: { deviceAuthId: "dev-1" },
      },
      { networkClient, signal: ac.signal },
    )
    await Promise.resolve()
    ac.abort()

    await expect(promise).rejects.toThrow("aborted")
    expect(requests).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

describe("validateOpenAIRequest", () => {
  function setup() {
    clearModelRegistry()
    clearProviderRegistry()
    bootstrapOpenAI()
  }

  it("accepts a plain Responses request on gpt-5.6 with the raw none effort", () => {
    setup()
    const adapter = resolveProvider("openai")
    const model = resolveModel("gpt-5.6")
    const req: CanonicalRequest = {
      modelId: "gpt-5.6",
      messages: [userText("hi")],
      effort: "none",
    }
    expect(adapter.validate(req, model).ok).toBe(true)
  })

  it("accepts Codex ultra effort on gpt-6 Astra and gpt-5.6 Sol/Terra and rejects it on Luna", () => {
    setup()
    const adapter = resolveProvider("openai")
    const req = (modelId: string): CanonicalRequest => ({
      modelId,
      messages: [userText("hi")],
      effort: "ultra",
    })
    expect(adapter.validate(req("gpt-6-astra"), resolveModel("gpt-6-astra")).ok).toBe(true)
    expect(adapter.validate(req("gpt-5.6-sol"), resolveModel("gpt-5.6-sol")).ok).toBe(true)
    expect(adapter.validate(req("gpt-5.6-terra"), resolveModel("gpt-5.6-terra")).ok).toBe(true)
    const luna = adapter.validate(req("gpt-5.6-luna"), resolveModel("gpt-5.6-luna"))
    expect(luna.ok).toBe(false)
    expect(luna.errors.some((e) => e.capability === "effort")).toBe(true)
  })

  it("rejects API none effort on gpt-6 Astra (docs do not list none)", () => {
    setup()
    const adapter = resolveProvider("openai")
    const res = adapter.validate(
      { modelId: "gpt-6-astra", messages: [userText("hi")], effort: "none" },
      resolveModel("gpt-6-astra"),
    )
    expect(res.ok).toBe(false)
    expect(res.errors.some((e) => e.capability === "effort")).toBe(true)
  })

  it("rejects previousResponseId on the Chat surface (no server-side history)", () => {
    setup()
    const adapter = resolveProvider("openai")
    const model = resolveModel("gpt-5.5-chat")
    const req: CanonicalRequest = {
      modelId: "gpt-5.5-chat",
      messages: [userText("hi")],
      previousResponseId: "resp_123",
    }
    const res = adapter.validate(req, model)
    expect(res.ok).toBe(false)
    expect(res.errors.some((e) => e.capability === "serverSideHistory")).toBe(true)
  })

  it("rejects an unsupported effort level", () => {
    setup()
    const adapter = resolveProvider("openai")
    const model = resolveModel("gpt-4o")
    const req: CanonicalRequest = { modelId: "gpt-4o", messages: [userText("hi")], effort: "high" }
    const res = adapter.validate(req, model)
    expect(res.ok).toBe(false)
    expect(res.errors.some((e) => e.capability === "effort")).toBe(true)
  })

  it("accepts speed:fast on Codex Fast-capable models (gpt-6-astra / gpt-5.5 / gpt-5.6 / gpt-5.4)", () => {
    setup()
    const adapter = resolveProvider("openai")
    for (const id of ["gpt-6-astra", "gpt-5.5", "gpt-5.6", "gpt-5.4"] as const) {
      const res = adapter.validate(
        { modelId: id, messages: [userText("hi")], speed: "fast" },
        resolveModel(id),
      )
      expect(res.ok).toBe(true)
    }
  })

  it("rejects speed:fast on gpt-4o / mini and offers a degrade that drops speed", () => {
    setup()
    const adapter = resolveProvider("openai")
    const model = resolveModel("gpt-4o")
    const res = adapter.validate(
      { modelId: "gpt-4o", messages: [userText("hi")], speed: "fast" },
      model,
    )
    expect(res.ok).toBe(false)
    expect(res.errors[0]?.capability).toBe("speedFast")
    expect(res.degrade?.speed).toBeUndefined()
    expect(resolveModel("gpt-5.4-mini").capabilities.speedFast).toBe(false)
    expect(resolveModel("gpt-5.4-nano").capabilities.speedFast).toBe(false)
  })
})

describe("GPT-6 Chat caps and sub-agent picks", () => {
  it("flags Chat tools off and trims Chat effort per live probe (2026-09-29)", () => {
    const reg = makeTestRegistry()
    registerOpenAIModels(reg.models)
    const sol61 = reg.resolveModel("gpt-6.1-sol-chat")
    expect(sol61.capabilities.tools.userDefined).toBe(false)
    expect(sol61.capabilities.effort.levels).toEqual(["low", "medium", "high", "xhigh"])
    expect(reg.resolveModel("gpt-6-sol-chat").capabilities.tools.userDefined).toBe(false)
    const luna = reg.resolveModel("gpt-6-luna-chat")
    expect(luna.capabilities.tools.userDefined).toBe(false)
    expect(luna.capabilities.effort.levels).not.toContain("ultra")
    expect(reg.resolveModel("gpt-6-astra-chat").capabilities.tools.userDefined).toBe(true)
  })

  it("keeps sub-agent recommendations on tool-capable models", () => {
    const reg = makeTestRegistry()
    registerOpenAIModels(reg.models)
    expect(findOpenAIModelByTags(["chat", "fast"])).toBe("gpt-5.6-luna-chat")
    // Newest flagship first (2026-12-12): 6.3-astra-chat / 6.3-astra.
    expect(findOpenAIModelByTags(["flagship", "chat"])).toBe("gpt-6.3-astra-chat")
    expect(findOpenAIModelByTags(["flagship", "reasoning"])).toBe("gpt-6.3-astra")
  })
})

describe("remaining API models (2026-09-29)", () => {
  const NEW = [
    "gpt-5.1",
    "gpt-5.2",
    "gpt-5.2-pro",
    "gpt-5.3-codex",
    "gpt-5-mini",
    "gpt-5-nano",
    "gpt-5-pro",
    "chat-latest",
    "o3-pro",
    "gpt-4.1-mini",
  ]
  const REMOVED = [
    "gpt-5.1-chat-latest",
    "gpt-5.1-codex",
    "gpt-5.1-codex-max",
    "gpt-5.1-codex-mini",
    "gpt-5.2-codex",
    "gpt-5.2-chat-latest",
    "gpt-5.3-chat-latest",
    "gpt-5-codex",
    "gpt-5-chat-latest",
    "o3-deep-research",
    "o4-mini-deep-research",
    "gpt-5-search-api",
    "gpt-4",
    "gpt-4-turbo",
    "gpt-3.5-turbo",
    // Gone from live /v1/models 2026-11-15 (shut down 2026-10-23).
    "o1",
    "o1-pro",
    "o3-mini",
    "o4-mini",
    "gpt-4.1-nano",
  ]
  const PRO = ["gpt-5.2-pro", "gpt-5-pro", "o3-pro"]

  it("registers all 10 ids and none of the removed ids", () => {
    const ids = registerOpenAIModels(makeTestRegistry().models)
    for (const id of NEW) expect(ids).toContain(id)
    for (const id of REMOVED) {
      expect(ids).not.toContain(id)
      expect(ids).not.toContain(`${id}-chat`)
    }
  })

  it("Pro entries have no chat sibling and cacheRead equals input", () => {
    const reg = makeTestRegistry()
    const ids = registerOpenAIModels(reg.models)
    for (const id of PRO) {
      expect(ids).not.toContain(`${id}-chat`)
      const p = reg.resolveModel(id).pricing
      expect(p.cacheReadUSD).toBe(p.inputUSD)
    }
    expect(ids).not.toContain("gpt-5.3-codex-chat")
  })

  it("keeps effort ladders", () => {
    const reg = makeTestRegistry()
    registerOpenAIModels(reg.models)
    const eff = (id: string) => reg.resolveModel(id).capabilities.effort.levels
    expect(eff("chat-latest")).toEqual(["medium"])
    expect(eff("chat-latest-chat")).toEqual(["medium"])
    expect(eff("gpt-5-pro")).toEqual(["high"])
    expect(eff("gpt-5.1")).toEqual(["none", "low", "medium", "high"])
    expect(eff("gpt-5.2")).toEqual(["none", "low", "medium", "high", "xhigh"])
    expect(eff("gpt-5.2-pro")).toEqual(["medium", "high", "xhigh"])
    expect(eff("gpt-5-mini")).toEqual(["minimal", "low", "medium", "high"])
    expect(eff("o3-pro")).toEqual(["low", "medium", "high"])
    expect(eff("gpt-4.1-mini")).toEqual([])
    expect(reg.resolveModel("gpt-4.1-mini").capabilities.acceptsTemperature).toBe(true)
  })

  it("marks deprecated models in displayName", () => {
    const reg = makeTestRegistry()
    registerOpenAIModels(reg.models)
    expect(reg.resolveModel("gpt-5-pro").displayName).toContain("(deprecated 2026-12-11)")
    expect(reg.resolveModel("o3-pro").displayName).toContain("(deprecated 2026-12-11)")
  })
})
