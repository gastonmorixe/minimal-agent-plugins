/**
 * Generic endpoint provider adapter.
 *
 * This provider has no built-in wire format. It reads the selected runtime
 * surface from MINIMAL_AGENT_FORMAT, looks up a registered SurfaceCodec, and
 * delegates request construction + stream translation to that codec.
 *
 * @module llm/providers/generic-endpoint/adapter
 */

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import {
  defaultCapabilities,
  type EffortSupport,
} from "@minimal-agent/core/plugin-api/llm/capabilities"
import {
  classifyUpstreamError,
  type ErrorClassFields,
  parseRetryAfterMs,
  tagUpstreamError,
} from "@minimal-agent/core/plugin-api/llm/errors"
import type { RunContext } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type {
  MediaLimits,
  ModelRegistrar,
  ProviderPlugin,
  ProviderSetupContext,
  ProviderStartupContext,
} from "@minimal-agent/core/plugin-api/llm/provider-plugin"
import type {
  SurfaceBuildRequestInput,
  SurfaceCodec,
  SurfaceCodecRegistry,
} from "@minimal-agent/core/plugin-api/llm/surface-codec"
import type { TokenEstimator } from "@minimal-agent/core/plugin-api/llm/token-estimate"
import type { NetworkClient, NetworkResponse } from "@minimal-agent/core/plugin-api/net/types"

import {
  estimatorForFamily,
  familyForModelId,
  type TokenizerFamily,
} from "../ma-token-estimate-kit/src/index.ts"

import {
  deltaProxyHeaders,
  normalizeEndpoint,
  readGenericEndpointConfig,
  redactDeltaProxyHeaders,
} from "./config.ts"
import {
  openAIChatDeltaCodec,
  type RetryableSurfaceCodec,
  type SurfaceRequest,
} from "./delta-codec.ts"
import { genericImageOnlyCaps, genericMediaLimits } from "./input-formats.ts"
import type { ModelEntry, ProviderAdapter, ValidationResult } from "./lib/host-types.ts"
import { fetchGenericEndpointModelLimits, type ProbedModelLimits } from "./models-probe.ts"
import { PRICING_GENERIC_ENDPOINT } from "./pricing.ts"

const PROVIDER_ID = "generic-endpoint"
const MAX_INLINE_RETRIES = 2

let capturedModels: ModelRegistrar | undefined
let capturedCodecs: SurfaceCodecRegistry | undefined

function codecList(): string {
  const ids = capturedCodecs?.list().map((c) => c.surfaceId) ?? []
  return ids.length > 0 ? ids.sort().join(", ") : "none"
}

function selectedCodec(): SurfaceCodec {
  const { format } = readGenericEndpointConfig()
  const codec = capturedCodecs?.find(format)
  if (!codec) {
    throw new Error(
      `generic-endpoint: unknown format "${format}". Registered generic formats: ${codecList()}`,
    )
  }
  return codec
}

/**
 * A copy of `headers` with no `x-delta-*` header (any case). Only the adapter
 * sets the delta proxy headers. So a user `--auth-header x-delta-proxy-key`
 * cannot put the provider key in the proxy key slot or make a duplicate.
 */
function withoutDeltaHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (!name.toLowerCase().startsWith("x-delta-")) out[name] = value
  }
  return out
}

function selectedEndpoint(codec: SurfaceCodec): string {
  const { endpoint } = readGenericEndpointConfig()
  return codec.normalizeEndpoint
    ? codec.normalizeEndpoint(endpoint, codec.defaultPath)
    : normalizeEndpoint(endpoint, codec.defaultPath)
}

