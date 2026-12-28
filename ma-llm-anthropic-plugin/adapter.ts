/**
 * Anthropic `ProviderAdapter` implementation.
 *
 * Wires the building blocks (headers, request body, validation, SSE
 * translator) into the canonical `ProviderAdapter` shape. Dispatches
 * via the network client provided in `RunContext` (the host orchestrator
 * populates `ctx.networkClient`; an absent client is a wiring bug).
 *
 * Retry / 401-refresh / stream-watchdog are intentionally NOT here :
 * those are provider-neutral and live one layer up. This adapter
 * focuses on the wire format.
 *
 * @module llm/providers/anthropic/adapter
 */

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import {
  classifyUpstreamError,
  type ErrorClassFields,
  tagUpstreamError,
} from "@minimal-agent/core/plugin-api/llm/errors"
import type { ProviderAuth, RunContext } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type {
  ProviderPlugin,
  ProviderSetupContext,
  ProviderStartupContext,
} from "@minimal-agent/core/plugin-api/llm/provider-plugin"
import type { NetworkClient } from "@minimal-agent/core/plugin-api/net/types"
import type { UtilityModelRecommendation } from "@minimal-agent/core/plugin-api/types/plugin"
import { anthropicReplyComplete, parseSse } from "@minimal-agent/core/plugin-api/utils/sse-parser"

import { fetchAnthropicAccountPlan } from "./account-plan.ts"
import {
  ANTHROPIC_BETA_FLAGS,
  bodyCarriesThinking,
  buildBetaFlags,
  classifyRequest,
} from "./beta-flags.ts"
import { ANTHROPIC_BETA_FLAGS_CATALOG } from "./beta-flags-catalog.ts"
import { applyBootstrapOverrides, fetchBootstrap } from "./bootstrap.ts"
import {
  forgetMessageId,
  isPreviousMessageIdRejection,
  previousMessageIdFor,
  ResponseChainRecorder,
  _resetCacheDiagnosisForTest as resetChainForTest,
} from "./cache-diagnosis.ts"
import { buildAnthropicHeaders } from "./headers.ts"
import { accountUuidFor, buildOAuthMetadata, rememberAccountUuid } from "./identity.ts"
import type {
  ModelEntry,
  ProviderAdapter,
  SubagentModelRecommendation,
  SurfaceId,
  ValidationResult,
} from "./lib/host-types.ts"
import { findModel, findModelByTags } from "./lib/registry.ts"
import { listAnthropicModels } from "./list-models.ts"
import { anthropicMediaLimits } from "./media-limits.ts"
import { prepareMediaUploads, retryInlineAfterMissingFile } from "./media-upload.ts"
import { registerAnthropicAdHocModelInto, registerAnthropicModels } from "./models.ts"
import { anthropicOAuthLogin } from "./oauth-login.ts"
import { type AnthropicRequestBody, buildAnthropicRequestBody } from "./request-body.ts"
import {
  type AnthropicMessageWire,
  asEventStream,
  isJsonMessageResponse,
  messageToStreamEvents,
} from "./response-message.ts"
import { type AnthropicStreamEvent, translateAnthropicStream } from "./response-stream.ts"
import {
  fetchAnthropicSessionInfo,
  primeAnthropicSessionInfo,
  setAnthropicRateLimits,
} from "./session-info.ts"
import { resolveAnthropicSystemPrompt } from "./system-prompt.ts"
import { validateAnthropicRequest } from "./validate.ts"
import { BUILD_HASH, buildHashFor, VERSION } from "./wire-constants.ts"
import { metadataUserIdEnabled } from "./wire-options.ts"

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MESSAGES_URL = "https://api.anthropic.com/v1/messages?beta=true"

/** Bodies smaller than this are sent as-is: gzip overhead outweighs the win. */
const GZIP_MIN_BYTES = 1024

/** Set once the server rejects a gzipped body (400/415). Disables gzip for the process. */
let gzipRejected = false

/**
 * True when a 400/415 is about the request `Content-Encoding` (the API says
 * "Unsupported Content-Encoding ... send the request body gzip-compressed or
 * uncompressed"), as opposed to an unrelated invalid-request error.
 */
function isContentEncodingRejection(status: number, body: string): boolean {
  if (status === 415) return true
  return /content-encoding|request_body_en/i.test(body)
}

/**
 * Gzip the serialized request body (level 6: same ratio as 9, ~2x faster).
 * Returns `undefined` when compression is off (`MINIMAL_AGENT_NO_REQUEST_GZIP=1`),
 * the server previously rejected it, or the body is too small to bother.
 * Compressed by hand, not via `fetch({compress})`: the default transport is
 * `node:http2` (bypasses fetch), and the API only accepts gzip on requests
 * (zstd / br / deflate all return 400 "Unsupported Content-Encoding").
 */
function gzipRequestBody(serialized: string): Uint8Array | undefined {
  if (gzipRejected || process.env.MINIMAL_AGENT_NO_REQUEST_GZIP === "1") return undefined
  const bytes = new TextEncoder().encode(serialized)
  if (bytes.length < GZIP_MIN_BYTES) return undefined
  return Bun.gzipSync(bytes, { level: 6 })
}

/**
 * Set once the server rejects `thinking-token-count-2026-05-13` (400 "invalid
 * beta flag"). CC heals the same way: `x0o` drops zW "for this conversation
 * and retrying" when `Jz(e)` (400 + "invalid beta flag") and the beta was on
 * the wire (CC/chunk-wqb2b4v0.mjs). We latch it for the process.
 */
let thinkingTokenCountRejected = false

/**
 * The four header-only CC 2.1.325 betas (research/2026-11-15-cc-2.1.325-oauth-
 * diff/betas-headers.md §1-§4). None carries a body field, so a server that
 * does not know one can only answer 400 "invalid beta flag" naming it. Same
 * heal as CC's x0o for zW: drop that beta for the process and retry once.
 */
const HEADER_ONLY_BETAS = [
  ANTHROPIC_BETA_FLAGS.PER_TURN_CONTROL,
  ANTHROPIC_BETA_FLAGS.MID_CONVERSATION_TOOL_CHANGES,
  ANTHROPIC_BETA_FLAGS.TOOL_PROVENANCE,
  ANTHROPIC_BETA_FLAGS.THINKING_BINDING_CONTROLS,
] as const

/** Header-only betas the server rejected in this process (never resent). */
const rejectedHeaderOnlyBetas = new Set<string>()

