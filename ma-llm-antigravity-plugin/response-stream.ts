/**
 * Gemini `streamGenerateContent` SSE to CanonicalEvent translator.
 *
 * Each SSE frame is one `{response:{candidates,usageMetadata}}` object (see
 * `research/2026-11-25-antigravity-plugin/notes/wire.md` 4.4). The frames of a
 * turn are a sequence of parts, not a diff: consecutive `text` parts concatenate,
 * consecutive `thought` text parts concatenate, and a `functionCall` arrives
 * whole with its arguments already parsed.
 *
 * Three shapes come from live probes
 * (`research/2026-11-25-antigravity-plugin/logs/probe-tool-loop2-20261125.log`):
 *
 * 1. `thoughtSignature` is a sibling of `functionCall` in the same part. It
 *    goes to `signatureSink` and to nothing thinking shaped: core drops the
 *    thinking blocks of every non-last assistant message, so a thinking block
 *    cannot carry the signature through a tool loop.
 * 2. An empty `text` part is a no-op. Claude opens its tool turn with one.
 * 3. The final frame carries `finishReason` and the usage counts of the whole
 *    turn, with `promptTokenCount` INCLUDING `cachedContentTokenCount`.
 *
 * @module llm/providers/antigravity/response-stream
 */

import { randomUUID } from "node:crypto"

import type {
  CanonicalEvent,
  CanonicalUsage,
  StopReason,
  StreamErrorEvent,
} from "@minimal-agent/core/plugin-api/llm/canonical-events"

import { parseGoogleError, taggedAntigravityError } from "./error-class.ts"

/** One part of the Gemini response shape. */
export interface GeminiPart {
  text?: string
  thought?: boolean
  thoughtSignature?: string
  functionCall?: { id?: string; name?: string; args?: unknown }
  functionResponse?: unknown
  inlineData?: unknown
}

/** Usage counters of a frame. */
export interface GeminiUsageMetadata {
  promptTokenCount?: number
  cachedContentTokenCount?: number
  candidatesTokenCount?: number
  thoughtsTokenCount?: number
  totalTokenCount?: number
}

/** One SSE frame of the backend. */
export interface GeminiSseFrame {
  response?: {
    candidates?: Array<{
      content?: { role?: string; parts?: GeminiPart[] }
      finishReason?: string
    }>
    /**
     * Why the server refused the prompt. The public Gemini API documents this
     * field. No real Antigravity frame with it is known, so its place in this
     * envelope is an assumption.
     */
    promptFeedback?: { blockReason?: string }
    usageMetadata?: GeminiUsageMetadata
    modelVersion?: string
    responseId?: string
  }
  traceId?: string
  error?: { code?: number; message?: string; status?: string }
}

/** Options of {@link translateAntigravityStream}. */
export interface TranslateOptions {
  /** Wire model id, for `message_start`. */
  modelId: string
  /** Mints an id when the backend sends a tool call with none. */
  mintId?: () => string
  /** Receives `(toolUseId, signature)` for each signed tool call. */
  signatureSink?: (toolUseId: string, signature: string) => void
  /**
   * True when the reader skipped a malformed frame. It can hold a call that the
   * other calls need, so a reply with a tool call then gets `lostToolData`.
   */
  frameLost?: () => boolean
}

/** Stop reasons the backend can report. */
const FINISH_REASONS: Readonly<Record<string, StopReason>> = {
  STOP: "end_turn",
  MAX_TOKENS: "max_tokens",
  SAFETY: "content_filter",
  RECITATION: "content_filter",
  BLOCKLIST: "content_filter",
  PROHIBITED_CONTENT: "content_filter",
  MALFORMED_FUNCTION_CALL: "error",
}

/** Canonical usage of a frame: input excludes the cached prompt tokens. */
function toUsage(raw: GeminiUsageMetadata | undefined): CanonicalUsage {
  const prompt = raw?.promptTokenCount ?? 0
  const cached = raw?.cachedContentTokenCount ?? 0
  const usage: CanonicalUsage = {
    inputTokens: Math.max(0, prompt - cached),
    outputTokens: raw?.candidatesTokenCount ?? 0,
  }
  if (cached > 0) usage.cacheReadTokens = cached
  if ((raw?.thoughtsTokenCount ?? 0) > 0) usage.reasoningTokens = raw?.thoughtsTokenCount
  return usage
}

