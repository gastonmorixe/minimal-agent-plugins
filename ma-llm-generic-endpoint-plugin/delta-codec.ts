/**
 * Delta-proxy surface codec (`openai-chat-delta`).
 *
 * Speaks the delta envelope of `minimal-agent-delta-proxy`:
 * `POST /v1/delta/chat/completions`. The client keeps the conversation and
 * sends only the tail after the server's committed prefix. The proxy rebuilds
 * the full OpenAI Chat body and forwards it upstream.
 *
 * The envelope, the session store, the SSE reader and the errors are in
 * `@minimal-agent/core/plugin-api/llm/delta-proxy`. The native proxy speedup of
 * core uses the same module, and the same session store.
 *
 * Contract (verified against `minimal-agent-delta-proxy/src/main.rs`):
 * - `prefix_hash` is bare 64-char lowercase hex of the canonical JSON of the
 *   stored messages `[0..prefix_len)`. The client only echoes it: its own
 *   check uses {@link messageFingerprint}.
 * - `media[].sha256` is bare hex of the decoded image bytes.
 * - `delta.done` arrives AFTER `data: [DONE]`, after the proxy commits the
 *   turn (up to its 3 s disk wait). The SSE reader ends at `delta.done`, or
 *   after a grace longer than that wait (todo 005). With `prefix_len` 0 and an
 *   empty `prefix_hash`, the reply is complete but not stored: the next turn is
 *   a full resend.
 * - Each 200 reply of the proxy has the header `x-delta-proxy: 1`. It is absent
 *   on 401, 400, 409 and send errors. A server without it sends no
 *   `delta.done`, so it gets only a short grace.
 * - 409 `session_unknown` / `prefix_mismatch`, 422 `media_missing`. The codec
 *   recovers from these inline.
 * - Older proxies only (v0.1.x): 409 `turn_in_flight`.
 * - After the headers, a failure is an SSE `error` frame with no `delta.done`.
 *   After a `finish_reason` or `[DONE]` the reply is complete, so a failure
 *   there ends the stream.
 * - The proxy stores a turn only after a complete reply. So the turn after a
 *   failure continues from the last committed prefix, see {@link markDeltaDirty}.
 * - The proxy keeps one history for each upstream and credential. So a new
 *   target starts with a full resend, see {@link deltaScopeKey}.
 *
 * @module llm/providers/generic-endpoint/delta-codec
 */

import { randomUUID } from "node:crypto"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import {
  type Capabilities,
  defaultCapabilities,
} from "@minimal-agent/core/plugin-api/llm/capabilities"
import {
  addToolCallDelta,
  type BuildDeltaEnvelopeOptions,
  buildDeltaEnvelope,
  commitDeltaTurn,
  conflictCode,
  DELTA_DEFAULT_PATH,
  DELTA_DONE_GRACE_MS,
  DELTA_PROXY_RESPONSE_HEADER,
  DELTA_SURFACE_ID,
  type DeltaDone,
  type DeltaFrameError,
  type DeltaSessionState,
  type DeltaSseOptions,
  deltaScopeKey,
  getDeltaSession,
  isMarkedUpstreamError,
  isRetryableDeltaConflict,
  isUserAbort,
  LateContent,
  type MessageDelta,
  markDeltaDirty,
  openDeltaSession,
  type PrefixBlame,
  prefixBlame,
  REPLY_END,
  readDeltaSse,
  resetDeltaSession,
  SHORT_GRACE,
  type StreamedToolCall,
  TURN_IN_FLIGHT_RETRY_MS,
  terminalLessError,
} from "@minimal-agent/core/plugin-api/llm/delta-proxy"
import {
  CapabilityViolation,
  classifyUpstreamError,
  tagUpstreamError,
} from "@minimal-agent/core/plugin-api/llm/errors"
import {
  modalityViolations,
  stripUnsupportedModalities,
} from "@minimal-agent/core/plugin-api/llm/modality-check"
import {
  buildOpenAIChatBody,
  buildOpenAIHeaders,
  chatChunkHasAnswer,
  isJsonAnswer,
  type OpenAIChatChunk,
  translateOpenAIChatStream,
} from "@minimal-agent/core/plugin-api/llm/openai-chat"
import type { ProviderValidationResult } from "@minimal-agent/core/plugin-api/llm/provider-plugin"
import type {
  SurfaceBuildRequestInput,
  SurfaceCodec,
  SurfaceTranslateInput,
} from "@minimal-agent/core/plugin-api/llm/surface-codec"
import type { NetworkRequestInput, NetworkResponse } from "@minimal-agent/core/plugin-api/net/types"
import type { ModelView } from "@minimal-agent/core/plugin-api/types/host-capabilities"
import { abortableSleep } from "@minimal-agent/core/plugin-api/utils/retry"
import {
  SSE_DONE,
  SSE_FRAME_LOST,
  type SseEnd,
  type SseJsonBody,
} from "@minimal-agent/core/plugin-api/utils/sse-parser"

