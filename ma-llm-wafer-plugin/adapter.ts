/**
 * Wafer `ProviderAdapter` — an OpenAI-compatible gateway.
 *
 * Wafer (pass.wafer.ai) is an OpenAI Chat Completions-compatible gateway
 * to many upstream models (GLM, Kimi, Qwen, DeepSeek, MiniMax), so this
 * adapter REUSES `plugins/llm-openai`'s wire layer wholesale
 * (`buildOpenAIChatBody`, `translateOpenAIChatStream`,
 * `buildOpenAIHeaders`, `validateOpenAIRequest`). Only the endpoint,
 * model catalog, auth strategy, and optional ZDR header differ.
 *
 * This is the same reuse pattern as `plugins/llm-openrouter` — one
 * provider adapts the shared OpenAI wire to its own gateway.
 *
 * Auth: a Bearer key from minimal-agent's provider auth store, passed via
 * `RunContext.auth = { kind: "api-key", key }`.
 *
 * @module llm/providers/wafer/adapter
 */

import { type CanonicalEvent, isEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import {
  classifyUpstreamError,
  type ErrorClassFields,
  tagUpstreamError,
} from "@minimal-agent/core/plugin-api/llm/errors"
import {
  buildOpenAIChatBody,
  buildOpenAIHeaders,
  type OpenAIChatChunk,
  translateOpenAIChatStream,
  validateOpenAIRequest,
} from "@minimal-agent/core/plugin-api/llm/openai-chat"
import type { RunContext } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type {
  MediaLimits,
  ModelRegistrar,
  ProviderPlugin,
  ProviderSetupContext,
} from "@minimal-agent/core/plugin-api/llm/provider-plugin"
import type { NetworkClient } from "@minimal-agent/core/plugin-api/net/types"
import {
  CHAT_REPLY_GRACE_MS,
  CHAT_USAGE_GRACE_MS,
  chatHasUsage,
  chatReplyComplete,
  parseSse,
} from "@minimal-agent/core/plugin-api/utils/sse-parser"

import { waferApiKeyAuth } from "./auth.ts"
import { waferMediaLimits } from "./input-formats.ts"
import type {
  ModelEntry,
  ProviderAdapter,
  SubagentModelRecommendation,
  SurfaceId,
  ValidationResult,
} from "./lib/host-types.ts"
import {
  findWaferModelByTags,
  registerWaferModel,
  registerWaferModels,
  waferModelVersionToken,
} from "./models.ts"
import {
  accumulateWaferUsage,
  fetchWaferSessionInfo,
  primeWaferSessionInfo,
  setWaferRateLimits,
} from "./session-info.ts"
import { CHAT_COMPLETIONS_URL } from "./wire-constants.ts"

/** Wafer adapter. Speaks the OpenAI Chat surface against Wafer's host. */
export const waferAdapter: ProviderAdapter = {
  id: "wafer",
  displayName: "Wafer",
  surfaces: ["openai-chat-completions"] satisfies ReadonlyArray<SurfaceId>,

  validate(req, model): ValidationResult {
    return validateOpenAIRequest(req, model)
  },

  /** Images only on vision models (`image_url`), core default sizes. */
  mediaLimits(model: ModelEntry): MediaLimits {
    return waferMediaLimits(model)
  },

  async *run(
    req: CanonicalRequest,
    model: ModelEntry,
    ctx: RunContext,
  ): AsyncIterable<CanonicalEvent> {
    const auth = ctx.auth
    if (auth.kind === "api-key" && !auth.key) {
      throw new Error("Wafer adapter: missing api-key (run minimal-agent provider wafer login)")
    }

    const headers = buildOpenAIHeaders({ auth })
    // Optional Zero Data Retention header (model must support it).
    // Set Wafer-ZDR on every request when the model advertises zdr_supported.
    // The header is harmless when ZDR is unsupported.

    const body = buildOpenAIChatBody(req, model)
    ctx.debug?.header(`POST ${CHAT_COMPLETIONS_URL}`)
    ctx.debug?.kv("model", body.model)
    ctx.debug?.kv("provider", "wafer")
    ctx.debug?.headers(headers)
    ctx.debug?.body(body)

    const networkClient = ctx.networkClient as NetworkClient | undefined
    if (!networkClient) throw new Error("wafer: no network client on RunContext")
    const response = await networkClient.request({
      label: "wafer.chat.completions",
      method: "POST",
      url: CHAT_COMPLETIONS_URL,
      headers,
      body: JSON.stringify(body),
      signal: req.signal,
    })

    if (!response.ok) {
      const text = await response.text()
      throw taggedHttpError("Wafer API", response.status, text, response.headers)
    }
    // Capture rate-limit headers for the status-bar footer. Best-effort +
    // non-throwing; no behavior change to the stream below.
    setWaferRateLimits(response.headers)
    if (!response.body) {
      throw new Error("Wafer API: empty response body for stream")
    }
    // Accumulate usage from the stream's terminal message_delta event so the
    // footer displays per-session token totals and estimated cost.
    for await (const ev of translateOpenAIChatStream(
      parseSse<OpenAIChatChunk>(response.body, {
        signal: req.signal,
        stopAfter: chatReplyComplete,
        stopGraceMs: CHAT_REPLY_GRACE_MS,
        usageGraceMs: CHAT_USAGE_GRACE_MS,
        hasUsage: chatHasUsage,
        onGraceExpired: (d) =>
          ctx.debug?.kv("stop_grace", `usage=${d.usageSeen ? "yes" : "no"} waited=${d.waitedMs}ms`),
      }),
    )) {
      if (isEvent(ev, "message_delta")) {
        accumulateWaferUsage(ev.usage)
      }
      yield ev
    }
  },

  /**
   * Recommend Wafer models per abstract sub-agent role, from THIS
   * provider's own catalog by tag. scout → a `cheap` + `scout` model
   * (GLM-5.3-Flash); balanced → a `balanced` model (GLM-5.2);
   * deep → a `flagship` + `deep` reasoning model (GLM-5.3).
   */
  recommendSubagentModels(): SubagentModelRecommendation[] {
    const byTier: Array<{ role: string; tags: string[] }> = [
      { role: "scout", tags: ["cheap", "scout"] },
      { role: "balanced", tags: ["balanced"] },
      { role: "deep", tags: ["flagship", "deep"] },
    ]
    const recs: SubagentModelRecommendation[] = []
    for (const { role, tags } of byTier) {
      const modelId = findWaferModelByTags(tags)
      if (modelId) recs.push({ role, modelId })
    }
    return recs
  },
}

// ---------------------------------------------------------------------------
// Error classification (mirrors the OpenAI adapter's taggedHttpError)
// ---------------------------------------------------------------------------

/**
 * Parse the Wafer error code out of a non-2xx JSON body. Wafer returns the
 * standard OpenAI error shape: `{"error":{"message":"…","type":"…","code":"…"}}`.
 */
function parseWaferErrorCode(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: string; type?: string } }
    return parsed?.error?.code ?? parsed?.error?.type ?? undefined
  } catch {
    return undefined
  }
}

