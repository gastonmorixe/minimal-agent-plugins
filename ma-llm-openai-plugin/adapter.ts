/**
 * OpenAI `ProviderAdapter` implementation.
 *
 * One adapter, two surfaces. `adapter.run()` dispatches by
 * `ModelEntry.surfaceId`:
 *
 * - `"openai-chat-completions"`     → POST `/v1/chat/completions`, translated by
 *                          `translateOpenAIChatStream`.
 * - `"openai-responses"`→ POST `/v1/responses`, translated by
 *                          `translateOpenAIResponsesStream`.
 *                          `stripCitationMarkers` then removes the
 *                          citation markers the model writes into its text.
 *                          `sendResponses` selects HTTP or WebSocket.
 *
 * Like the Anthropic adapter, retry / watchdog / observer live one layer
 * up (provider-neutral); this file only knows the wire format. The
 * generic `parseSse` parser ignores the Responses API's `event:` lines
 * and the per-chunk `obfuscation` padding (unknown JSON keys are
 * tolerated).
 *
 * @module llm/providers/openai/adapter
 */

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import {
  classifyUpstreamError,
  type ErrorClassFields,
  tagUpstreamError,
} from "@minimal-agent/core/plugin-api/llm/errors"
import type { ProviderAuth, RunContext } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type {
  ProviderAdapterView,
  ProviderPlugin,
  ProviderSetupContext,
} from "@minimal-agent/core/plugin-api/llm/provider-plugin"
import type { NetworkClient } from "@minimal-agent/core/plugin-api/net/types"
import {
  CHAT_REPLY_GRACE_MS,
  chatReplyComplete,
  parseSse,
  responsesReplyComplete,
} from "@minimal-agent/core/plugin-api/utils/sse-parser"

import { openAIApiKeyAuth, openAIOAuthLogin } from "./auth.ts"
import { buildOpenAIChatBody } from "./chat/request-body.ts"
import { type OpenAIChatChunk, translateOpenAIChatStream } from "./chat/response-stream.ts"
import { recoverUnloadableFile } from "./file-stream-recovery.ts"
import { buildOpenAIHeaders, isSharedSessionKey } from "./headers.ts"
import { openAIMediaLimits } from "./input-formats.ts"
import type { CanonicalRequest } from "./lib/canonical-request.ts"
import type {
  ModelEntry,
  ProviderAdapter,
  SubagentModelRecommendation,
  SurfaceId,
  ValidationResult,
} from "./lib/host-types.ts"
import { evictUploads, prepareMediaUploads, retryInlineAfterMissingFile } from "./media-upload.ts"
import { findOpenAIModelByTags, registerOpenAIModels } from "./models.ts"
import { stripCitationMarkers } from "./responses/citation-markers.ts"
import {
  callOpenAIResponsesCompact,
  compactOutputToMessages,
  REMOTE_COMPACT_ENABLED,
} from "./responses/compact.ts"
import { buildOpenAIResponsesBody, resolvePromptCacheKey } from "./responses/request-body.ts"
import {
  type OpenAIResponsesEvent,
  translateOpenAIResponsesStream,
} from "./responses/response-stream.ts"
import { strictToolSchemas } from "./responses/strict-tools.ts"
import { type SentResponses, sendResponses } from "./responses/ws-session.ts"
import { fetchOpenAISessionInfo, setOpenAIRateLimits } from "./session-info.ts"
import { openAIChatCompletionsCodec } from "./surface-codecs.ts"
import { validateOpenAIRequest } from "./validate.ts"
import {
  CHAT_COMPLETIONS_PATH,
  CHAT_COMPLETIONS_URL,
  CHATGPT_CODEX_RESPONSES_PATH,
  RESPONSES_PATH,
  RESPONSES_URL,
} from "./wire-constants.ts"

/**
 * The translator stops at the first terminal event. Hold that event until
 * parseSse sees EOF, [DONE], an abort or the end of its bounded grace.
 * Discard later events, even errors. A failure before the terminal goes
 * straight to the translator.
 */
async function* parseResponses(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  markFrameLost: () => void,
): AsyncIterable<OpenAIResponsesEvent> {
  let terminal: OpenAIResponsesEvent | undefined
  let deadline = 0
  for await (const event of parseSse<OpenAIResponsesEvent>(body, {
    signal,
    stopAfter: responsesReplyComplete,
    stopGraceMs: CHAT_REPLY_GRACE_MS,
    onMalformed({ afterStop }) {
      if (!afterStop) markFrameLost()
    },
  })) {
    if (terminal) {
      // The parser allows late reads for usage. Responses already has it.
      if (signal?.aborted || performance.now() >= deadline) break
      continue
    }
    if (event.type === "response.completed" || event.type === "response.incomplete") {
      terminal = event
      deadline = performance.now() + CHAT_REPLY_GRACE_MS
    } else {
      yield event
    }
  }
  if (terminal) {
    signal?.throwIfAborted()
    yield terminal
  }
}