import { readGenericEndpointConfig } from "./config.ts"
import { PRICING_GENERIC_ENDPOINT } from "./pricing.ts"

export {
  type BuildDeltaEnvelopeOptions,
  buildDeltaEnvelope,
  type CommitDeltaTurnOptions,
  canonicalJson,
  clearDeltaSessions,
  commitDeltaTurn,
  conflictCode,
  DELTA_DEFAULT_PATH,
  DELTA_SURFACE_ID,
  type DeltaDone,
  type DeltaEnvelope,
  type DeltaMedia,
  type DeltaSessionState,
  getDeltaSession,
  isDeltaConflict,
  MAX_DELTA_SESSIONS,
  markDeltaDirty,
  messageFingerprint,
  type StreamedToolCall,
  sha256Base64,
  sha256Hex,
} from "@minimal-agent/core/plugin-api/llm/delta-proxy"

const BASE_CAPABILITIES = defaultCapabilities()

/**
 * Default capabilities advertised for ad-hoc `openai-chat-delta` models.
 *
 * The proxy forwards to an upstream model whose exact knobs vary, so the
 * defaults enable image input, parallel tools, adaptive/visible thinking, and
 * standard effort levels so user config defaults never fail validation.
 */
export const DELTA_DEFAULT_CAPABILITIES: Capabilities = {
  ...BASE_CAPABILITIES,
  contextWindow: 1_000_000,
  maxOutputTokens: 64_000,
  outputTokensShareContextWindow: true,
  thinking: {
    adaptive: true,
    extended: false,
    visible: true,
    interleaved: false,
  },
  effort: {
    levels: ["low", "medium", "high"],
    default: "medium",
  },
  acceptsTemperature: true,
  acceptsTopP: true,
  acceptsSeed: true,
  acceptsStopSequences: true,
  caching: {
    explicit: false,
    automatic: true,
    ttls: [],
    minPrefixTokens: 0,
    reportsCacheHits: true,
  },
  tools: {
    ...BASE_CAPABILITIES.tools,
    userDefined: true,
    parallel: true,
    fineGrainedStreaming: true,
    toolChoice: true,
  },
  midConversationSystem: true,
  structuredOutputs: true,
  modalities: {
    image: true,
    audio: false,
    pdf: false,
    video: false,
  },
}

/** Outbound request built by a surface codec. */
export type SurfaceRequest = NetworkRequestInput

/** Context handed to {@link RetryableSurfaceCodec.onRetryableError}. */
export interface SurfaceRetryContext {
  status: number
  body: string
  response: NetworkResponse
  input: SurfaceBuildRequestInput
  attempt: number
}

/** Plugin-local extension of {@link SurfaceCodec} supporting inline retries and failure cleanup. */
export interface RetryableSurfaceCodec extends SurfaceCodec {
  /** Optionally rebuild a request after a retryable non-2xx response (for example 409 / 422). */
  onRetryableError?(
    ctx: SurfaceRetryContext,
  ): SurfaceRequest | Promise<SurfaceRequest | undefined> | undefined
  /** Release per-turn state when a request throws or terminates with a non-retryable error. */
  onRequestFailed?(ctx: { input: SurfaceBuildRequestInput }): void
}