/**
 * Sessions that got a 400 "bound to a different conversation" for a thinking
 * block signature. Something before a sent thinking block changed (compaction,
 * a tool list change, a system prompt change). A plain resend cannot pass.
 * For each session in this set, every later request sends
 * `thinking.block_binding.prefix_mismatch_behavior:"drop_block"` and the beta
 * thinking-binding-controls-2026-08-01. The API then drops the bad blocks and
 * lists them in `input_transformations`. The API does not keep this setting,
 * so we must send it on each request of the session. Doc:
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/fix-bound-to-a-different-conversation.md
 * We send it only when the body carries thinking and the model supports the
 * setting (see supportsBlockBinding).
 * Shared keys (a run with no session id, and the core compaction ids
 * "compact" and "compact-local") are never put in the set, because many
 * different conversations use them. For these keys, the heal applies only to
 * the one request that got the 400.
 * The set is in insertion order. A read or a latch moves the key to the end.
 * We remove the oldest entry above the cap, so a long-lived web server
 * process does not grow it forever.
 */
const dropBlockSessions = new Set<string>()
const DROP_BLOCK_SESSIONS_MAX = 256
/** Key for a run with no session id. */
const NO_SESSION_KEY = "<no-session>"
/**
 * Keys that many conversations share. The two compaction ids are the
 * constants in core src/agent/run-compact.ts.
 */
const SHARED_BINDING_KEYS: ReadonlySet<string> = new Set([
  NO_SESSION_KEY,
  "compact",
  "compact-local",
])

function dropBlockKey(sessionId: string | undefined): string {
  return sessionId ? sessionId : NO_SESSION_KEY
}

/** True when the key belongs to one session, so a latch is safe. */
function canLatchDropBlock(key: string): boolean {
  return !SHARED_BINDING_KEYS.has(key)
}

function latchDropBlock(key: string): void {
  if (!canLatchDropBlock(key)) return
  dropBlockSessions.delete(key)
  dropBlockSessions.add(key)
  while (dropBlockSessions.size > DROP_BLOCK_SESSIONS_MAX) {
    const oldest = dropBlockSessions.values().next().value
    if (oldest === undefined) break
    dropBlockSessions.delete(oldest)
  }
}

/** Test seam: latch a key directly (for the cap and race tests). */
export function _latchDropBlockForTest(key: string): void {
  latchDropBlock(key)
}

/** Test seam: true when the key is in the latch set. */
export function _isDropBlockLatchedForTest(key: string): boolean {
  return dropBlockSessions.has(key)
}

/** The model ids in the supported list of the doc above (see supportsBlockBinding). */
const BLOCK_BINDING_MODEL_RE =
  /^claude-(?:(?:fable|mythos)-5-[12]|(?:opus|sonnet)-5-[56]|haiku-5-5)(?:-\d{8})?$/

/**
 * True for the models that accept `thinking.block_binding` (the supported list
 * in the doc above): fable-5-2, mythos-5-2, fable-5-1, mythos-5-1, opus-5-6,
 * opus-5-5, sonnet-5-6, sonnet-5-5 and haiku-5-5. A dated suffix and a
 * `[1m]` suffix are accepted. Plain claude-opus-5, claude-sonnet-5 and
 * claude-fable-5 are not in the list.
 */
export function supportsBlockBinding(modelId: string): boolean {
  return BLOCK_BINDING_MODEL_RE.test(modelId.replace(/\[1m\]$/i, ""))
}

/**
 * True for the 400 that says a thinking block signature is bound to a
 * different conversation. The doc says to match only this sentence.
 */
export function isThinkingBindingRejection(status: number, text: string): boolean {
  return status === 400 && /bound to a different conversation/i.test(text)
}

/**
 * A copy of the request with each thinking and redacted_thinking block
 * removed from the assistant messages. An assistant message that then has no
 * blocks gets one short text block (the same text as core stripStaleThinking).
 * The caller's request and messages are not changed.
 */
function withoutThinkingBlocks(req: CanonicalRequest): CanonicalRequest {
  let changed = false
  const messages = req.messages.map((m) => {
    if (m.role !== "assistant") return m
    const kept = m.content.filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking")
    if (kept.length === m.content.length) return m
    changed = true
    if (kept.length === 0) {
      return { ...m, content: [{ type: "text" as const, text: THINKING_OMITTED_TEXT }] }
    }
    return { ...m, content: kept }
  })
  return changed ? { ...req, messages } : req
}

/** True when an assistant message in the request has a thinking block. */
function hasThinkingBlocks(req: CanonicalRequest): boolean {
  return req.messages.some(
    (m) =>
      m.role === "assistant" &&
      m.content.some((b) => b.type === "thinking" || b.type === "redacted_thinking"),
  )
}

/** Text for an all-thinking assistant message (core cache.ts THINKING_OMITTED_TEXT). */
const THINKING_OMITTED_TEXT = "(thinking omitted)"

/** Test seam: forget the cache-diagnosis chain and the beta-heal latches. */
export function _resetCacheDiagnosisForTest(): void {
  resetChainForTest()
  thinkingTokenCountRejected = false
  rejectedHeaderOnlyBetas.clear()
  dropBlockSessions.clear()
}

/**
 * The header-only beta a 400 "invalid beta flag" names, when it was on the
 * wire and is not dropped yet; otherwise undefined.
 */
function rejectedHeaderOnlyBeta(
  status: number,
  body: string,
  sent: readonly string[],
): string | undefined {
  if (!isInvalidBetaRejection(status, body)) return undefined
  const lower = body.toLowerCase()
  return HEADER_ONLY_BETAS.find(
    (b) => sent.includes(b) && !rejectedHeaderOnlyBetas.has(b) && lower.includes(b),
  )
}

/** CC's `Jz`: a 400 whose message says "invalid beta flag". */
const TTC = ANTHROPIC_BETA_FLAGS.THINKING_TOKEN_COUNT

function isInvalidBetaRejection(status: number, body: string): boolean {
  return status === 400 && body.toLowerCase().includes("invalid beta flag")
}

/**
 * Only latch the process-wide TTC drop when the rejection names that beta;
 * an "invalid beta flag" 400 about another beta must not disable TTC.
 */
function isThinkingTokenCountRejection(status: number, body: string): boolean {
  return isInvalidBetaRejection(status, body) && body.toLowerCase().includes("thinking-token-count")
}

/**
 * Whether this request carries `cache-diagnosis-2026-04-07` + the body
 * `diagnostics` block. An explicit `req.vendor.anthropic.cacheDiagnostics`
 * wins. Otherwise ON for OAuth conversation/subtask requests (CC 2.1.325 adds
 * the beta on every agentic set: `if(wV()&&!Ea.includes(b3t))Ea.push(b3t)`,
 * CC/chunk-wqb2b4v0.mjs), unless `MINIMAL_AGENT_NO_CACHE_DIAGNOSIS=1`.
 */