/**
 * OpenAI adapter (Chat Completions + Responses). Singleton; register
 * once at module load via {@link bootstrapOpenAI}.
 */
export const openaiAdapter: ProviderAdapter &
  Required<Pick<ProviderAdapterView, "recommendUtilityModel">> = {
  id: "openai",
  displayName: "OpenAI",
  surfaces: ["openai-chat-completions", "openai-responses"] satisfies ReadonlyArray<SurfaceId>,

  /** Use the low-cost Responses model for short, structured session titles. */
  recommendUtilityModel() {
    return {
      modelId: "gpt-6-luna",
      structured: "json_schema",
      effort: "low",
      stream: "required",
    }
  },

  validate(req, model): ValidationResult {
    return validateOpenAIRequest(req, model)
  },

  /**
   * The model's input formats (`inputMimeTypes`), 50 MB per file and per
   * request (OpenAI file-inputs guide).
   */
  mediaLimits(model: ModelEntry) {
    return openAIMediaLimits(model)
  },

  async *run(
    req: CanonicalRequest,
    model: ModelEntry,
    ctx: RunContext,
  ): AsyncIterable<CanonicalEvent> {
    const auth = ctx.auth
    if (auth.kind === "api-key" && !auth.key) {
      throw new Error("OpenAI adapter: missing api-key")
    }
    if (auth.kind === "oauth" && !auth.token) {
      throw new Error("OpenAI adapter: missing oauth token")
    }

    // Net seam (Wave D): the client crosses the provider port via
    // `ctx.networkClient`, populated by the host orchestrator (`src/llm/run.ts`)
    // with its shared `defaultNetworkClient` (or a test-injected client). The
    // plugin owns no global, so an absent client is a host wiring bug, not a
    // silent fallback to a singleton this package can't import.
    const networkClient = ctx.networkClient as NetworkClient | undefined
    if (!networkClient) {
      throw new Error("OpenAI adapter: missing ctx.networkClient (host must provide the client)")
    }

    if (model.surfaceId === "openai-chat-completions") {
      const headers = buildOpenAIHeaders({ auth })
      const body = buildOpenAIChatBody(req, model)
      const url = openAIUrl(auth, CHAT_COMPLETIONS_PATH, CHAT_COMPLETIONS_URL)
      ctx.debug?.header(`POST ${url}`)
      ctx.debug?.kv("model", body.model)
      ctx.debug?.kv("surface", "chat")
      ctx.debug?.headers(headers)
      ctx.debug?.body(body)

      const response = await networkClient.request({
        label: "openai.chat.completions",
        method: "POST",
        url,
        headers,
        body: JSON.stringify(body),
        signal: req.signal,
      })
      if (!response.ok) {
        const text = await response.text()
        throw taggedHttpError("OpenAI Chat API", response.status, text, response.headers)
      }
      // Capture rate-limit headers for the status-bar footer. Best-effort +
      // non-throwing; no behavior change to the stream below.
      setOpenAIRateLimits(response.headers)
      if (!response.body) {
        throw new Error("OpenAI Chat API: empty response body for stream")
      }
      yield* translateOpenAIChatStream(
        parseSse<OpenAIChatChunk>(response.body, {
          signal: req.signal,
          stopAfter: chatReplyComplete,
          stopGraceMs: CHAT_REPLY_GRACE_MS,
        }),
      )
      return
    }

    if (model.surfaceId === "openai-responses") {
      const isOAuth = auth.kind === "oauth"
      // One key for the body and the headers: the Codex backend keeps
      // `prompt_cache_key` only when the `session-id` header is present.
      // RunContext is the fallback for a request with no key of its own.
      const sessionKey = resolvePromptCacheKey(req, ctx.sessionId)
      // Much inline media goes up as files first. Only the wire copy gets file
      // ids: `req` (and the transcript) keeps the base64.
      let uploads = await prepareMediaUploads(req, model, auth, networkClient, ctx.debug)

      /** Build and send one attempt. `forceHttp` does not try the WebSocket. */
      const send = (wireReq: CanonicalRequest, forceHttp = false) => {
        const body = buildOpenAIResponsesBody(wireReq, model, {
          // The local summary of core has no session identity, so it gets no
          // cached prefix. Its body keeps the top-level `instructions`.
          instructionsAsDeveloperItem: isOAuth && !isSharedSessionKey(sessionKey),
        })
        if (sessionKey) body.prompt_cache_key = sessionKey
        if (isOAuth) {
          body.store = false
          delete body.max_output_tokens
        }
        // Invariant: `previous_response_id` only works when the server kept the
        // prior turn (`store:true`). With `store:false` (the default, and forced
        // on OAuth/ChatGPT-Codex) there is no server-side chain to resume, so a
        // stray pointer would 400 or silently desync. Strip it rather than ship
        // a request that can't succeed. See request-body.ts (maps previousResponseId)
        // and validate.ts (gates it on serverSideHistory).
        if (body.store !== true && body.previous_response_id !== undefined) {
          delete body.previous_response_id
          ctx.debug?.kv("previous_response_id", "dropped (store!=true)")
        }
        // The `x-codex-turn-state` of a response is not sent back. Codex forbids
        // the token in a different user turn, and RunContext has no turn id.
        const headers = buildOpenAIHeaders({
          auth,
          ...(isOAuth ? { accept: "text/event-stream", sessionId: sessionKey } : {}),
        })
        const url = openAIUrl(auth, RESPONSES_PATH, RESPONSES_URL, CHATGPT_CODEX_RESPONSES_PATH)
        ctx.debug?.header(`POST ${url}`)
        ctx.debug?.kv("model", body.model)
        ctx.debug?.kv("surface", "responses")
        ctx.debug?.headers(headers)
        ctx.debug?.body(body)

        return sendResponses({ body, headers, url, ctx, req, networkClient, forceHttp })
      }

      let { response, tap } = await send(uploads.req)
      // An uploaded file can be deleted or expired. First send the files that the
      // error names inline. If one more file is missing, send all files inline.
      // Thus a run sends 3 requests at most. With the WebSocket it is 4: a failed
      // WebSocket send can go again by HTTP before these retries.
      for (const all of [false, true]) {
        if (response.ok) break
        const text = await response.text()
        const retry = retryInlineAfterMissingFile(req, uploads, response.status, text, all)
        if (!retry) {
          throw taggedHttpError("OpenAI Responses API", response.status, text, response.headers)
        }
        ctx.debug?.kv("files.retry", all ? "all inline" : "inline after missing file id")
        uploads = retry
        ;({ response, tap } = await send(retry.req, true))
      }

      /** The events of one reply. `watch` can go around the parsed wire events. */
      const read = async (
        { response, tap }: SentResponses,
        watch?: (
          events: AsyncIterable<OpenAIResponsesEvent>,
        ) => AsyncIterable<OpenAIResponsesEvent>,
      ): Promise<AsyncIterable<CanonicalEvent>> => {
        if (!response.ok) {
          const text = await response.text()
          throw taggedHttpError("OpenAI Responses API", response.status, text, response.headers)
        }
        // Capture rate-limit headers for the status-bar footer. Best-effort +
        // non-throwing; no behavior change to the stream below.
        setOpenAIRateLimits(response.headers)
        if (!response.body) {
          throw new Error("OpenAI Responses API: empty response body for stream")
        }
        let frameLost = false
        const parsed = parseResponses(response.body, req.signal, () => {
          frameLost = true
        })
        const events = tap(watch ? watch(parsed) : parsed, () => frameLost)
        // The strip runs on canonical events, after the network client handed
        // the raw bytes to its observers. The net-dbg capture keeps the markers.
        return stripCitationMarkers(
          translateOpenAIResponsesStream(
            events,
            strictToolSchemas(req.tools ?? []),
            () => frameLost,
          ),
        )
      }

      const sent = { response, tap }
      if (!isOAuth || uploads.used.size === 0) {
        yield* await read(sent)
        return
      }
      yield* recoverUnloadableFile({
        read: (watch) => read(sent, watch),
        evict: () => evictUploads(uploads),
        resend: async () => {
          ctx.debug?.kv("files.retry", "all inline after a stream error")
          return read(await send(req, true))
        },
      })
      return
    }

    throw new Error(
      `OpenAI adapter: model ${model.id} has unsupported surface "${model.surfaceId}"`,
    )
  },

  /**
   * Recommend OpenAI models per abstract sub-agent role, from THIS provider's
   * own catalog by tag (never a hardcoded SKU). scout → a fast gpt-4-class
   * chat model, balanced → the flagship chat model, deep → the flagship
   * reasoning model. A role with no matching model is omitted (caller falls
   * back to the lead's model).
   */
  recommendSubagentModels(): SubagentModelRecommendation[] {
    const byTier: Array<{ role: string; tags: string[] }> = [
      { role: "scout", tags: ["chat", "fast"] },
      { role: "balanced", tags: ["flagship", "chat"] },
      { role: "deep", tags: ["flagship", "reasoning"] },
    ]
    const recs: SubagentModelRecommendation[] = []
    for (const { role, tags } of byTier) {
      const modelId = findOpenAIModelByTags(tags)
      if (modelId) recs.push({ role, modelId })
    }
    return recs
  },

  /**
   * Remote history compaction via `POST /responses/compact` (API key) or
   * ChatGPT-Codex OAuth sibling path. Only meaningful on the Responses
   * surface; Chat Completions has no compact endpoint.
   */
  async compact(input, model, ctx) {
    if (model.surfaceId !== "openai-responses") {
      throw new Error(
        `OpenAI compact: model ${model.id} surface "${model.surfaceId}" has no remote compact API`,
      )
    }
    const auth = ctx.auth
    if (auth.kind === "api-key" && !auth.key) {
      throw new Error("OpenAI compact: missing api-key")
    }
    if (auth.kind === "oauth" && !auth.token) {
      throw new Error("OpenAI compact: missing oauth token")
    }
    const headers = buildOpenAIHeaders({
      auth,
      sessionId: resolvePromptCacheKey(input.req, ctx.sessionId),
    })
    const networkClient = ctx.networkClient as NetworkClient | undefined
    if (!networkClient) {
      throw new Error("OpenAI compact: missing ctx.networkClient")
    }
    const output = await callOpenAIResponsesCompact({
      req: input.req,
      model,
      ctx,
      headers,
      networkClient,
    })
    return {
      kind: "remote" as const,
      replacementMessages: compactOutputToMessages(output, ctx.sideband),
      rawOutput: output,
    }
  },
}

