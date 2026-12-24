/**
 * Delta-proxy surface codec (`openai-chat-delta`).
 *
 * Speaks the delta envelope of `minimal-agent-delta-proxy`:
 * `POST /v1/delta/chat/completions`. The client keeps the conversation and
 * sends only the tail after the server's committed prefix. The proxy rebuilds
 * the full OpenAI Chat body and forwards it upstream.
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
 *
 * @module llm/providers/generic-endpoint/delta-codec
 */

import { createHash, randomUUID } from "node:crypto"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import {
  CapabilityViolation,
  classifyUpstreamError,
  ProviderError,
  tagUpstreamError,
} from "@minimal-agent/core/plugin-api/llm/errors"
import {
  modalityViolations,
  stripUnsupportedModalities,
} from "@minimal-agent/core/plugin-api/llm/modality-check"
import {
  buildOpenAIChatBody,
  buildOpenAIHeaders,
  type OpenAIChatChunk,
  type OpenAIChatRequestBody,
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

import { DELTA_DEFAULT_CAPABILITIES } from "./delta-capabilities.ts"
import { type PrefixBlame, prefixBlame } from "./delta-errors.ts"
import {
  DELTA_DONE_GRACE_MS,
  type DeltaSseOptions,
  isUserAbort,
  REPLY_END,
  readDeltaSse,
  SHORT_GRACE,
  terminalLessError,
} from "./delta-sse.ts"
import { LateContent, type MessageDelta } from "./delta-tail.ts"
import { PRICING_GENERIC_ENDPOINT } from "./pricing.ts"

export { DELTA_DEFAULT_CAPABILITIES }

/** Surface id of the delta envelope. */
export const DELTA_SURFACE_ID = "openai-chat-delta"

/** Default path of the delta envelope. */
export const DELTA_DEFAULT_PATH = "/v1/delta/chat/completions"

/** Maximum number of per-session states kept in memory (LRU eviction). */
export const MAX_DELTA_SESSIONS = 256

/**
 * Failures in a row, with no commit, that a bad stored message can cause (a 500
 * or an unknown stream error). After them, the next turn is a full resend.
 */
const MAX_SUSPECT_FAILURES = 2

/**
 * The same limit for a 507 (the engine has no memory for the prompt). A full
 * resend is smaller, because it has no old reasoning, but it costs a new
 * prefill. The value 3 is a judgement, not a measurement.
 * `Number.POSITIVE_INFINITY` always keeps the prefix.
 */
const MAX_MEMORY_FAILURES = 3

const MAX_CHECKPOINTS_PER_SESSION = 32
const TURN_IN_FLIGHT_RETRY_MS = 150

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

/** One media entry of the envelope. */
export interface DeltaMedia {
  sha256: string
  media_type: string
  data_b64: string
}

/** The delta envelope body. */
export interface DeltaEnvelope {
  canon: 1
  session_id: string
  turn_id: string
  prefix_hash: string
  prefix_len: number
  replace_from: null
  messages: unknown[]
  media: DeltaMedia[]
  model: string
  stream: true
  [key: string]: unknown
}

/** The `delta.done` event the proxy appends after the upstream stream. */
export interface DeltaDone {
  type: "delta.done"
  turn_id: string
  /** Empty when the proxy stored nothing. */
  prefix_hash: string
  /** 0 when the proxy stored nothing. */
  prefix_len: number
  usage?: unknown
  /** True: saved to disk. False: RAM only, a proxy restart loses it. Absent: an older proxy. */
  cache_durable?: boolean
}

/** One tool call, joined from the stream with the same rules as the proxy. */
export interface StreamedToolCall {
  /** `index` of the call in the stream. The proxy stores the call at this position. */
  index: number
  id: string
  name: string
  /** The raw JSON text. */
  arguments: string
}

/** Per-session state of the client: the server's committed prefix and uploaded media. */
export interface DeltaSessionState {
  /** Server `prefix_hash` from the last `delta.done`. */
  serverPrefixHash: string
  /** Server `prefix_len` from the last `delta.done`. */
  serverPrefixLen: number
  /** Fingerprints of client `reqMessages[0..L)` sent on the last committed turn. */
  sentFingerprints: string[]
  /** Streamed assistant text observed during the last turn, for mismatch detection. */
  expectedAssistantText?: string
  /** Streamed assistant tool calls observed during the last turn, for mismatch detection. */
  expectedToolCalls?: StreamedToolCall[]
  /** Media confirmed uploaded to this session: sha256 to the last uploaded media type. */
  sentMedia: Map<string, string>
  /** True while a turn is currently in flight for this session. */
  inFlight: boolean
  /**
   * True when the last turn did not commit. It does not select the prefix: the
   * next turn continues from the last committed one, if the state has one.
   */
  dirty: boolean
  /** Failures since the last commit that a bad stored prefix can cause. */
  suspectFailures?: number
  /** 507 answers since the last commit. */
  memoryFailures?: number
  /** Committed turn boundaries (`prefix_len` to `serverPrefixHash`) for clean rewinds. */
  checkpoints: Map<number, string>
  /** `cache_durable` of the last `delta.done`. Undefined for an older proxy. */
  cacheDurable?: boolean
  /**
   * True after the full wait for `delta.done` passed with none. The next turns
   * wait only a short time, until a `delta.done` arrives again.
   */
  noDeltaDone?: boolean
}

/** Options for {@link buildDeltaEnvelope}. */
export interface BuildDeltaEnvelopeOptions {
  /** Force a full resend (`prefix_len = 0`) and upload all media. */
  forceFull?: boolean
  /** Force re-uploading all media in the outgoing tail even if present in `sentMedia`. */
  forceResendMedia?: boolean
}

/** Options for {@link commitDeltaTurn}. */
export interface CommitDeltaTurnOptions {
  /** Media uploaded on this turn, added to `sentMedia` on commit. */
  uploadedMedia?: ReadonlyMap<string, string>
  /** Prefix length sent on this turn (`0` clears stale checkpoints). */
  matchedPrefixLen?: number
  /** Streamed assistant text observed during `translateStream`. */
  expectedAssistantText?: string
  /** Streamed assistant tool calls observed during `translateStream`. */
  expectedToolCalls?: StreamedToolCall[]
}

/** What {@link markDeltaDirty} must know about the failed turn. */
export interface FailedDeltaTurn {
  /** Prefix length of the failed request. */
  matchedPrefixLen?: number
  /** Media of the failed request. The proxy possibly did not store them. */
  uploadedMedia?: ReadonlyMap<string, string>
  /** Can the stored prefix be the cause? Default `none`. */
  blame?: PrefixBlame
  /** The server is not a delta proxy, so it stores no prefix. */
  notProxy?: boolean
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
  /** Set by an HTTP error that ends the turn. */
  blame?: PrefixBlame
}

const sessions = new Map<string, DeltaSessionState>()
const pendingTurns = new WeakMap<CanonicalRequest, PendingDeltaTurn>()

function createEmptySessionState(): DeltaSessionState {
  return {
    serverPrefixHash: "",
    serverPrefixLen: 0,
    sentFingerprints: [],
    sentMedia: new Map<string, string>(),
    inFlight: false,
    dirty: false,
    checkpoints: new Map<number, string>(),
  }
}

function setSessionState(sessionId: string, state: DeltaSessionState): void {
  sessions.delete(sessionId)
  sessions.set(sessionId, state)
  if (sessions.size <= MAX_DELTA_SESSIONS) return
  for (const [key, entry] of sessions.entries()) {
    if (sessions.size <= MAX_DELTA_SESSIONS) break
    if (!entry.inFlight && key !== sessionId) {
      sessions.delete(key)
    }
  }
  while (sessions.size > MAX_DELTA_SESSIONS) {
    const oldest = sessions.keys().next().value
    if (oldest === undefined || oldest === sessionId) break
    sessions.delete(oldest)
  }
}

function resetSessionPrefixAndMedia(state: DeltaSessionState): void {
  state.serverPrefixHash = ""
  state.serverPrefixLen = 0
  state.sentFingerprints = []
  state.expectedAssistantText = undefined
  state.expectedToolCalls = undefined
  state.sentMedia.clear()
  state.checkpoints.clear()
  state.dirty = true
}

/** Clear all client session state. For tests. */
export function clearDeltaSessions(): void {
  sessions.clear()
}

/** Get the client state of a session, if any. */
export function getDeltaSession(sessionId: string): DeltaSessionState | undefined {
  return sessions.get(sessionId)
}

/** Canonical JSON: sorted object keys, skipping `undefined`, no whitespace. Mirrors the proxy. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>
    const keys = Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`
  }
  return JSON.stringify(v ?? null)
}

/** sha256 hex of a UTF-8 string. */
export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex")
}