function wantsCacheDiagnosis(req: CanonicalRequest, authKind: ProviderAuth["kind"]): boolean {
  const explicit = req.vendor?.anthropic?.cacheDiagnostics
  if (explicit !== undefined) return explicit
  if (authKind !== "oauth") return false
  if (process.env.MINIMAL_AGENT_NO_CACHE_DIAGNOSIS === "1") return false
  const kind = classifyRequest(req)
  return kind === "conversation" || kind === "subtask"
}

/**
 * Our sideband blocks: the equivalent of CC's `isMeta` messages. CC keeps
 * reminders and attachments-as-context in separate meta user messages; we
 * inline them as text blocks. Only the block mark decides (design step 12c):
 * a block with a sideband mark (`sideband.kind` on the canonical block, read
 * before the wire body is made) is meta. Core marks each harness text block
 * that it inserts (session context, turn hook context, turn attachments,
 * markers, wrap-up, turn-stop note). There is no text test: a block with no
 * mark (old history, string content) is not meta.
 */
function isMetaBlock(block: object, marked?: ReadonlySet<object>): boolean {
  return marked?.has(block) === true
}

/**
 * The wire text blocks whose canonical block has a sideband mark. The wire
 * messages map one to one from the canonical messages. A message whose block
 * count changed on the way (a dropped block) gives no mark: its blocks are
 * not meta.
 *
 * @param req - The canonical request that the body was built from.
 * @param body - The wire body.
 * @returns The marked wire blocks (by identity).
 */
export function markedWireBlocks(
  req: Pick<CanonicalRequest, "messages">,
  body: Pick<AnthropicRequestBody, "messages">,
): ReadonlySet<object> {
  const marked = new Set<object>()
  if (req.messages.length !== body.messages.length) return marked
  body.messages.forEach((wire, i) => {
    const canon = req.messages[i]
    if (canon === undefined || typeof wire.content === "string") return
    if (canon.content.length !== wire.content.length) return
    wire.content.forEach((b, j) => {
      const c = canon.content[j]
      if (b.type === "text" && c?.type === "text" && c.sideband !== undefined) marked.add(b)
    })
  })
  return marked
}

/**
 * Text claude-code hashes into the billing `cc_version` suffix. Mirrors CC's
 * `j()` (CC/chunk-gpympest.mjs): `e.find(o=>o.type==="user"&&!o.isMeta)`, then
 * string content as-is or its FIRST `type==="text"` block, else "". A user
 * message made only of meta text blocks counts as meta and is skipped; meta
 * blocks before the prompt are skipped (on the wire CC's meta messages sit in
 * messages[0] before the prompt: 6 D captures, e.g. fetch-005 "hello 2" → f16).
 * A first real message with no text (image-only) yields "", like CC.
 *
 * @param messages - The wire messages.
 * @param marked - The wire blocks with a sideband mark ({@link markedWireBlocks}).
 */
export function firstUserPromptText(
  messages: AnthropicRequestBody["messages"],
  marked?: ReadonlySet<object>,
): string {
  for (const msg of messages) {
    if (msg.role !== "user") continue
    if (typeof msg.content === "string") return msg.content
    const real = msg.content.filter((b) => !(b.type === "text" && isMetaBlock(b, marked)))
    if (real.length === 0) continue
    const text = real.find((b) => b.type === "text")
    return text?.type === "text" ? text.text : ""
  }
  return ""
}

/**
 * Re-derive the billing header's `cc_version` hash from the real first user
 * prompt (the system-prompt seam has no messages, so it renders the "" hash).
 * Only touches system[0] when it is our billing header with the default hash.
 */
function applyBillingPromptHash(body: AnthropicRequestBody, marked?: ReadonlySet<object>): void {
  const block = body.system?.[0]
  if (!block?.text.startsWith("x-anthropic-billing-header:")) return
  const stale = `cc_version=${VERSION}.${BUILD_HASH};`
  if (!block.text.includes(stale)) return
  const fresh = `cc_version=${VERSION}.${buildHashFor(firstUserPromptText(body.messages, marked))};`
  body.system![0] = { ...block, text: block.text.replace(stale, fresh) }
}

/**
 * Set once the server rejects `mid-conversation-system-clear-at-2026-08-21`.
 * CC 2.1.325 heals the same way: `lee` drops `_9` and retries when `mCn(e)`
 * (CC/chunk-wqb2b4v0.mjs: "the server rejected the clear_at beta header or
 * field (HTTP 400); retrying without them"). We then send the pre-2.1.325
 * `mid-conversation-system-2026-04-07` header instead (the one our role:system
 * messages were proven with), latched for the process.
 */
let clearAtRejected = false

const CLEAR_AT = ANTHROPIC_BETA_FLAGS.MID_CONVERSATION_SYSTEM_CLEAR_AT

/** Test seam: forget the clear-at heal latch. */
export function _resetClearAtRejectedForTest(): void {
  clearAtRejected = false
}

/**
 * CC's `mCn(e)` (CC/chunk-wqb2b4v0.mjs): a 400 whose message starts with
 * "Unexpected value(s) " and names the clear-at header in an anthropic-beta
 * context (`YBn`, CC/chunk-zhvxfbcg.mjs), or matches the clear_at field
 * errors (`Fjr`).
 */
const CLEAR_AT_FIELD_ERROR =
  /^messages\.\d+(?:\.content\.\d+)?(?:\.clear_at:|: .*(?:turn-scoped system message|\(clear_at: |clear_at is only permitted))/

/**
 * True when an HTTP response is the server rejecting the clear-at beta: a 400
 * whose error message (JSON `error.message`, or the raw body when not JSON)
 * is an "Unexpected value(s) " anthropic-beta complaint naming the clear-at
 * header, or matches {@link CLEAR_AT_FIELD_ERROR}.
 */
export function isClearAtRejection(status: number, body: string): boolean {
  if (status !== 400) return false
  let message = body
  try {
    const m = (JSON.parse(body) as { error?: { message?: unknown } })?.error?.message
    if (typeof m === "string") message = m
  } catch {
    // non-JSON body: match the raw text
  }
  return (
    (message.startsWith("Unexpected value(s) ") &&
      message.includes(CLEAR_AT) &&
      /anthropic[-_]beta/.test(message)) ||
    CLEAR_AT_FIELD_ERROR.test(message)
  )
}

/** Test seam: clear the process-wide "server rejected gzip" latch. */
export function _resetGzipRejectedForTest(): void {
  gzipRejected = false
}

/**
 * Parse the upstream error type out of a non-2xx Anthropic JSON body.
 * Anthropic returns `{"type":"error","error":{"type":"...","message":"..."}}`.
 * Falls back to undefined for non-JSON bodies so the status alone classifies.
 */
function parseAnthropicErrorCode(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { error?: { type?: unknown } }
    const type = parsed?.error?.type
    return typeof type === "string" ? type : undefined
  } catch {
    return undefined
  }
}