interface PendingDeltaTurn {
  sessionId: string
  wireSessionId: string
  isFork: boolean
  turnId: string
  fullMessages: unknown[]
  matchedPrefixLen: number
  uploadedMedia: ReadonlyMap<string, string>
  holdsInFlightLock: boolean
  /** The owner id of this turn in the state. A fork has none. */
  ownerId?: string
  /** Set by an HTTP error that ends the turn. */
  blame?: PrefixBlame
}

const pendingTurns = new WeakMap<CanonicalRequest, PendingDeltaTurn>()

/**
 * The state of the session, if this turn still owns it. The store can remove a
 * state while its turn is open (LRU), and a newer turn then has a new one.
 */
function ownedState(
  sessionId: string,
  pending: PendingDeltaTurn | undefined,
): DeltaSessionState | undefined {
  if (pending?.isFork) return undefined
  const state = getDeltaSession(sessionId)
  return pending && state?.inFlightOwner !== pending.ownerId ? undefined : state
}

function resolveSessionId(req: CanonicalRequest, ctxSessionId: string): string {
  const fromCtx = ctxSessionId.trim()
  if (fromCtx.length > 0) return fromCtx
  const fromMeta = req.metadata?.sessionId?.trim()
  if (fromMeta && fromMeta.length > 0) return fromMeta
  return "default"
}

/**
 * Structural request validation for the delta surface.
 *
 * Accepts arbitrary thinking, effort, and sampling config because the proxy
 * routes to varying upstream models; gates only `previousResponseId` and
 * unsupported multimodal inputs (with automatic degrade).
 */
export function validateDeltaRequest(
  req: CanonicalRequest,
  model: ModelView,
): ProviderValidationResult {
  const errors: CapabilityViolation[] = []
  const caps = model.capabilities

  if (req.previousResponseId && !caps.serverSideHistory) {
    errors.push(
      new CapabilityViolation(
        "serverSideHistory",
        `model ${model.id} (Delta surface) does not accept previousResponseId; send messages[]`,
      ),
    )
  }

  errors.push(...modalityViolations(req.messages, caps, model.id))

  if (errors.length === 0) return { ok: true, errors }

  const allModality = errors.every((e) => e.capability === "modalities")
  if (allModality) {
    const cleaned = stripUnsupportedModalities(req.messages, caps, model.id)
    return { ok: false, errors, degrade: { ...req, messages: cleaned } }
  }

  return { ok: false, errors }
}

/** The target of a request. The adapter sends the same upstream to the proxy. */
function scopeKeyOf({ req, model, auth, endpoint }: SurfaceBuildRequestInput): string {
  return deltaScopeKey({
    providerId: model.providerId,
    proxyUrl: endpoint,
    upstreamUrl: readGenericEndpointConfig().proxy?.upstream,
    model: model.vendorIds?.firstParty ?? req.modelId,
    headers: buildOpenAIHeaders({ auth }),
  })
}

function buildSurfaceRequest(
  input: SurfaceBuildRequestInput,
  opts: {
    wireSessionId: string
    isFork: boolean
    sessionId: string
    state: DeltaSessionState | undefined
    holdsInFlightLock: boolean
    ownerId?: string
    turnId?: string
    envelopeOpts?: BuildDeltaEnvelopeOptions
  },
): SurfaceRequest {
  const { req, model, auth, endpoint } = input
  const chatBody = buildOpenAIChatBody(req, model)
  const turnId = opts.turnId ?? randomUUID()
  const envelope = buildDeltaEnvelope(
    chatBody,
    opts.wireSessionId,
    turnId,
    opts.isFork ? undefined : opts.state,
    opts.envelopeOpts,
  )
  const serialized = JSON.stringify(envelope)

  if (!opts.isFork && opts.state && opts.holdsInFlightLock) {
    opts.state.inFlight = true
    opts.state.inFlightOwner = opts.ownerId
  }

  pendingTurns.set(req, {
    sessionId: opts.sessionId,
    wireSessionId: opts.wireSessionId,
    isFork: opts.isFork,
    turnId,
    fullMessages: chatBody.messages as unknown[],
    matchedPrefixLen: envelope.prefix_len,
    uploadedMedia: new Map(envelope.media.map((m) => [m.sha256, m.media_type])),
    holdsInFlightLock: opts.holdsInFlightLock,
    ...(opts.ownerId !== undefined ? { ownerId: opts.ownerId } : {}),
  })

  return {
    label: "generic.openai.chat.delta",
    method: "POST",
    url: endpoint,
    headers: buildOpenAIHeaders({ auth }),
    body: serialized,
    signal: req.signal,
  }
}