function openAIUrl(auth: ProviderAuth, path: string, fallback: string, oauthPath = path): string {
  if (auth.kind !== "oauth" || !auth.baseUrl) return fallback
  return `${auth.baseUrl.replace(/\/+$/, "")}${oauthPath}`
}

/**
 * Best-effort pull of the OpenAI error `code`/`type` out of a non-2xx body.
 * OpenAI error bodies are `{"error":{"message":"…","type":"…","code":"…"}}`.
 * Returns the `code` (or `type` fallback), lowercased by the classifier.
 */
function parseOpenAIErrorCode(body: string): string | undefined {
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
  const upstreamCode = parseOpenAIErrorCode(body)
  // Status, error code, and Retry-After become the error class the loop reads.
  const c = classifyUpstreamError({
    httpStatus: status,
    upstreamCode,
    retryAfter: headers?.get("retry-after") ?? null,
  })
  return tagUpstreamError(new Error(`${label} ${status}: ${body}`), c)
}

/**
 * Register the OpenAI adapter + its model catalog into the global
 * registry. Idempotent. Call once at application start (alongside
 * `bootstrapAnthropic()`). After this, `resolveModel("gpt-5.5")` and
 * `run()` can reach the OpenAI surfaces.
 *
 * Registry seam (Wave D): when the host passes a {@link ProviderSetupContext}
 * (via `register(ctx)`), the model catalog is contributed through
 * `ctx.models` (the `models:register` capability) instead of the direct
 * registry import. Without a context (the legacy no-arg activation path) it
 * falls back to {@link registerOpenAIModels}'s own import. The adapter itself
 * still registers through {@link registerProvider} (the provider-adapter port
 * has not moved to a capability yet — see D-net-seam §3).
 *
 * @param ctx - Optional host setup context carrying the model registrar.
 */