/** sha256 hex of decoded base64 bytes. */
export function sha256Base64(b64: string): string {
  return createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex")
}

interface ParsedDataImage {
  mediaType: string
  dataB64: string
  sha256: string
}

/** Strip whitespace and pad to a multiple of 4, like Rust `STANDARD.decode`. */
function normalizeBase64(raw: string): string {
  const clean = raw.replace(/\s+/g, "")
  const rem = clean.length % 4
  return rem === 0 ? clean : clean + "=".repeat(4 - rem)
}

function parseDataImageUrl(url: string | undefined): ParsedDataImage | undefined {
  if (!url?.startsWith("data:")) return undefined
  const comma = url.indexOf(";base64,")
  if (comma < 0) return undefined
  const mediaType = url.slice(5, comma)
  const dataB64 = normalizeBase64(url.slice(comma + 8))
  if (dataB64.length === 0) return undefined
  return { mediaType, dataB64, sha256: sha256Base64(dataB64) }
}

/**
 * A message in the hashable form. Only the base64 bytes of a `data:` image are
 * replaced with their sha256. All other fields stay, so a changed `detail` or
 * media type is a change.
 */
function hashableMessage(msg: unknown): unknown {
  const m = structuredClone(msg) as Record<string, unknown>
  const content = m.content
  if (Array.isArray(content)) {
    for (let i = 0; i < content.length; i++) {
      const part = content[i] as { type?: string; image_url?: { url?: string } }
      if (part?.type !== "image_url") continue
      const parsed = parseDataImageUrl(part.image_url?.url)
      if (parsed) {
        const url = { media_type: parsed.mediaType, sha256: parsed.sha256 }
        content[i] = { ...part, image_url: { ...part.image_url, url } }
      }
    }
  }
  return m
}