type TaggedHttpError = Error & ErrorClassFields & { streamErrorType?: string; retryable?: boolean }

/** Minimal header view (a `Headers` or a test fake). */
type HeaderView = { get(name: string): string | null }

/**
 * Plan quota reset time (epoch ms) from a rejected unified rate limit. A 429
 * with `anthropic-ratelimit-unified-status: rejected` and a numeric
 * `anthropic-ratelimit-unified-reset` (epoch seconds) means the 5h or 7d
 * window is used up until that time.
 */
function unifiedQuotaResetAt(status: number, headers: HeaderView | null | undefined) {
  if (status !== 429 || !headers) return undefined
  if (headers.get("anthropic-ratelimit-unified-status") !== "rejected") return undefined
  const resetSec = Number(headers.get("anthropic-ratelimit-unified-reset"))
  return Number.isFinite(resetSec) && resetSec > 0 ? resetSec * 1000 : undefined
}

/**
 * Build a classified HTTP error for a pre-stream rejection. Maps status, body
 * error type, `Retry-After`, a plan quota reset, and a "prompt is too long"
 * 400 (context overflow) through `classifyUpstreamError`, then stamps the
 * retry tag and the error class on the error. `retryable: false` stays set
 * for terminal verdicts (billing, auth) so older classifiers honor them too.
 */
function taggedAnthropicHttpError(
  status: number,
  body: string,
  headers?: HeaderView | null,
): TaggedHttpError {
  const resetAt = unifiedQuotaResetAt(status, headers)
  const c = classifyUpstreamError({
    httpStatus: status,
    upstreamCode: parseAnthropicErrorCode(body),
    retryAfter: headers?.get("retry-after") ?? null,
    ...(resetAt !== undefined ? { resetAt } : {}),
    contextOverflow: status === 400 && /prompt is too long/i.test(body),
  })
  const err: TaggedHttpError = tagUpstreamError(new Error(`Anthropic API ${status}: ${body}`), c)
  if (c.retryable === false) err.retryable = false
  return err
}

/**
 * After a clear-at rejection: swap the clear-at beta for the pre-2.1.325
 * mid-conversation-system header, only on a request that would actually have
 * sent clear-at (same kind/model/auth gates; title and quota probes never
 * carry it, so they get neither header).
 */
function withClearAtFallback(
  req: CanonicalRequest,
  model: ModelEntry,
  authKind: ProviderAuth["kind"],
): CanonicalRequest {
  const o = req.vendor?.anthropic?.betaOverrides
  const wouldSendClearAt = buildBetaFlags({
    kind: classifyRequest(req),
    req,
    model,
    authKind,
  }).includes(CLEAR_AT)
  if (!wouldSendClearAt) return req
  const add = [...(o?.add ?? []), ANTHROPIC_BETA_FLAGS.MID_CONVERSATION_SYSTEM]
  return {
    ...req,
    vendor: {
      ...req.vendor,
      anthropic: {
        ...req.vendor?.anthropic,
        betaOverrides: { ...o, add, remove: [...(o?.remove ?? []), CLEAR_AT] },
      },
    },
  }
}

/**
 * The in-flight startup bootstrap probe (it learns `oauth_account.account_uuid`).
 * Cleared once it settles.
 */
let pendingAccountProbe: Promise<void> | undefined

/** Longest wait for the bootstrap probe before the first OAuth send. */
export const ACCOUNT_PROBE_WAIT_MS = 1500

/** Test seam: set (or clear) the in-flight account probe. */
export function _setPendingAccountProbeForTest(p: Promise<void> | undefined): void {
  pendingAccountProbe = p
}

/**
 * E2E FAIL-1: `metadata.user_id` must carry the account uuid from the first
 * request. The stored credential seeds it (oauth-login.ts `readAnthropicOAuthAuth`).
 * When the credential has none (an old login), wait for the in-flight
 * bootstrap probe, at most {@link ACCOUNT_PROBE_WAIT_MS}, before an OAuth
 * conversation send. No wait when the uuid is known, no probe is running, or
 * metadata is off.
 */