/**
 * Translate a delta reply and commit the turn at `delta.done`.
 *
 * `message_stop` goes out when the reply is complete, before the wait for
 * `delta.done`. The watchdog then stops its idle and attempt limits, so they
 * cannot fail a complete reply, which would send it (and bill it) again. Late
 * content goes through the same translator, and a new `message_delta` follows.
 *
 * @param input - The response body and the request of the turn.
 * @param opts - The timer of the grace. Tests inject a fast one.
 */
export async function* translateDeltaStream(
  input: SurfaceTranslateInput,
  opts: Pick<DeltaSseOptions, "timeout"> = {},
): AsyncIterable<CanonicalEvent> {
  const { body, response, req, model, ctx } = input
  const pending = pendingTurns.get(req)
  const sessionId = pending?.sessionId ?? resolveSessionId(req, ctx.sessionId)
  const isFork = pending?.isFork ?? false
  let deltaDone: DeltaDone | undefined
  let streamedText = ""
  const streamedToolCalls = new Map<number, StreamedToolCall>()
  let committed = false
  // Stays undefined when the request did not fail: a stop, or a complete reply.
  let blame: PrefixBlame | undefined
  const tail = new LateContent()
  // The `message_delta` that went out before the wait for `delta.done`.
  let early: MessageDelta | undefined
  // True while the translator reads the empty chunk that marks REPLY_END.
  let atMark = false
  let malformed = false
  /** True after a chunk with a part of an answer. */
  let answered = false
  /** Set when the server sent JSON and not a stream. */
  let json: SseJsonBody | undefined

  const isProxy = response.headers?.get(DELTA_PROXY_RESPONSE_HEADER) != null
  const useShortGrace = !isProxy || getDeltaSession(sessionId)?.noDeltaDone === true
  const frames = readDeltaSse(
    body,
    response.headers?.get("content-encoding"),
    (done) => {
      deltaDone = done
    },
    {
      ...opts,
      ...(useShortGrace ? SHORT_GRACE : { graceMs: DELTA_DONE_GRACE_MS }),
      ...(req.signal ? { signal: req.signal } : {}),
      onMalformed: () => {
        malformed = true
      },
      onJsonBody: (body) => {
        json = body
      },
    },
  )

  /** All chunks of the reply, also those that come after REPLY_END. */
  async function* replyChunks(): AsyncGenerator<OpenAIChatChunk, SseEnd> {
    let step = await frames.next()
    for (; !step.done; step = await frames.next()) {
      if (step.value === REPLY_END) {
        tail.complete = true
        atMark = true
        yield tail.chunk()
        continue
      }
      const delta = step.value.choices?.[0]?.delta
      if (typeof delta?.content === "string") streamedText += delta.content
      if (Array.isArray(delta?.tool_calls)) {
        for (const tc of delta.tool_calls) {
          // Some providers send no `index`. The proxy then uses 0.
          addToolCallDelta(streamedToolCalls, { ...tc, index: tc.index ?? 0 })
        }
      }
      tail.observe(step.value)
      answered ||= chatChunkHasAnswer(step.value)
      yield step.value
    }
    // The reader ends quietly after a complete reply. A user stop still throws.
    if (tail.complete && !deltaDone && isUserAbort(req.signal)) throw req.signal?.reason
    const state = ownedState(sessionId, pending)
    if (state && deltaDone) state.noDeltaDone = false
    else if (state && isProxy && step.value) state.noDeltaDone = true
    const close = tail.closingChunk(streamedToolCalls)
    if (close) yield close
    // `delta.done` is the end mark here, as `[DONE]` is on a plain Chat stream.
    // A malformed frame can hold a part of a call, so the mark does not count.
    if (malformed) return SSE_FRAME_LOST
    if (json) return json
    return deltaDone ? SSE_DONE : undefined
  }

  try {
    const translated = translateOpenAIChatStream(replyChunks(), { endMarkOptional: true })
    for await (const event of translated) {
      if (atMark) {
        // The empty chunk gives one `ping`, after `message_start` if it is the first.
        if (event.type !== "ping") {
          yield event
          continue
        }
        atMark = false
        early = await tail.messageDelta(streamedToolCalls)
        yield early
        yield { type: "message_stop" }
        continue
      }
      if (event.type === "message_delta") {
        // No `finish_reason` and no `delta.done` means that the answer was cut.
        // With text, core keeps it and continues the turn. With any other content,
        // `[DONE]` or a JSON answer, core retries at most 3 times. With nothing at
        // all, it is a connection fault, and core retries with no limit. One of
        // the two is enough: a plain passthrough has no `delta.done`, and some
        // upstreams send no `finish_reason`.
        if (event.stopReason === null && !deltaDone) {
          blame = "none"
          // With a tool call, the end events go out: core then runs no call and
          // limits the retries (`unfinished_tool_call`).
          if (streamedToolCalls.size === 0) {
            const other = isJsonAnswer(json)
              ? "not_stream"
              : answered || tail.complete
                ? "no_answer"
                : "nothing"
            yield terminalLessError(streamedText.trim() === "" ? other : "text")
            return
          }
        }
        // After `message_stop`, send it again only when late chunks changed it,
        // or when the calls stopped at `delta.done` with no `finish_reason`.
        // A lost frame also counts: no call of the reply may run then.
        const same = !tail.changed && event.stopReason === early?.stopReason
        if (early && same && !event.lostToolData) continue
      }
      if (event.type === "message_stop" && early) continue
      yield event
    }
    // With no `delta.done`, commit nothing: the last committed prefix stays.
    if (!isFork && deltaDone) {
      const fullMessages =
        pending?.fullMessages ?? (buildOpenAIChatBody(req, model).messages as unknown[])
      const expectedToolCalls = [...streamedToolCalls.values()].sort((a, b) => a.index - b.index)
      commitDeltaTurn(sessionId, fullMessages, deltaDone, {
        uploadedMedia: pending?.uploadedMedia,
        matchedPrefixLen: pending?.matchedPrefixLen,
        expectedAssistantText: streamedText,
        expectedToolCalls,
        ownerId: pending?.ownerId,
      })
      committed = true
    }
  } catch (err) {
    // Only the error of an SSE frame has a cause. A reset or a timeout has none.
    if (!isUserAbort(req.signal)) {
      blame = (err as Partial<DeltaFrameError> | undefined)?.prefixBlame ?? "none"
    }
    throw err
  } finally {
    await frames.return(false)
    if (!isFork && !committed) {
      // A time limit can also close this generator with no error.
      const { signal } = req
      if (!tail.complete && signal?.aborted && !isUserAbort(signal)) blame ??= "none"
      markDeltaDirty(sessionId, {
        matchedPrefixLen: pending?.matchedPrefixLen,
        uploadedMedia: pending?.uploadedMedia,
        blame,
        notProxy: !isProxy && !deltaDone,
        ownerId: pending?.ownerId,
      })
    }
    pendingTurns.delete(req)
  }
}