/** Fingerprint of one client message, to check locally that the sent history did not change. */
export function messageFingerprint(msg: unknown): string {
  return sha256Hex(canonicalJson(hashableMessage(msg)))
}

/**
 * Extract data-URL images from a message slice, skipping media already sent.
 * The same bytes with a new media type go again: an older proxy ignores the
 * `media_type` of an `image_ref` and uses the type of the last upload.
 */
function collectMedia(
  messages: readonly unknown[],
  alreadySent?: ReadonlyMap<string, string>,
): DeltaMedia[] {
  const out: DeltaMedia[] = []
  const seen = new Set<string>()
  for (const msg of messages) {
    const content = (msg as { content?: unknown }).content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      const p = part as { type?: string; image_url?: { url?: string } }
      if (p?.type !== "image_url") continue
      const parsed = parseDataImageUrl(p.image_url?.url)
      if (!parsed) continue
      if (seen.has(parsed.sha256)) continue
      if (alreadySent?.get(parsed.sha256) === parsed.mediaType) continue
      seen.add(parsed.sha256)
      out.push({
        sha256: parsed.sha256,
        media_type: parsed.mediaType,
        data_b64: parsed.dataB64,
      })
    }
  }
  return out
}

/** Replace data-URL image parts with `image_ref` parts that keep the media type and `detail`. */
function toRefMessages(messages: readonly unknown[]): unknown[] {
  return messages.map((msg) => {
    const m = structuredClone(msg) as Record<string, unknown>
    const content = m.content
    if (Array.isArray(content)) {
      for (let i = 0; i < content.length; i++) {
        const part = content[i] as {
          type?: string
          image_url?: { url?: string; detail?: string }
        }
        if (part?.type !== "image_url") continue
        const parsed = parseDataImageUrl(part.image_url?.url)
        if (!parsed) continue
        const detail = part.image_url?.detail
        content[i] = {
          type: "image_ref",
          sha256: parsed.sha256,
          media_type: parsed.mediaType,
          ...(detail === undefined ? {} : { detail }),
        }
      }
    }
    return m
  })
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    let out = ""
    for (const part of content) {
      const p = part as { type?: string; text?: unknown }
      if (p?.type === "text" && typeof p.text === "string") out += p.text
    }
    return out
  }
  return ""
}