async function awaitAccountUuid(req: CanonicalRequest, auth: ProviderAuth): Promise<void> {
  if (auth.kind !== "oauth" || !pendingAccountProbe) return
  if (accountUuidFor(auth.token) !== undefined || !metadataUserIdEnabled()) return
  const kind = classifyRequest(req)
  if (kind === "title" || kind === "quota") return
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ACCOUNT_PROBE_WAIT_MS)
  })
  try {
    await Promise.race([pendingAccountProbe.catch(() => {}), timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Body fields that follow the claude-code 2.1.325 wire (research diff B5, B7):
 * - `thinking.display:"updates"` exactly when the opt-in beta
 *   thinking-display-updates-2026-08-18 is on the wire (gate:
 *   `wantsThinkingDisplayUpdates` in ./beta-flags.ts).
 * - OAuth `metadata.user_id` (`buildOAuthMetadata`, ./identity.ts). CC's
 *   `Cqe()` sends it on every request, api-key included; we keep it OAuth-only.
 *   Opt-out: `MINIMAL_AGENT_NO_METADATA_USER_ID=1` or
 *   `plugins.anthropic.metadataUserId: false` (./wire-options.ts). Appended
 *   last (CC puts it after `tools`; key order is cosmetic and left alone).
 */
function applyWireExtras(
  body: AnthropicRequestBody,
  betaFlags: readonly string[],
  auth: ProviderAuth,
  sessionId: string,
): void {
  if (
    betaFlags.includes(ANTHROPIC_BETA_FLAGS.THINKING_DISPLAY_UPDATES) &&
    body.thinking?.type === "adaptive"
  ) {
    body.thinking = { type: "adaptive", display: "updates" }
  }
  if (auth.kind === "oauth" && metadataUserIdEnabled()) {
    body.metadata = buildOAuthMetadata(sessionId, undefined, auth.token)
  }
}

/**
 * Add `block_binding.prefix_mismatch_behavior:"drop_block"` to an adaptive or
 * enabled `thinking` field. The core body type has no `block_binding`, so a
 * local type widens it. A body with no thinking (or disabled) stays the same.
 */
function applyDropBlock(body: AnthropicRequestBody): void {
  const thinking = body.thinking
  if (thinking?.type !== "adaptive" && thinking?.type !== "enabled") return
  type WithBinding = NonNullable<AnthropicRequestBody["thinking"]> & {
    block_binding?: { prefix_mismatch_behavior: "drop_block" }
  }
  const widened: WithBinding = {
    ...thinking,
    block_binding: { prefix_mismatch_behavior: "drop_block" },
  }
  body.thinking = widened
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

/**
 * The cheap "utility" model order for short side calls (session titles), first
 * choice first (title SPEC §4.1, §4.3; research 03-providers.md §1).
 * - `claude-haiku-5-5`: $0.10 / $0.50 per M tokens (prompt of 100k or less),
 *   https://docs.claude.com/en/docs/about-claude/pricing (`ANTHROPIC_HAIKU_55`).
 * - `claude-haiku-4-5-20251001`: $1 / $5 per M tokens, same URL
 *   (`ANTHROPIC_HAIKU_45`). Use it only when Haiku 5.5 is not registered.
 * Both models accept `output_config.format` json_schema
 * (https://docs.claude.com/en/docs/build-with-claude/structured-outputs).
 */
export const ANTHROPIC_UTILITY_MODEL_ORDER: readonly string[] = [
  "claude-haiku-5-5",
  "claude-haiku-4-5-20251001",
]

/**
 * Anthropic Messages adapter. Singleton; register once at module
 * load. The local `ProviderAdapter` mirror has no `recommendUtilityModel`
 * yet, so the type adds it here (host contract: plugin-api
 * `ProviderAdapterView.recommendUtilityModel?`).
 */
export const anthropicAdapter: ProviderAdapter & {
  recommendUtilityModel(): UtilityModelRecommendation | undefined
} = {
  id: "anthropic",
  displayName: "Anthropic",
  surfaces: ["anthropic-messages"] satisfies ReadonlyArray<SurfaceId>,

  validate(req, model): ValidationResult {
    return validateAnthropicRequest(req, model)
  },

  /**
   * Anthropic media walls (32 MB request, 5 MB/item, item count by context
   * tier) and the model's own input format set (`inputMimeTypes`). This
   * hook is how CORE learns the limits — core's fallback is the neutral
   * conservative floor in `src/media/default-limits.ts`, never an Anthropic
   * import.
   */
  mediaLimits(model: ModelEntry) {
    return anthropicMediaLimits({
      contextWindow: model.capabilities.contextWindow,
      capabilities: model.capabilities,
      seen: model.seen,
    })
  },

  // No preflight() and no applyResolution(). The API docs say to send
  // thinking blocks back unchanged, also after a model switch. The API
  // drops each block that the new model cannot read. So there is nothing
  // to ask a person before the send.

  async *run(
    req: CanonicalRequest,
    model: ModelEntry,
    ctx: RunContext,
  ): AsyncIterable<CanonicalEvent> {
    const auth = ctx.auth
    if (auth.kind === "api-key" && auth.organization === undefined && !auth.key) {
      throw new Error("Anthropic adapter: missing api-key")
    }
    if (auth.kind === "oauth" && !auth.token) {
      throw new Error("Anthropic adapter: missing oauth token")
    }

    const networkClient = ctx.networkClient as NetworkClient | undefined
    if (!networkClient) {
      throw new Error("Anthropic adapter: missing ctx.networkClient (host must provide the client)")
    }

    await awaitAccountUuid(req, auth)

    const cacheDiagnosis = wantsCacheDiagnosis(req, auth.kind)
    // Derived from the history being sent, like CC's `Amt(e)` (./cache-diagnosis.ts).
    let previousMessageId = cacheDiagnosis ? previousMessageIdFor(req.messages) : null

    // Large inline media goes up through the Files API first. Only the wire
    // copy gets file ids; `req` (and the transcript) keeps the base64.
    const uploads = await prepareMediaUploads(req, model, ctx, networkClient)
    let baseReq = uploads.req

    const bindingKey = dropBlockKey(ctx.sessionId)
    const BINDING = ANTHROPIC_BETA_FLAGS.THINKING_BINDING_CONTROLS
    // drop_block for this run only. A shared key (see SHARED_BINDING_KEYS)
    // uses it in place of the session latch.
    let runDropBlock = false
    // At most one binding heal of each kind in a run.
    let bindingDropHealed = false
    let thinkingStripped = false

    /** Build + POST one attempt. Returns the response and the beta set sent. */
    const send = async () => {
      const processDropped = [
        ...(thinkingTokenCountRejected ? [TTC] : []),
        ...rejectedHeaderOnlyBetas,
      ]
      // A latched session sends the binding beta on every auth kind and
      // request class, unless the server rejected that beta in this process.
      // Send it only when the body carries thinking and the model supports it.
      const sessionLatched = dropBlockSessions.has(bindingKey)
      // Move a latched key to the end of the set, so the cap removes the
      // sessions that are not in use first.
      if (sessionLatched) latchDropBlock(bindingKey)
      const dropBlock =
        (sessionLatched || runDropBlock) &&
        !rejectedHeaderOnlyBetas.has(BINDING) &&
        bodyCarriesThinking(baseReq, model) &&
        supportsBlockBinding(model.id)
      const overrides = req.vendor?.anthropic?.betaOverrides
      const removeBetas =
        processDropped.length > 0
          ? [...(overrides?.remove ?? []), ...processDropped]
          : overrides?.remove
      const addBetas = dropBlock ? [...(overrides?.add ?? []), BINDING] : overrides?.add
      const wireReq0: CanonicalRequest =
        (cacheDiagnosis && !req.vendor?.anthropic?.cacheDiagnostics) ||
        processDropped.length > 0 ||
        dropBlock
          ? {
              ...baseReq,
              vendor: {
                ...req.vendor,
                anthropic: {
                  ...req.vendor?.anthropic,
                  ...(cacheDiagnosis && { cacheDiagnostics: true }),
                  ...((removeBetas || addBetas) && {
                    betaOverrides: {
                      ...overrides,
                      ...(addBetas && { add: addBetas }),
                      ...(removeBetas && { remove: removeBetas }),
                    },
                  }),
                },
              },
            }
          : baseReq
      const wireReq = clearAtRejected ? withClearAtFallback(wireReq0, model, auth.kind) : wireReq0
      const { headers, betaFlags } = buildAnthropicHeaders({
        req: wireReq,
        model,
        auth,
        sessionId: ctx.sessionId,
      })
      // The api-key header path sends no `anthropic-beta`. A latched session
      // must still carry the binding beta, so add only that flag here.
      if (dropBlock && betaFlags.includes(BINDING)) {
        const list = (headers["anthropic-beta"] ?? "").split(",").filter((b) => b !== "")
        if (!list.includes(BINDING)) headers["anthropic-beta"] = [...list, BINDING].join(",")
      }
      const body = buildAnthropicRequestBody(wireReq, model)
      // Only with the beta actually on the wire (betaOverrides.remove may drop
      // it). The leaf body builder pre-fills `diagnostics` from
      // vendor.cacheDiagnostics alone, so strip it when the beta is absent.
      if (cacheDiagnosis && betaFlags.includes(ANTHROPIC_BETA_FLAGS.CACHE_DIAGNOSIS)) {
        body.diagnostics = { previous_message_id: previousMessageId }
      } else if (!betaFlags.includes(ANTHROPIC_BETA_FLAGS.CACHE_DIAGNOSIS)) {
        delete body.diagnostics
      }
      // The block marks come from the canonical blocks (they never reach the wire).
      if (auth.kind === "oauth") applyBillingPromptHash(body, markedWireBlocks(wireReq, body))
      applyWireExtras(body, betaFlags, auth, ctx.sessionId)
      // Only with the beta on the wire. Without it the API rejects the field.
      if (dropBlock && betaFlags.includes(BINDING)) applyDropBlock(body)
      const serialized = JSON.stringify(body)
      const hadThinking = body.thinking !== undefined && body.thinking.type !== "disabled"

      ctx.debug?.header(`POST ${MESSAGES_URL}`)
      ctx.debug?.kv("model", body.model)
      ctx.debug?.kv("stream", String(body.stream ?? true))
      ctx.debug?.kv("max_tokens", String(body.max_tokens))
      ctx.debug?.kv("beta", betaFlags.join(","))
      ctx.debug?.headers(headers)
      ctx.debug?.body(body)

      const gzipped = gzipRequestBody(serialized)
      let response = await networkClient.request({
        label: "messages.send",
        method: "POST",
        url: MESSAGES_URL,
        headers: gzipped ? { ...headers, "content-encoding": "gzip" } : headers,
        body: gzipped ?? serialized,
        signal: req.signal,
        // net-dbg logs the readable JSON, not the gzipped bytes.
        capture: { requestBody: serialized },
      })
      // Server rejected the compressed body shape: remember for this process
      // and retry once uncompressed so a gateway quirk never breaks a turn.
      if (gzipped && !response.ok && (response.status === 400 || response.status === 415)) {
        const errText = await response.text().catch(() => "")
        if (isContentEncodingRejection(response.status, errText)) {
          gzipRejected = true
          response = await networkClient.request({
            label: "messages.send",
            method: "POST",
            url: MESSAGES_URL,
            headers,
            body: serialized,
            signal: req.signal,
          })
        } else {
          // A real 400 unrelated to compression: hand the body to the heal step.
          return { response, betaFlags, errText, hadThinking, sentDropBlock: dropBlock }
        }
      }
      return {
        response,
        betaFlags,
        errText: undefined as string | undefined,
        hadThinking,
        sentDropBlock: dropBlock,
      }
    }

    let attempt = await send()
    // One-shot 400 heals (each at most once per run):
    // - `diagnostics.previous_message_id` rejected (CC: previous_message_id_invalid,
    //   CC/chunk-wqb2b4v0.mjs) → resend with previous_message_id:null.
    // - thinking-token-count rejected as an invalid beta (CC's x0o heal) →
    //   drop it for the process and resend.
    // - mid-conversation-system-clear-at rejected (CC's `lee`/`mCn` heal) →
    //   fall back to the old mid-conversation-system header for the process.
    // - a header-only beta (per-turn-control, mid-conversation-tool-changes,
    //   tool-provenance, thinking-binding-controls) named in an "invalid beta
    //   flag" 400 → drop it for the process and resend.
    // - a thinking block signature "bound to a different conversation" →
    //   latch drop_block for the session (see dropBlockSessions) and resend.
    //   When drop_block cannot apply (no thinking in the body, a model that
    //   does not support it, or a rejected beta), resend once with the
    //   thinking blocks removed from the history of this request.
    // - a 404 for an uploaded file id the server no longer knows (deleted,
    //   expired, other workspace) → evict it from the upload cache and resend
    //   those items inline.
    let fileRetried = false
    for (let heals = 0; heals < 5 + HEADER_ONLY_BETAS.length && !attempt.response.ok; heals++) {
      const status = attempt.response.status
      if (status !== 400 && status !== 404) break
      const errText = attempt.errText ?? (await attempt.response.text().catch(() => ""))
      attempt.errText = errText
      if (status === 404) {
        if (fileRetried) break
        const retry = retryInlineAfterMissingFile(req, uploads, 404, errText)
        if (!retry) break
        fileRetried = true
        ctx.debug?.kv("files.retry", "inline after missing file id")
        baseReq = retry
      } else if (previousMessageId !== null && isPreviousMessageIdRejection(400, errText)) {
        // Evict the rejected id so a later withRetry re-run of run() (same
        // req.messages) does not recompute and resend it.
        forgetMessageId(previousMessageId)
        previousMessageId = null
      } else if (
        !thinkingTokenCountRejected &&
        attempt.betaFlags.includes(TTC) &&
        isThinkingTokenCountRejection(400, errText)
      ) {
        thinkingTokenCountRejected = true
      } else if (
        !clearAtRejected &&
        attempt.betaFlags.includes(CLEAR_AT) &&
        isClearAtRejection(400, errText)
      ) {
        clearAtRejected = true
      } else if (
        attempt.hadThinking &&
        !attempt.sentDropBlock &&
        !bindingDropHealed &&
        !rejectedHeaderOnlyBetas.has(BINDING) &&
        supportsBlockBinding(model.id) &&
        isThinkingBindingRejection(400, errText)
      ) {
        // Gate on this attempt, not on the set: a parallel run of the same
        // session can latch it after this attempt left without drop_block.
        // A binding 400 on an attempt that had drop_block does not match
        // here, so it falls through to the throw.
        bindingDropHealed = true
        runDropBlock = true
        latchDropBlock(bindingKey)
        ctx.debug?.kv(
          "thinking.binding",
          "bound to a different conversation, resend with drop_block",
        )
      } else if (
        !thinkingStripped &&
        !attempt.sentDropBlock &&
        isThinkingBindingRejection(400, errText) &&
        hasThinkingBlocks(baseReq)
      ) {
        // drop_block cannot apply here. Remove the thinking blocks from a
        // copy of this request and resend once. Nothing is latched in the
        // plugin: message_start carries thinkingStripped so core owns the
        // single session strip latch.
        thinkingStripped = true
        baseReq = withoutThinkingBlocks(baseReq)
        ctx.debug?.kv(
          "thinking.binding",
          "bound to a different conversation, resend with no thinking blocks",
        )
      } else {
        const beta = rejectedHeaderOnlyBeta(400, errText, attempt.betaFlags)
        if (beta === undefined) break
        rejectedHeaderOnlyBetas.add(beta)
      }
      attempt = await send()
    }
    const response = attempt.response

    if (!response.ok) {
      const text = attempt.errText ?? (await response.text())
      throw taggedAnthropicHttpError(response.status, text, response.headers)
    }
    // Cache + broadcast THIS response's rate-limit snapshot so the status-bar
    // footer keeps the live 5h/7d windows fresh on every real turn. Before the
    // Wave-B transport flip the legacy `client.ts` chat path did this; the
    // canonical path only re-emitted the cached snapshot via
    // `rebroadcastQuotaForSessionUpdate`, so once the cold-start prime probe's
    // headers aged past the slot's 60s freshness window the windows collapsed
    // off the footer mid-session. The helper is provider-neutral (it copies any
    // `*ratelimit*` header), and this mirrors the OpenAI adapter's own
    // `setOpenAIRateLimits(response.headers)` call — each provider broadcasts
    // its own response headers from its own `run()`. Best-effort + non-throwing.
    setAnthropicRateLimits(response.headers)
    if (!response.body) {
      throw new Error("Anthropic API: empty response body for stream")
    }

    // Per-request recorder: commits fingerprint → msg id only on a clean
    // message_stop, so aborted / failed / interleaved attempts never leak.
    const chain = cacheDiagnosis ? new ResponseChainRecorder() : undefined
    // `stream: false` gives one JSON `Message` (title side call, compaction).
    // Change it into the same event sequence, then use the same translator.
    let frameLost = false
    const wireEvents = isJsonMessageResponse(req.stream, response.headers)
      ? asEventStream(messageToStreamEvents(await response.json<AnthropicMessageWire>()))
      : parseSse<AnthropicStreamEvent>(response.body, {
          signal: req.signal,
          stopAfter: anthropicReplyComplete,
          // `message_stop` is the last event of the reply.
          onMalformed: (frame) => {
            if (!frame.afterStop) frameLost = true
          },
        })
    for await (const ev of translateAnthropicStream(wireEvents, { frameLost: () => frameLost })) {
      chain?.observe(ev)
      // Emit `thinkingStripped` only on `message_start` (the first canonical
      // event on both SSE and JSON responses), which core reads on
      // `StreamedResponse` to latch and persist `strip`.
      yield thinkingStripped && ev.type === "message_start" ? { ...ev, thinkingStripped: true } : ev
    }
  },

  /**
   * Recommend Anthropic models for each abstract sub-agent role, picked from
   * THIS provider's own registered catalog by tier tag (never a hardcoded SKU,
   * so a model rename can't strand it). scout → Haiku, balanced → Sonnet,
   * deep → Opus, each restricted to a `production` model. A role with no
   * matching production model is omitted (the caller falls back to the lead's
   * model). Anthropic's models use adaptive thinking, so we leave `thinking`
   * unset and let effort default per the model.
   */
  recommendSubagentModels(): SubagentModelRecommendation[] {
    const byTier: Array<{ role: string; tag: string }> = [
      { role: "scout", tag: "haiku" },
      { role: "balanced", tag: "sonnet" },
      { role: "deep", tag: "opus" },
    ]
    const recs: SubagentModelRecommendation[] = []
    for (const { role, tag } of byTier) {
      const model = findModelByTags([tag, "production"])
      if (model) recs.push({ role, modelId: model.id })
    }
    return recs
  },

  /**
   * Recommend the cheap utility model for short side calls (session titles).
   * Pure: no network. Reason: Haiku is the fastest and cheapest Anthropic
   * model, and it accepts JSON-schema output. Order:
   * {@link ANTHROPIC_UTILITY_MODEL_ORDER} (Haiku 5.5, then Haiku 4.5). The
   * first model of the order that is in the local catalog wins. `undefined`
   * when none is registered (then the provider has no title profile: no title).
   * `thinkingOff`: a title call with `thinking:{mode:"off"}` sends
   * `{type:"disabled"}` on Haiku 5.5 (adaptive) and no `thinking` field on
   * Haiku 4.5 (no default thinking).
   * `effort: "low"`: a title is a short task (title SPEC §4.3 item 6).
   * `stream: "off"`: `run()` reads a non-stream JSON `Message` when the
   * request has `stream: false` (./response-message.ts), for each credential
   * type. Claude Code itself sends a non-stream Messages request with the plan
   * credential (its quota probe: `__fixtures__/quota.req-body.json` has no
   * `stream` field, `quota.req-meta.json` has `accept: application/json`).
   */
  recommendUtilityModel(): UtilityModelRecommendation | undefined {
    for (const id of ANTHROPIC_UTILITY_MODEL_ORDER) {
      const model = findModel(id)
      if (!model) continue
      return {
        modelId: model.id,
        structured: model.capabilities.structuredOutputs ? "json_schema" : "none",
        thinkingOff: true,
        effort: "low",
        stream: "off",
      }
    }
    return undefined
  },
}

/**
 * Model registrar captured at activation so the host's no-arg
 * `registerAdHocModel(modelId)` hook can synthesize an unknown Claude id. As a
 * moved plugin this always holds `ctx.models` (activation always passes a setup
 * context); it stays undefined only before `bootstrapAnthropic` has run.
 */
let capturedModels: ProviderSetupContext["models"] | undefined

/**
 * Register the Anthropic adapter + its model catalog through the host setup
 * context. Idempotent. Called once at activation via
 * `ProviderPlugin.register(ctx)`.
 *
 * Registry seam (Wave D/G): the host passes a {@link ProviderSetupContext} (the
 * `models:register` + `providers:register` capabilities). The catalog is
 * contributed through `ctx.models` and the adapter through `ctx.providers`, so
 * a repo-separated plugin never imports `registerModel` / `registerProvider`
 * from core `src/`.
 *
 * @param ctx - Host setup context carrying the model + provider registrars.
 */
export function bootstrapAnthropic(ctx: ProviderSetupContext): void {
  capturedModels = ctx.models
  registerAnthropicModels(ctx.models)
  ctx.providers?.register(anthropicAdapter)
}

/**
 * Synthesize a registry entry for a Claude id the static catalog does not know
 * (a SKU released after this build). Implements the optional
 * {@link ProviderPlugin.registerAdHocModel} hook so `--model <new-claude-id>`
 * boots with the capability + pricing profile of its closest known family
 * sibling instead of failing with "unknown model". Routes through the registrar
 * captured at activation (no-op when activation has not run yet).
 */
export function registerAnthropicAdHocModel(modelId: string): void {
  if (!capturedModels) return
  registerAnthropicAdHocModelInto(capturedModels, modelId)
}

/**
 * `ProviderPlugin` plus the `fetchAccountPlan` hook. The pinned core predates
 * that hook; the field matches the newer contract, so a host on newer core
 * reads it through `ProviderPlugin` with no cast.
 */
type AnthropicProviderPlugin = ProviderPlugin & {
  fetchAccountPlan: typeof fetchAnthropicAccountPlan
}

/** This provider packaged for the {@link ProviderPlugin} registry. */
export const anthropicProviderPlugin: AnthropicProviderPlugin = {
  id: "anthropic",
  displayName: "Anthropic",
  shortCode: "anth",
  register: bootstrapAnthropic,
  /**
   * Accept an uncataloged Claude id (a SKU newer than this build) by
   * synthesizing a family-default entry, so `--model <new-id>` boots instead
   * of hard-failing. See {@link registerAnthropicAdHocModel}.
   */
  registerAdHocModel: registerAnthropicAdHocModel,
  oauthLogin: anthropicOAuthLogin,
  /**
   * Plan-auth (OAuth) requests get the mandatory billing + Claude-Code
   * identity preamble the Anthropic server validates; api-key/custom auth
   * keeps the agent's neutral identity. See `./system-prompt.ts`.
   */
  resolveSystemPrompt: resolveAnthropicSystemPrompt,
  /**
   * Version token for dense labels: "claude-<family>-<maj>[-min]…" →
   * "maj.min" / "maj" (fable has no minor digit). Returns undefined for
   * ids outside this scheme so core's generic fallback applies.
   */
  modelVersionToken(modelId: string): string | undefined {
    const m = modelId.match(/^claude-(?:opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?/)
    if (!m) return undefined
    return m[2] !== undefined ? `${m[1]}.${m[2]}` : m[1]
  },
  /**
   * Full dense label: the family name says more than the provider tag, so
   * "claude-opus-5-5" → "opus-5.5" (not "anth-5.5"). Undefined for ids
   * outside the Claude scheme, so core keeps its default join.
   */
  modelShortLabel(modelId: string): string | undefined {
    const m = modelId.match(/^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2})(?!\d))?/)
    if (!m) return undefined
    return m[3] !== undefined ? `${m[1]}-${m[2]}.${m[3]}` : `${m[1]}-${m[2]}`
  },
  /**
   * Beta-flag taxonomy for the neutral `--list-flags` command. Returns the
   * documented catalog of protocol flags this provider can send; core renders
   * the union across providers without naming any of them.
   */
  listBetaFlags() {
    return [...ANTHROPIC_BETA_FLAGS_CATALOG]
  },
  /**
   * Live catalog via GET /v1/models?beta=true (incl. the synthesized
   * `[1m]` context-window variants). Implements the neutral
   * `ProviderPlugin.listLiveModels` hook so `--list-models`/the picker
   * never import Anthropic code. Auth kinds map 1:1 onto the legacy
   * AuthResult shape this plugin's HTTP layer still speaks.
   */
  async listLiveModels(auth) {
    // Custom-header auth has no single credential to forward to the legacy
    // HTTP layer; report "no live list" and let the registry fallback serve.
    if (auth.kind === "custom") return []
    const legacyAuth =
      auth.kind === "oauth"
        ? ({ type: "oauth", token: auth.token } as const)
        : ({ type: "api-key", token: auth.key } as const)
    const models = await listAnthropicModels(legacyAuth)
    return models.map((m) => ({
      id: m.id,
      displayName: m.display_name,
      createdAt: m.created_at?.slice(0, 10),
    }))
  },
  /**
   * Provider-neutral session metadata (5h/7d quota windows, context window,
   * model label) for the status bar. **Cache-only** — non-blocking. The
   * cold-start probe lives in {@link primeSessionInfo}. See `./session-info.ts`.
   */
  fetchSessionInfo: fetchAnthropicSessionInfo,
  /**
   * Cold-start quota cache warmup, issued fire-and-forget by the agent boot.
   * A bounded 1-token Haiku POST whose response headers populate the cache
   * AND emit `quota.headersReceived`, so the status-bar slot's first tick
   * (which is cache-only) finds fresh data without ever blocking on the
   * network. Self-deduplicating. See `./session-info.ts`.
   */
  primeSessionInfo: primeAnthropicSessionInfo,
  /**
   * Fire-and-forget `/api/claude_cli/bootstrap` probe (v2.1.154+). Overlays
   * any server-shipped `additional_model_costs` onto the registry so
   * Anthropic can ship a new model id without a CLI release. Self-gates:
   * `fetchBootstrap` returns null for non-OAuth auth, and
   * `applyBootstrapOverrides` no-ops on null. Failures are swallowed; local
   * pricing tables stay authoritative. Relocated here from `src/index.ts`
   * so the entrypoint names no provider.
   */
  onStartupProbe(ctx: ProviderStartupContext): void {
    const registrar = capturedModels
    if (!registrar) return
    const probe = (async () => {
      const resp = await fetchBootstrap({ auth: ctx.auth, modelId: ctx.modelId })
      // account_uuid for the OAuth metadata.user_id (./identity.ts).
      rememberAccountUuid(resp?.oauth_account?.account_uuid)
      applyBootstrapOverrides(resp, registrar)
    })()
      .catch(() => {
        // Tolerated: bootstrap is a UX improvement, not a correctness
        // requirement. Local pricing tables remain authoritative.
      })
      .finally(() => {
        if (pendingAccountProbe === probe) pendingAccountProbe = undefined
      })
    // The first OAuth send may briefly await it for account_uuid (awaitAccountUuid).
    pendingAccountProbe = probe
  },
  /**
   * Plan, seat, role, and usage windows for one OAuth credential, read from
   * the account endpoints. Spends no model quota. `null` for API keys. See
   * `./account-plan.ts`.
   */
  fetchAccountPlan: fetchAnthropicAccountPlan,
}

export type { ProviderAuth }