/** A block or finish reason that is an enum value to show, never a free text or the enum default. */
function reasonToShow(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^[A-Z][A-Z_]{0,39}$/.test(value)) return undefined
  return value.endsWith("_UNSPECIFIED") ? undefined : value
}

/**
 * The error of a stream that ended with no finish reason. Core keeps the text
 * and the complete tool calls that arrived, or sends the request again.
 */
function closedStreamError(cause: Error): StreamErrorEvent {
  return {
    type: "stream_error",
    retryable: true,
    category: "api",
    upstreamType: "stream_closed_without_terminal",
    cause,
  }
}

/**
 * The error of a reply that has frames and no candidate. With a block reason
 * it is permanent. With none, the same request can give the same reply again,
 * so the error has a provider code and core limits the retries. At that limit
 * core replaces the message in its `error` event, but keeps the hint.
 */
function noCandidateError(blockReason: string | undefined): StreamErrorEvent {
  if (blockReason !== undefined) {
    const cause = new Error(`The Antigravity server blocked the prompt (${blockReason})`)
    const code = "prompt_blocked"
    Object.assign(cause, { code, errorClass: "permanent" })
    return { type: "stream_error", retryable: false, category: "api", upstreamType: code, cause }
  }
  const cause = new Error(
    "The Antigravity server answered with no content, possibly a blocked prompt",
  )
  const hint =
    "The server sent no content. It possibly blocked the prompt: change the prompt, or try again."
  const code = "no_candidate"
  return closedStreamError(Object.assign(cause, { code, unknownProviderCode: code, hint }))
}

/**
 * The error of a reply with thoughts, no answer and no finish reason. The same
 * request can give the same reply again, and each try is billed, so the error
 * has a provider code and core limits the retries. A connection that breaks
 * with a RST, or with a FIN in a chunked body, throws in the reader and does
 * not come here: its retries have no limit. A clean FIN on an HTTP/1.1 body
 * with no length and no chunked framing looks the same as a normal server
 * end, so after a thought it comes here and gets the limit.
 */
function noAnswerError(): StreamErrorEvent {
  const cause = new Error("Antigravity stream closed without a finish reason")
  const hint = "The server sent only thoughts and no answer. Try again, or change the prompt."
  const code = "no_answer"
  return closedStreamError(Object.assign(cause, { code, unknownProviderCode: code, hint }))
}

/**
 * The error of a reply with no answer that ended with a finish reason that is
 * not a normal end, for example `MALFORMED_FUNCTION_CALL`. The provider code
 * has the reason, and core limits the retries. The stream did end, so this is
 * not a closed stream: core must not continue from a blank text.
 */
function finishReasonError(finish: string): StreamErrorEvent {
  const reason = reasonToShow(finish) ?? "unknown"
  const code = `finish_reason_${reason.toLowerCase()}`
  const cause = Object.assign(
    new Error(`The Antigravity server ended the reply with no answer (${reason})`),
    {
      code,
      unknownProviderCode: code,
      errorClass: "transient",
      hint: `The server ended the reply with no answer. Finish reason: ${reason}. Try again, or change the prompt.`,
    },
  )
  return { type: "stream_error", retryable: true, category: "api", upstreamType: code, cause }
}

/** A tool call the frame stream emitted, for the stop reason. */
interface ToolCall {
  id: string
  name: string
}

/**
 * Translate a Gemini SSE frame stream into canonical events.
 *
 * The translator keeps the open block index, so a frame may carry a text part,
 * a thought part and a tool call in one message. A block opens on the first
 * frame that carries it and closes when a different kind arrives or the turn
 * ends.
 *
 * @param frames - Parsed JSON objects of the SSE `data:` lines.
 * @param opts - Model id, id minter and signature sink.
 * @yields Canonical events of one assistant message, ending with
 *   `message_delta` and `message_stop`, or with `stream_error` when the
 *   stream had no finish reason, or had no answer and an abnormal one.
 */