/**
 * Add one streamed tool call delta. Same rules as the proxy: the last nonempty
 * id wins, and the parts of the name and of the arguments are joined.
 */
function addToolCallDelta(
  calls: Map<number, StreamedToolCall>,
  delta: { index: number; id?: string; function?: { name?: string; arguments?: string } },
): void {
  let call = calls.get(delta.index)
  if (!call) {
    call = { index: delta.index, id: "", name: "", arguments: "" }
    calls.set(delta.index, call)
  }
  if (typeof delta.id === "string" && delta.id.length > 0) call.id = delta.id
  if (typeof delta.function?.name === "string") call.name += delta.function.name
  if (typeof delta.function?.arguments === "string") call.arguments += delta.function.arguments
}

/** True when both texts are valid JSON with the same value. */
function sameJson(a: string, b: string): boolean {
  try {
    return canonicalJson(JSON.parse(a)) === canonicalJson(JSON.parse(b))
  } catch {
    // Not valid JSON, or too deep to compare.
    return false
  }
}

/** Compare the tool calls of a client message with the calls that the proxy streamed. */
function sameToolCalls(actual: unknown, expected: readonly StreamedToolCall[]): boolean {
  const calls = Array.isArray(actual) ? actual : []
  if (calls.length !== expected.length) return false
  return expected.every((want, i) => {
    const got = calls[i] as {
      id?: unknown
      function?: { name?: unknown; arguments?: unknown }
    } | null
    const args = got?.function?.arguments
    return (
      want.index === i &&
      got?.id === want.id &&
      got.function?.name === want.name &&
      typeof args === "string" &&
      sameJson(args, want.arguments)
    )
  })
}

function matchesAppendedAssistant(msg: unknown, state: DeltaSessionState): boolean {
  if (msg === null || typeof msg !== "object") return false
  const m = msg as Record<string, unknown>
  if (m.role !== "assistant") return false
  if (state.expectedAssistantText !== undefined) {
    const actualText = extractMessageText(m.content)
    if (actualText !== state.expectedAssistantText) return false
  }
  return (
    state.expectedToolCalls === undefined || sameToolCalls(m.tool_calls, state.expectedToolCalls)
  )
}