export const genericEndpointAdapter: ProviderAdapter = {
  id: PROVIDER_ID,
  displayName: "Generic Endpoint",
  surfaces: ["generic-endpoint"],

  validate(req: CanonicalRequest, model: ModelEntry): ValidationResult {
    return selectedCodec().validate(req, model)
  },

  /** Images only, when the model has image input (see `input-formats.ts`). */
  mediaLimits(model: ModelEntry): MediaLimits {
    return genericMediaLimits(model)
  },

  async *run(
    req: CanonicalRequest,
    model: ModelEntry,
    ctx: RunContext,
  ): AsyncIterable<CanonicalEvent> {
    const codec = selectedCodec() as RetryableSurfaceCodec
    const endpoint = selectedEndpoint(codec)
    const networkClient = ctx.networkClient as NetworkClient | undefined
    if (!networkClient) throw new Error("generic-endpoint: missing ctx.networkClient")

    const buildInput: SurfaceBuildRequestInput = { req, model, auth: ctx.auth, endpoint, ctx }
    // The delta proxy headers go on top of the codec headers. The provider
    // auth header from the codec stays unchanged, and the proxy forwards it.
    const proxyHeaders = deltaProxyHeaders(readGenericEndpointConfig().proxy)
    const withProxyHeaders = (r: SurfaceRequest): SurfaceRequest => ({
      ...r,
      headers: { ...withoutDeltaHeaders(r.headers), ...proxyHeaders },
    })
    let request: SurfaceRequest = withProxyHeaders(codec.buildRequest(buildInput))
    let response: NetworkResponse | undefined
    let handedToStream = false

    try {
      for (let attempt = 0; attempt <= MAX_INLINE_RETRIES; attempt++) {
        ctx.debug?.header(`${request.method} ${request.url}`)
        ctx.debug?.kv("provider", PROVIDER_ID)
        ctx.debug?.kv("surface", codec.surfaceId)
        ctx.debug?.kv("model", model.vendorIds?.firstParty ?? req.modelId)
        ctx.debug?.headers(redactDeltaProxyHeaders(request.headers ?? {}))
        if (request.body) ctx.debug?.body(request.body)

        response = await networkClient.request(request)

        if (response.ok) break

        const text = await response.text()
        if (attempt < MAX_INLINE_RETRIES && codec.onRetryableError) {
          const nextRequest = await codec.onRetryableError({
            status: response.status,
            body: text,
            response,
            input: buildInput,
            attempt,
          })
          if (nextRequest) {
            request = withProxyHeaders(nextRequest)
            continue
          }
        }

        // The codec maps its wire errors to a class; without a codec mapping
        // the status alone classifies. Retry-After is read here because the
        // codec only sees the status and the body.
        const err: Error & ErrorClassFields =
          codec.classifyError?.(response.status, text) ??
          tagUpstreamError(
            new Error(`Generic endpoint ${response.status}: ${text}`),
            classifyUpstreamError({ httpStatus: response.status }),
          )
        const retryAfterMs = parseRetryAfterMs(response.headers?.get("retry-after"))
        if (retryAfterMs !== undefined && err.retryAfterMs === undefined) {
          err.retryAfterMs = retryAfterMs
        }
        throw err
      }

      if (!response || !response.ok) {
        throw new Error("generic-endpoint: request failed without a response")
      }
      codec.onResponseHeaders?.(response.headers)
      if (!response.body) {
        throw new Error("generic-endpoint: empty response body")
      }
      handedToStream = true
      yield* codec.translateStream({ body: response.body, response, req, model, ctx })
    } finally {
      if (!handedToStream) codec.onRequestFailed?.({ input: buildInput })
    }
  },
}

/**
 * Select the token estimator of a generic-endpoint model. The order:
 * 1. The user tokenizer family (`MINIMAL_AGENT_TOKENIZER`).
 * 2. The kit family of the model id, then of the provider model id.
 * 3. The codec estimator, if the codec has one.
 * 4. `generic`: the endpoint can serve any model, so the fit on the union of
 *    12 reference tokenizers is the safest guess.
 *
 * @returns The estimator. It is never `undefined`.
 */
export function genericEndpointEstimator(
  modelId: string,
  providerModel: string | undefined,
  tokenizer: TokenizerFamily | undefined,
  codecEstimator?: TokenEstimator,
): TokenEstimator {
  const family =
    tokenizer ??
    familyForModelId(modelId) ??
    (providerModel ? familyForModelId(providerModel) : undefined)
  if (family) return estimatorForFamily(family)
  return codecEstimator ?? estimatorForFamily("generic")
}

/**
 * Register an ad-hoc model id for the generic endpoint using the selected
 * codec's default capabilities, tags, and pricing.
 *
 * When the user declares an effort ladder (`--effort-levels`), it is advertised
 * so startup effort validation accepts `--effort <level>`; effort is otherwise
 * pass-through and validated by the server.
 */