export async function* translateAntigravityStream(
  frames: AsyncIterable<GeminiSseFrame>,
  opts: TranslateOptions,
): AsyncIterable<CanonicalEvent> {
  let started = false
  let index = 0
  let openText: number | null = null
  let openThinking: number | null = null
  const toolCalls: ToolCall[] = []
  let stopReason: StopReason | null = null
  let usage: CanonicalUsage = { inputTokens: 0, outputTokens: 0 }
  let sawFrame = false
  let sawCandidate = false
  /** True after a tool call, or a text that is not blank. A thought is not an answer. */
  let sawAnswer = false
  /** The last finish reason, when it is not a normal end. */
  let abnormalEnd: string | undefined
  let sawUsage = false
  let blockReason: string | undefined
  let minted = 0
  // A random stream tag keeps a fallback id unique across turns, so two turns
  // never share a key in the signature cache.
  const streamTag = randomUUID().replace(/-/g, "").slice(0, 12)

  const closeBlocks = function* (): Generator<CanonicalEvent> {
    if (openThinking !== null) {
      yield { type: "thinking_stop", index: openThinking }
      openThinking = null
    }
    if (openText !== null) {
      yield { type: "text_stop", index: openText }
      openText = null
    }
  }

  for await (const frame of frames) {
    if (frame.error) {
      // A frame with no number still names a quota by its gRPC status. Map it
      // to 429, so the host keeps the quota reset and does not use the 5xx path.
      const quotaName = /RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED/.test(frame.error.status ?? "")
      const status = frame.error.code ?? (quotaName ? 429 : 500)
      throw taggedAntigravityError(status, JSON.stringify(frame.error), null)
    }
    sawFrame = true
    const response = frame.response
    if (!response) continue

    if (!started) {
      started = true
      const messageId = response.responseId ?? `antigravity-${Date.now()}`
      yield { type: "message_start", messageId, modelId: opts.modelId, initialUsage: usage }
    }
    if (response.usageMetadata) {
      usage = toUsage(response.usageMetadata)
      sawUsage = true
    }

    const candidate = response.candidates?.[0]
    blockReason ??= reasonToShow(response.promptFeedback?.blockReason)
    for (const part of candidate?.content?.parts ?? []) {
      if (part.functionCall) {
        sawCandidate = true
        sawAnswer = true
        for (const event of closeBlocks()) yield event
        const name = part.functionCall.name ?? "tool"
        const id =
          part.functionCall.id ?? opts.mintId?.() ?? `antigravity_tool_${streamTag}_${minted++}`
        const input = part.functionCall.args ?? {}
        const toolIndex = index++
        yield { type: "tool_use_start", index: toolIndex, id, name }
        yield { type: "tool_use_input_delta", index: toolIndex, partialJson: JSON.stringify(input) }
        const inputSource = part.functionCall.args == null ? "default" : "final"
        yield { type: "tool_use_stop", index: toolIndex, input, inputSource }
        if (part.thoughtSignature) opts.signatureSink?.(id, part.thoughtSignature)
        toolCalls.push({ id, name })
        continue
      }
      if (typeof part.text !== "string") continue
      if (part.text.length === 0) continue
      sawCandidate = true

      if (part.thought) {
        if (openText !== null) {
          yield { type: "text_stop", index: openText }
          openText = null
        }
        if (openThinking === null) {
          openThinking = index++
          yield { type: "thinking_start", index: openThinking }
        }
        yield { type: "thinking_delta", index: openThinking, text: part.text }
        continue
      }

      if (part.text.trim().length > 0) sawAnswer = true
      if (openThinking !== null) {
        yield { type: "thinking_stop", index: openThinking }
        openThinking = null
      }
      if (openText === null) {
        openText = index++
        yield { type: "text_start", index: openText }
      }
      yield { type: "text_delta", index: openText, text: part.text }
    }

    // The default value of the enum is not an end, as in `geminiReplyComplete`.
    const reason = candidate?.finishReason
    const finish = reason === "FINISH_REASON_UNSPECIFIED" ? undefined : reason
    // A candidate with no call, no text and no end says nothing: it is not an
    // answer. A part with only a signature is also not an answer.
    if (finish) {
      sawCandidate = true
      const known = FINISH_REASONS[finish]
      abnormalEnd = known === undefined || known === "error" ? finish : undefined
      stopReason = known ?? "end_turn"
      if (stopReason === "end_turn" && toolCalls.length > 0) stopReason = "tool_use"
    }
  }

  for (const event of closeBlocks()) yield event
  // Lost data comes first: core must not run the calls of a damaged batch.
  const lost = toolCalls.length > 0 && opts.frameLost?.() === true
  if (abnormalEnd !== undefined && !sawAnswer) {
    // Core ends the turn as "completed" for each end with no tool call.
    if (sawUsage) yield { type: "message_delta", stopReason: null, usage }
    yield finishReasonError(abnormalEnd)
    return
  }
  if (stopReason === null) {
    if (!lost) {
      // The tokens are billed. A null reason and no `message_stop`: not complete.
      if (sawUsage) yield { type: "message_delta", stopReason: null, usage }
      if (sawFrame && !sawCandidate) yield noCandidateError(blockReason)
      else if (sawCandidate && !sawAnswer) yield noAnswerError()
      else yield closedStreamError(new Error("Antigravity stream closed without a finish reason"))
      return
    }
    stopReason = "tool_use"
  }
  yield { type: "message_delta", stopReason, ...(lost ? { lostToolData: true } : {}), usage }
  yield { type: "message_stop" }
}