/** Surface codec for `openai-chat-delta` (delta-proxy wire protocol). */
export const openAIChatDeltaCodec: RetryableSurfaceCodec = {
  surfaceId: DELTA_SURFACE_ID,
  displayName: "OpenAI Chat Completions (Delta Proxy)",
  defaultPath: DELTA_DEFAULT_PATH,
  defaultCapabilities: DELTA_DEFAULT_CAPABILITIES,
  defaultPricing: PRICING_GENERIC_ENDPOINT,
  defaultTags: ["generic-endpoint", DELTA_SURFACE_ID, "openai-compatible"],

  validate: validateDeltaRequest,

  buildRequest(input: SurfaceBuildRequestInput): SurfaceRequest {
    const sessionId = resolveSessionId(input.req, input.ctx.sessionId)
    const existing = getDeltaSession(sessionId)

    if (existing?.inFlight) {
      const turnId = randomUUID()
      return buildSurfaceRequest(input, {
        sessionId,
        wireSessionId: `${sessionId}:fork:${turnId}`,
        isFork: true,
        state: undefined,
        holdsInFlightLock: false,
        turnId,
        envelopeOpts: { forceFull: true },
      })
    }

    const state = openDeltaSession(sessionId, scopeKeyOf(input))
    return buildSurfaceRequest(input, {
      sessionId,
      wireSessionId: sessionId,
      isFork: false,
      state,
      holdsInFlightLock: true,
      ownerId: randomUUID(),
    })
  },

  async onRetryableError({
    status,
    body,
    response,
    input,
    attempt,
  }): Promise<SurfaceRequest | undefined> {
    const { retryable, code } = isRetryableDeltaConflict(status, body)
    const pending = pendingTurns.get(input.req)
    if (!retryable) {
      const fromProvider = isMarkedUpstreamError(body, response.headers)
      if (pending) pending.blame = prefixBlame(status, [code], fromProvider)
      return undefined
    }
    const sessionId = pending?.sessionId ?? resolveSessionId(input.req, input.ctx.sessionId)
    const isFork = pending?.isFork ?? false
    const wireSessionId = pending?.wireSessionId ?? sessionId
    const turn = {
      sessionId,
      wireSessionId,
      isFork,
      holdsInFlightLock: pending?.holdsInFlightLock ?? !isFork,
      ownerId: pending?.ownerId,
    }

    if (status === 409 && code === "turn_in_flight") {
      if (attempt >= 1) return undefined
      await abortableSleep(TURN_IN_FLIGHT_RETRY_MS, input.req.signal)
      return buildSurfaceRequest(input, { ...turn, state: ownedState(sessionId, pending) })
    }
    const state = ownedState(sessionId, pending)

    if (status === 422 && code === "media_missing" && attempt === 0) {
      // Keep the valid prefix; only re-upload the media of the outgoing tail.
      state?.sentMedia.clear()
      return buildSurfaceRequest(input, {
        ...turn,
        state,
        envelopeOpts: { forceFull: false, forceResendMedia: true },
      })
    }

    if (state) resetDeltaSession(state)

    return buildSurfaceRequest(input, {
      ...turn,
      state,
      envelopeOpts: { forceFull: true, forceResendMedia: true },
    })
  },

  onRequestFailed({ input }): void {
    const pending = pendingTurns.get(input.req)
    if (pending && !pending.isFork && pending.holdsInFlightLock) {
      // No blame yet: a network error, or a stop before the headers.
      const blame = pending.blame ?? (isUserAbort(input.req.signal) ? undefined : "none")
      const { sessionId, matchedPrefixLen, uploadedMedia, ownerId } = pending
      markDeltaDirty(sessionId, { matchedPrefixLen, uploadedMedia, blame, ownerId })
    }
    pendingTurns.delete(input.req)
  },

  translateStream(input: SurfaceTranslateInput): AsyncIterable<CanonicalEvent> {
    return translateDeltaStream(input)
  },

  classifyError(status: number, body: string) {
    const upstreamCode = conflictCode(status, body)
    return tagUpstreamError(
      new Error(`Delta proxy ${status}: ${body}`),
      classifyUpstreamError({ httpStatus: status, upstreamCode }),
    )
  },
}