function matchPrefix(
  messages: readonly unknown[],
  state: DeltaSessionState | undefined,
): { prefixLen: number; prefixHash: string } {
  if (!state || state.serverPrefixLen <= 0) {
    return { prefixLen: 0, prefixHash: "" }
  }
  const sentLen = state.sentFingerprints.length
  if (messages.length >= state.serverPrefixLen && sentLen <= messages.length) {
    const sentMatch = messages
      .slice(0, sentLen)
      .every((m, i) => messageFingerprint(m) === state.sentFingerprints[i])
    if (sentMatch) {
      if (state.serverPrefixLen === sentLen) {
        return { prefixLen: state.serverPrefixLen, prefixHash: state.serverPrefixHash }
      }
      if (
        state.serverPrefixLen === sentLen + 1 &&
        matchesAppendedAssistant(messages[sentLen], state)
      ) {
        return { prefixLen: state.serverPrefixLen, prefixHash: state.serverPrefixHash }
      }
    }
  }
  if (state.checkpoints.size > 0) {
    const sorted = [...state.checkpoints.entries()].sort((a, b) => b[0] - a[0])
    for (const [cpLen, cpHash] of sorted) {
      if (cpLen <= 0 || cpLen > messages.length || cpLen > sentLen) continue
      const ok = messages
        .slice(0, cpLen)
        .every((m, i) => messageFingerprint(m) === state.sentFingerprints[i])
      if (ok) {
        return { prefixLen: cpLen, prefixHash: cpHash }
      }
    }
  }
  return { prefixLen: 0, prefixHash: "" }
}

/** Build the delta envelope for one turn, collecting media only from the outgoing tail. */
export function buildDeltaEnvelope(
  body: OpenAIChatRequestBody,
  sessionId: string,
  turnId: string,
  state: DeltaSessionState | undefined,
  opts: BuildDeltaEnvelopeOptions = {},
): DeltaEnvelope {
  const messages = body.messages as unknown[]
  const matched = opts.forceFull ? { prefixLen: 0, prefixHash: "" } : matchPrefix(messages, state)
  const outgoingSlice = messages.slice(matched.prefixLen)
  const alreadySent = opts.forceFull || opts.forceResendMedia ? undefined : state?.sentMedia
  const media = collectMedia(outgoingSlice, alreadySent)
  const tail = toRefMessages(outgoingSlice)
  const { messages: _m, model, ...rest } = body
  return {
    canon: 1,
    session_id: sessionId,
    turn_id: turnId,
    prefix_hash: matched.prefixHash,
    prefix_len: matched.prefixLen,
    replace_from: null,
    messages: tail,
    media,
    ...rest,
    model,
    stream: true,
  }
}

/** Read the error code of a 409 / 422 body. */
export function conflictCode(status: number, body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: string; type?: string } }
    return parsed?.error?.code ?? parsed?.error?.type ?? `http_${status}`
  } catch {
    return `http_${status}`
  }
}

/** True when the proxy relays an answer of the provider. Its own errors have no `upstream_status`. */
function hasUpstreamStatus(body: string): boolean {
  try {
    const parsed = JSON.parse(body) as { error?: { upstream_status?: unknown } } | null
    return typeof parsed?.error?.upstream_status === "number"
  } catch {
    return false
  }
}

/** True when the status is a delta conflict the adapter can retry inline. */
export function isDeltaConflict(status: number): boolean {
  return status === 409 || status === 422
}

/** Update the session state after a successful turn. */
export function commitDeltaTurn(
  sessionId: string,
  messages: readonly unknown[],
  done: DeltaDone | undefined,
  opts: CommitDeltaTurnOptions = {},
): void {
  const prev = sessions.get(sessionId)
  if (!done) {
    markDeltaDirty(sessionId, opts)
    return
  }
  if (done.prefix_len <= 0 || done.prefix_hash === "") {
    // The reply is complete, but the proxy stored nothing. Forget the prefix,
    // the checkpoints and the media: the next turn sends all of them again.
    if (prev) {
      resetSessionPrefixAndMedia(prev)
      prev.inFlight = false
      prev.cacheDurable = done.cache_durable
    }
    return
  }
  const sentFingerprints = messages.map(messageFingerprint)
  const sentMedia = new Map([...(prev?.sentMedia ?? []), ...(opts.uploadedMedia ?? [])])

  const checkpoints = prev ? new Map(prev.checkpoints) : new Map<number, string>()
  if (opts.matchedPrefixLen === 0) {
    checkpoints.clear()
  } else if (opts.matchedPrefixLen !== undefined) {
    for (const key of [...checkpoints.keys()]) {
      if (key > opts.matchedPrefixLen) checkpoints.delete(key)
    }
  }
  checkpoints.set(done.prefix_len, done.prefix_hash)
  while (checkpoints.size > MAX_CHECKPOINTS_PER_SESSION) {
    const oldest = checkpoints.keys().next().value
    if (oldest === undefined) break
    checkpoints.delete(oldest)
  }

  setSessionState(sessionId, {
    serverPrefixHash: done.prefix_hash,
    serverPrefixLen: done.prefix_len,
    sentFingerprints,
    expectedAssistantText: opts.expectedAssistantText,
    expectedToolCalls: opts.expectedToolCalls,
    sentMedia,
    inFlight: false,
    dirty: false,
    checkpoints,
    cacheDurable: done.cache_durable,
  })
}