/** One Markdown code fence (three backticks, an optional `json` tag) around the whole text. */
const WHOLE_FENCE = /^\s*```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```\s*$/u

/**
 * Remove one code fence around the whole reply of a JSON schema call.
 *
 * Gemini can wrap a schema reply in a fence even with `responseMimeType`
 * set (live reply on 2026-11-27). gemini-cli also strips it before it parses
 * (`packages/core/src/core/baseLlmClient.ts` `generateJson`,
 * https://github.com/google-gemini/gemini-cli). A text with no fence, or
 * with a fence inside other text, does not change.
 */
export function stripJsonFence(text: string): string {
  const m = WHOLE_FENCE.exec(text)
  return m ? (m[1] ?? "").trim() : text
}

/**
 * The error of a JSON schema reply that was cut after text. The provider code
 * makes core send the full request again, a limited number of times.
 */
function cutJsonError(): StreamErrorEvent {
  const cause = new Error("The JSON reply was cut before its end")
  const hint = "The server did not send the full JSON reply. Try again, or ask for a shorter reply."
  const code = "json_reply_cut"
  return closedStreamError(Object.assign(cause, { code, unknownProviderCode: code, hint }))
}

/**
 * The events of a JSON schema call: the text of the turn goes out as one
 * text block with the fence removed ({@link stripJsonFence}). Thinking and
 * tool events pass through. The text block opens at the index of the first
 * text event, and closes before `message_delta`.
 *
 * The text of a reply that is cut, or that lost a tool call, is dropped with no
 * text block. With a text block, core asks the model to continue, and the end
 * of a JSON can then look like a complete reply. See {@link cutJsonError}.
 */
export async function* unfenceJsonText(
  events: AsyncIterable<CanonicalEvent>,
): AsyncIterable<CanonicalEvent> {
  let textIndex: number | null = null
  let text = ""
  for await (const ev of events) {
    if (ev.type === "text_start") {
      if (textIndex === null) textIndex = ev.index
      continue
    }
    if (ev.type === "text_delta") {
      text += ev.text
      continue
    }
    if (ev.type === "text_stop") continue
    if (ev.type === "stream_error" && textIndex !== null) {
      // An error with a finish reason is not a cut: keep its reason.
      yield ev.upstreamType === "stream_closed_without_terminal" ? cutJsonError() : ev
      continue
    }
    const dropped =
      ev.type === "message_delta" &&
      (ev.stopReason === null || (ev.lostToolData === true && ev.stopReason === "tool_use"))
    if (ev.type === "message_delta" && !dropped && textIndex !== null) {
      yield { type: "text_start", index: textIndex }
      yield { type: "text_delta", index: textIndex, text: stripJsonFence(text) }
      yield { type: "text_stop", index: textIndex }
      textIndex = null
    }
    yield ev
  }
}

/** Parse a non-2xx body into a tagged error, for the adapter's fetch path. */
export function antigravityHttpError(
  status: number,
  body: string,
  headers?: { get(name: string): string | null } | null,
): Error {
  void parseGoogleError(body)
  return taggedAntigravityError(status, body, headers)
}