export function registerGenericEndpointAdHocModel(
  modelId: string,
  probedLimits?: ProbedModelLimits,
): void {
  if (!capturedModels) return
  const codec = selectedCodec()
  const { providerModel, effortLevels, imageInput, tokenizer, contextWindow, maxOutputTokens } =
    readGenericEndpointConfig()
  const effectiveContextWindow = contextWindow ?? probedLimits?.contextWindow
  const effectiveMaxOutputTokens = maxOutputTokens ?? probedLimits?.maxOutputTokens
  const baseCaps = {
    ...genericImageOnlyCaps(codec.defaultCapabilities ?? defaultCapabilities(), imageInput),
    ...(effectiveContextWindow !== undefined ? { contextWindow: effectiveContextWindow } : {}),
    ...(effectiveMaxOutputTokens !== undefined
      ? { maxOutputTokens: effectiveMaxOutputTokens }
      : {}),
  }
  // When the user declares an effort ladder (--effort-levels), advertise it so
  // startup effort validation accepts `--effort <level>`. The codec defaults
  // (e.g. GPT-4o chat) declare none, which otherwise rejects any effort.
  const capabilities =
    effortLevels && effortLevels.length > 0
      ? {
          ...baseCaps,
          // Effort is pass-through (the server validates the level), so accept
          // any user-declared ladder. Cast to the host's EffortLevel union: the
          // strings ride straight onto the wire, unvalidated by the client.
          effort: {
            levels: effortLevels as EffortSupport["levels"],
            default: effortLevels[effortLevels.length - 1] as EffortSupport["default"],
          },
        }
      : baseCaps
  capturedModels.register({
    id: modelId,
    providerId: PROVIDER_ID,
    surfaceId: codec.surfaceId,
    displayName: modelId,
    tags: codec.defaultTags ?? ["generic-endpoint", codec.surfaceId],
    capabilities,
    pricing: codec.defaultPricing ?? PRICING_GENERIC_ENDPOINT,
    estimateTokens: genericEndpointEstimator(
      modelId,
      providerModel,
      tokenizer,
      codec.estimateTokens,
    ),
    vendorIds: { firstParty: providerModel ?? modelId },
  })
}

/**
 * Wire the generic-endpoint provider into the host at startup.
 *
 * Captures the model and surface-codec registries from the setup context and
 * registers the provider adapter. A no-op when the context lacks either registry.
 */
export function bootstrapGenericEndpoint(ctx?: ProviderSetupContext): void {
  if (!ctx?.models || !ctx.providers) return
  capturedModels = ctx.models
  capturedCodecs = ctx.surfaceCodecs
  ctx.surfaceCodecs?.register(openAIChatDeltaCodec)
  ctx.providers.register(genericEndpointAdapter)
}

/**
 * Startup probe: query `/models` on the configured generic endpoint to learn
 * server-reported `contextWindow` and `maxOutputTokens` when the user did not
 * set them explicitly. Best-effort and non-throwing: failures keep the codec
 * defaults in place.
 */
export function probeGenericEndpointModel(ctx: ProviderStartupContext): void {
  if (!capturedModels) return
  let config: ReturnType<typeof readGenericEndpointConfig>
  let codec: SurfaceCodec
  let endpoint: string
  try {
    config = readGenericEndpointConfig()
    codec = selectedCodec()
    endpoint = selectedEndpoint(codec)
  } catch {
    return
  }
  if (config.contextWindow !== undefined && config.maxOutputTokens !== undefined) return
  void fetchGenericEndpointModelLimits({
    normalizedEndpoint: endpoint,
    auth: ctx.auth,
    modelId: ctx.modelId,
    ...(config.providerModel ? { providerModel: config.providerModel } : {}),
    ...(config.proxy ? { proxy: config.proxy } : {}),
  })
    .then((limits) => {
      if (!limits || !capturedModels) return
      registerGenericEndpointAdHocModel(ctx.modelId, limits)
    })
    .catch(() => {
      // Best-effort; codec defaults stay in place.
    })
}

export const genericEndpointProviderPlugin: ProviderPlugin = {
  id: PROVIDER_ID,
  displayName: "Generic Endpoint",
  shortCode: "gen",
  register: bootstrapGenericEndpoint,
  registerAdHocModel: registerGenericEndpointAdHocModel,
  onStartupProbe: probeGenericEndpointModel,
}