/**
 * End a turn that did not commit, and clear the in-flight flag.
 *
 * The committed prefix stays, because the proxy stores nothing for a failed
 * turn. If the proxy did commit and only `delta.done` was lost, an earlier
 * prefix is still correct: the proxy cuts its history there. If the proxy has
 * another history, it answers 409, and the codec sends all messages.
 *
 * The prefix goes when it can be the cause: the provider can reject a message
 * that only the proxy holds (for example its reasoning), and then each repeat
 * fails in the same way. It also goes when the server is not a delta proxy.
 */
export function markDeltaDirty(sessionId: string, turn: FailedDeltaTurn = {}): void {
  const s = sessions.get(sessionId)
  if (!s) return
  s.dirty = true
  s.inFlight = false
  // Also an earlier upload of the same bytes: an older proxy can now have
  // another media type for them.
  for (const sha of turn.uploadedMedia?.keys() ?? []) s.sentMedia.delete(sha)
  if (turn.notProxy) return resetSessionPrefixAndMedia(s)
  // Without a prefix in the request, the failure says nothing about it.
  if (!turn.matchedPrefixLen) return
  if (turn.blame === "maybe") s.suspectFailures = (s.suspectFailures ?? 0) + 1
  if (turn.blame === "memory") s.memoryFailures = (s.memoryFailures ?? 0) + 1
  if (
    turn.blame === "likely" ||
    (s.suspectFailures ?? 0) >= MAX_SUSPECT_FAILURES ||
    (s.memoryFailures ?? 0) >= MAX_MEMORY_FAILURES
  ) {
    resetSessionPrefixAndMedia(s)
  }
}