/**
 * Build the error for a non-2xx response. Status, the body error code, and
 * `Retry-After` go through `classifyUpstreamError`; the retry tag and the
 * error class (transient, recoverable, permanent) are stamped on the error,
 * so the host loop decides from the class.
 */
export function taggedHttpError(
  label: string,
  status: number,
  body: string,
  headers?: { get(name: string): string | null } | null,
): Error & ErrorClassFields & { streamErrorType?: string } {
  const upstreamCode = parseWaferErrorCode(body)
  // Status, error code, and Retry-After become the error class the loop reads.
  const c = classifyUpstreamError({
    httpStatus: status,
    upstreamCode,
    retryAfter: headers?.get("retry-after") ?? null,
  })
  return tagUpstreamError(new Error(`${label} ${status}: ${body}`), c)
}

// The registrar captured at register(ctx), so the ad-hoc hook (called WITHOUT
// a ctx) can still register a live-only slug the static catalog does not know.
let capturedModels: ModelRegistrar | undefined

/**
 * Register the Wafer adapter + catalog through the setup context. The catalog
 * enters via `ctx.models`, the adapter via `ctx.providers`. A no-`ctx` call is
 * a no-op (nothing to register into).
 */
export function bootstrapWafer(ctx?: ProviderSetupContext): void {
  if (!ctx?.models || !ctx.providers) return
  capturedModels = ctx.models
  registerWaferModels(ctx.models)
  ctx.providers.register(waferAdapter)
}

/** Register a one-off Wafer model that is not in the built-in catalog. */
export function registerWaferAdHocModel(modelId: string): void {
  if (!capturedModels) return
  registerWaferModel({ id: modelId }, capturedModels)
}

/** This provider packaged for the {@link ProviderPlugin} registry. */
export const waferProviderPlugin: ProviderPlugin = {
  id: "wafer",
  displayName: "Wafer",
  shortCode: "wf",
  register: bootstrapWafer,
  registerAdHocModel: registerWaferAdHocModel,
  apiKeyAuth: waferApiKeyAuth,
  fetchSessionInfo: fetchWaferSessionInfo,
  primeSessionInfo: primeWaferSessionInfo,
  /**
   * Version token for dense labels: extract the model family name
   * stripped of vendor prefixes and suffixes.
   *
   * - `GLM-5.3` → `5.3`
   * - `GLM-5.3-Flash` → `5.3-Flash`
   * - `Kimi-K3` → `K3`
   * - `Kimi-K3.1-Pro` → `K3.1-Pro`
   * - `DeepSeek-V4-Pro` → `V4-Pro`
   */
  modelVersionToken(modelId: string): string | undefined {
    return waferModelVersionToken(modelId)
  },
}