export function bootstrapOpenAI(ctx?: ProviderSetupContext): void {
  if (!ctx?.models || !ctx.providers) return
  registerOpenAIModels(ctx.models)
  ctx.surfaceCodecs?.register(openAIChatCompletionsCodec)
  // With no `compact` method, core writes the summary with the model.
  ctx.providers.register(
    REMOTE_COMPACT_ENABLED ? openaiAdapter : { ...openaiAdapter, compact: undefined },
  )
}

/** This provider packaged for the {@link ProviderPlugin} registry. */
export const openaiProviderPlugin: ProviderPlugin = {
  id: "openai",
  displayName: "OpenAI",
  shortCode: "oai",
  register: bootstrapOpenAI,
  apiKeyAuth: openAIApiKeyAuth,
  oauthLogin: openAIOAuthLogin,
  fetchSessionInfo: fetchOpenAISessionInfo,
  /**
   * Version token for dense labels: "gpt-<rest>" → rest minus trailing
   * date / "-chat" alias (gpt-5.5-chat → 5.5); o-series ("o3", "o4-mini")
   * pass through minus date suffixes. Undefined for foreign schemes.
   */
  modelVersionToken(modelId: string): string | undefined {
    const gpt = modelId.match(/^gpt-(.+)$/)
    if (gpt) return gpt[1].replace(/-\d{6,}.*$/, "").replace(/-chat$/, "")
    if (/^o\d/.test(modelId)) return modelId.replace(/-\d{6,}.*$/, "")
    return undefined
  },
}

export type { ProviderAuth }