function resolveSessionId(req: CanonicalRequest, ctxSessionId: string): string {
  const fromCtx = ctxSessionId.trim()
  if (fromCtx.length > 0) return fromCtx
  const fromMeta = req.metadata?.sessionId?.trim()
  if (fromMeta && fromMeta.length > 0) return fromMeta
  return "default"
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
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

function buildSurfaceRequest(
  input: SurfaceBuildRequestInput,
  opts: {
    wireSessionId: string
    isFork: boolean
    sessionId: string
    state: DeltaSessionState | undefined
    holdsInFlightLock: boolean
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
  let blame: PrefixBlame = "none"
  const tail = new LateContent()
  // The `message_delta` that went out before the wait for `delta.done`.
  let early: MessageDelta | undefined
  // True while the translator reads the empty chunk that marks REPLY_END.
  let atMark = false

  const isProxy = response.headers?.get("x-delta-proxy") != null
  const useShortGrace = !isProxy || sessions.get(sessionId)?.noDeltaDone === true
  const frames = readDeltaSse(
    body,
    response.headers?.get("content-encoding"),
    (done) => {
      deltaDone = done
    },
    { ...opts, ...(useShortGrace ? SHORT_GRACE : { graceMs: DELTA_DONE_GRACE_MS }) },
  )

  /** All chunks of the reply, also those that come after REPLY_END. */
  async function* replyChunks(): AsyncIterable<OpenAIChatChunk> {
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
      yield step.value
    }
    // The reader ends quietly after a complete reply. A user stop still throws.
    if (tail.complete && !deltaDone && isUserAbort(req.signal)) throw req.signal?.reason
    const state = sessions.get(sessionId)
    if (state && deltaDone) state.noDeltaDone = false
    else if (state && isProxy && step.value) state.noDeltaDone = true
    const close = tail.closingChunk(streamedToolCalls, deltaDone !== undefined)
    if (close) yield close
  }

  try {
    for await (const event of translateOpenAIChatStream(replyChunks())) {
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
        // With text, core keeps it and continues the turn. With no text, core
        // retries. One of the two is enough: a plain passthrough has no
        // `delta.done`, and some upstreams send no `finish_reason`.
        if (event.stopReason === null && !deltaDone) {
          yield terminalLessError()
          return
        }
        // After `message_stop`, send it again only when late chunks changed it.
        if (early && !tail.changed) continue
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
      })
      committed = true
    }
  } catch (err) {
    // An error frame. A reset, a timeout or a stop is not a `ProviderError`.
    if (err instanceof ProviderError && !req.signal?.aborted) {
      blame = prefixBlame(undefined, err.code)
    }
    throw err
  } finally {
    await frames.return(false)
    if (!isFork && !committed) {
      markDeltaDirty(sessionId, { ...pending, blame, notProxy: !isProxy && !deltaDone })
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
    const existing = sessions.get(sessionId)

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

    const state = existing ?? createEmptySessionState()
    setSessionState(sessionId, state)
    return buildSurfaceRequest(input, {
      sessionId,
      wireSessionId: sessionId,
      isFork: false,
      state,
      holdsInFlightLock: true,
    })
  },

  async onRetryableError({ status, body, input, attempt }): Promise<SurfaceRequest | undefined> {
    const code = conflictCode(status, body)
    const isProxyConflict =
      (status === 409 &&
        (code === "session_unknown" || code === "prefix_mismatch" || code === "turn_in_flight")) ||
      (status === 422 && code === "media_missing")
    const pending = pendingTurns.get(input.req)
    if (!isProxyConflict) {
      if (pending) pending.blame = prefixBlame(status, code, hasUpstreamStatus(body))
      return undefined
    }
    const sessionId = pending?.sessionId ?? resolveSessionId(input.req, input.ctx.sessionId)
    const isFork = pending?.isFork ?? false
    const wireSessionId = pending?.wireSessionId ?? sessionId
    const state = isFork ? undefined : sessions.get(sessionId)

    if (status === 409 && code === "turn_in_flight") {
      if (attempt >= 1) return undefined
      await sleepWithSignal(TURN_IN_FLIGHT_RETRY_MS, input.req.signal)
      return buildSurfaceRequest(input, {
        sessionId,
        wireSessionId,
        isFork,
        state,
        holdsInFlightLock: pending?.holdsInFlightLock ?? !isFork,
      })
    }

    if (status === 422 && code === "media_missing" && attempt === 0) {
      // Keep the valid prefix; only re-upload the media of the outgoing tail.
      state?.sentMedia.clear()
      return buildSurfaceRequest(input, {
        sessionId,
        wireSessionId,
        isFork,
        state,
        holdsInFlightLock: pending?.holdsInFlightLock ?? !isFork,
        envelopeOpts: { forceFull: false, forceResendMedia: true },
      })
    }

    if (!isFork && state) {
      resetSessionPrefixAndMedia(state)
    }

    return buildSurfaceRequest(input, {
      sessionId,
      wireSessionId,
      isFork,
      state,
      holdsInFlightLock: pending?.holdsInFlightLock ?? !isFork,
      envelopeOpts: { forceFull: true, forceResendMedia: true },
    })
  },

  onRequestFailed({ input }): void {
    const pending = pendingTurns.get(input.req)
    if (pending && !pending.isFork && pending.holdsInFlightLock) {
      markDeltaDirty(pending.sessionId, pending)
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
