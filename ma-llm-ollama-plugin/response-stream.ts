/**
 * Ollama native /api/chat NDJSON stream to CanonicalEvent translator.
 *
 * Ollama streams newline-delimited JSON (NDJSON), one object per line, NOT
 * SSE. Each object is an {@link OllamaChatChunk}:
 *
 * ```json
 * {"model":"deepseek-v4-flash","created_at":"...",
 *  "message":{"role":"assistant","content":"Hel","thinking":"..."},"done":false}
 * ```
 *
 * The terminal object carries `done:true`, a `done_reason`, and usage counters:
 *
 * ```json
 * {"model":"...","message":{"role":"assistant","content":""},
 *  "done":true,"done_reason":"stop",
 *  "prompt_eval_count":26,"eval_count":298}
 * ```
 *
 * Tool calls arrive whole (not streamed as partial JSON) on a chunk's
 * `message.tool_calls[]`, each `{function:{name, arguments:{...}}}`. Ollama's
 * native protocol assigns NO id to a tool call, so this translator mints a
 * clean, monotonic one (see the id contract note at the tool-call site).
 *
 * This module owns both the NDJSON line parser ({@link parseNdjson}) and the
 * canonical translation. It shares no code with the SSE-based providers.
 *
 * @module llm/providers/ollama/response-stream
 */

import type {
  CanonicalEvent,
  CanonicalUsage,
  StopReason,
  StreamErrorEvent,
} from "@minimal-agent/core/plugin-api/llm/canonical-events"
import { JsonBodyDetector } from "@minimal-agent/core/plugin-api/utils/sse-parser"

type ToolUseStop = Extract<CanonicalEvent, { type: "tool_use_stop" }>

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

export interface OllamaToolCallWire {
  function?: {
    name?: string
    arguments?: Record<string, unknown> | string
  }
}

export interface OllamaChatChunk {
  model?: string
  created_at?: string
  message?: {
    role?: string
    content?: string
    thinking?: string
    tool_calls?: OllamaToolCallWire[]
  }
  done?: boolean
  done_reason?: string
  /** Input token count (final chunk). */
  prompt_eval_count?: number
  /** Output token count (final chunk). */
  eval_count?: number
  /** Top-level error string (Ollama reports errors inline on a 200 stream). */
  error?: string
}

// ---------------------------------------------------------------------------
// NDJSON parser
// ---------------------------------------------------------------------------

/** Options for {@link parseNdjson}. */
export interface ParseNdjsonOptions<T> {
  /**
   * True at the line that completes the reply (for Ollama, `done: true`). The
   * parser yields it, waits a short time for a clean end of the body, so that
   * the connection can be used again, and cancels the wire. A server that keeps
   * the socket open after `done: true` would otherwise hold the turn until the
   * stream watchdog fires and the request is sent again (todo 005 review B).
   */
  stopAfter?: (chunk: T) => boolean
  /**
   * The abort signal of the request. An abort can show as a clean end of the
   * body. With the signal, the parser throws the abort reason in that case.
   */
  signal?: AbortSignal
  /** Called for each line that is not valid JSON. It can hold a tool call. */
  onMalformed?: () => void
  /** Called at the end of a body that was one answer as JSON on many lines. */
  onJsonBody?: () => void
}

/** Options for {@link translateOllamaStream}. */
export interface TranslateOllamaOptions {
  /** True when the parser skipped a malformed line. Then no tool call of the reply runs. */
  frameLost?: () => boolean
  /** True when the body was one JSON answer on many lines and not a stream. */
  jsonBody?: () => boolean
}

/** The wait for a clean end of the body after the final line. */
const EOF_WAIT_MS = 50

/** Read to the end of the body for at most {@link EOF_WAIT_MS}. True at a clean end. */
async function drain(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<boolean> {
  const end = Date.now() + EOF_WAIT_MS
  const timer = AbortSignal.timeout(EOF_WAIT_MS)
  const limit = new Promise<undefined>((resolve) => {
    timer.addEventListener("abort", () => resolve(undefined), { once: true })
  })
  try {
    while (Date.now() < end) {
      const result = await Promise.race([reader.read(), limit])
      if (result === undefined) return false
      if (result.done) return true
    }
  } catch {
    // The reply is complete, so a lost socket is only its end.
  }
  return false
}

/**
 * Yield each JSON object from a newline-delimited-JSON
 * `ReadableStream<Uint8Array>`. Line-buffered: accumulates bytes until a
 * newline, parses the complete line. Tolerates partial chunks (one JSON object
 * split across TCP segments) and a trailing object with no final newline.
 *
 * @typeParam T - Shape of each parsed line object.
 * @param body - The response body.
 * @param opts - Optional stop condition, see {@link ParseNdjsonOptions}.
 */
export async function* parseNdjson<T>(
  body: ReadableStream<Uint8Array>,
  opts: ParseNdjsonOptions<T> = {},
): AsyncIterable<T> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  const MAX_BUFFER_LENGTH = 5 * 1024 * 1024 // 5MB guard against a runaway line
  let eof = false
  let complete = false
  let parsed = false
  const json = new JsonBodyDetector()

  const emit = function* (line: string, onMalformed = opts.onMalformed): Generator<T> {
    if (!parsed) json.line(line)
    const trimmed = line.trim()
    if (!trimmed) return
    let value: T
    try {
      value = JSON.parse(trimmed) as T
    } catch {
      onMalformed?.()
      return
    }
    parsed = true
    yield value
  }

  /** True when the buffer holds the final line, still without its newline. */
  const bufferCompletes = (): boolean => {
    for (const chunk of emit(buffer, () => {})) return opts.stopAfter?.(chunk) === true
    return false
  }

  try {
    while (true) {
      let result: { done: boolean; value?: Uint8Array }
      try {
        result = await reader.read()
      } catch (err) {
        // After a complete reply, a lost socket is only its end. An error here
        // would send the request again.
        if (opts.signal?.aborted || !bufferCompletes()) throw err
        break
      }
      const { done, value } = result
      if (done) {
        eof = true
        if (opts.signal?.aborted) throw opts.signal.reason
        break
      }
      buffer += decoder.decode(value, { stream: true })
      if (buffer.length > MAX_BUFFER_LENGTH) {
        throw new Error(`stream_error: NDJSON line exceeded ${MAX_BUFFER_LENGTH} bytes`)
      }
      let newlineIndex: number
      while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)
        for (const chunk of emit(line)) {
          yield chunk
          if (opts.stopAfter?.(chunk)) {
            complete = true
            break
          }
        }
        if (complete) break
      }
      if (complete) break
    }
    if (!complete) {
      // Flush any trailing object with no terminating newline.
      buffer += decoder.decode()
      for (const chunk of emit(buffer)) {
        yield chunk
        if (opts.stopAfter?.(chunk)) {
          complete = true
          break
        }
      }
    }
    // Only a clear answer counts. An error, or JSON in a shape that is not known
    // here, can be a rate limit, so it stays an empty reply with no retry limit.
    const body = parsed ? undefined : (json.end()?.jsonBody as OllamaChatChunk | undefined)
    if (!body?.error && (body?.done === true || messageOf(body))) opts.onJsonBody?.()
    if (complete && !eof) {
      eof = await drain(reader)
      if (opts.signal?.aborted) throw opts.signal.reason
    }
  } finally {
    // Start the cancel while the reader is attached; release the lock when it
    // settles (never wait without a limit for a source whose cancel hangs).
    if (!eof) {
      let pending: Promise<void> | undefined
      try {
        pending = reader.cancel()
      } catch {
        reader.releaseLock()
        pending = undefined
      }
      void pending
        ?.catch(() => {})
        .then(() => {
          try {
            reader.releaseLock()
          } catch {
            // Already released.
          }
        })
      if (pending === undefined) reader.releaseLock()
    } else {
      reader.releaseLock()
    }
  }
}

// ---------------------------------------------------------------------------
// Translator
// ---------------------------------------------------------------------------

/**
 * Translate a stream of Ollama chat chunks into canonical events.
 *
 * Maintains:
 * - A synthesized `message_start` on the first chunk (Ollama sends no explicit
 *   start; a `msg_<n>` id is minted).
 * - One thinking block for `message.thinking` deltas and one text block for
 *   `message.content` deltas. Ollama interleaves them; thinking always precedes
 *   content for a given turn, so the thinking block closes when content begins.
 * - Tool calls: each `message.tool_calls[]` entry opens + immediately closes a
 *   `tool_use` block (arguments arrive whole, so a single
 *   `tool_use_input_delta` carries the full JSON).
 * - `done:true` to a final `message_delta` with stop reason + usage, then
 *   `message_stop`.
 * - A stream with no `done:true` to {@link cutStreamError}: it is incomplete, also
 *   with HTTP 200 (https://docs.ollama.com/api/errors).
 * - A lost line in a reply with a tool call to `lostToolData`: no call runs.
 * - An inline `error` string to a retryable-classified `stream_error`.
 *
 * @yields Canonical events translated from each Ollama chunk.
 */
export async function* translateOllamaStream(
  chunks: AsyncIterable<OllamaChatChunk>,
  opts: TranslateOllamaOptions = {},
): AsyncIterable<CanonicalEvent> {
  let started = false
  let textIndex: number | null = null
  let thinkingIndex: number | null = null
  let nextBlockIndex = 0
  let stopReason: StopReason | null = null
  let usage: CanonicalUsage = { inputTokens: 0, outputTokens: 0 }
  let sawToolCall = false
  /** True after output tokens, or a message field with a value, also one not known here. */
  let answered = false
  let ended = false
  const loss = () => (sawToolCall && opts.frameLost?.() ? { lostToolData: true } : {})
  // Monotonic counter for minting clean, regex-safe tool-call ids. Spans the
  // whole stream so multiple tool calls across chunks never collide.
  let toolCallSeq = 0

  for await (const chunk of chunks) {
    // The parser can still wait for the end of the body. Nothing follows `done`.
    if (ended) continue
    if (chunk.error) {
      yield {
        type: "stream_error",
        retryable: true,
        category: "api",
        upstreamType: "ollama_error",
        cause: new Error(chunk.error),
      }
      return
    }

    if (!started) {
      started = true
      yield {
        type: "message_start",
        messageId: `msg_${toolCallSeq}_${chunk.eval_count ?? 0}`,
        modelId: chunk.model ?? "ollama",
        initialUsage: usage,
      }
    }

    const msg = messageOf(chunk)
    const values = Object.values({ ...msg, role: undefined })
    answered ||=
      (chunk.eval_count ?? 0) > 0 || values.some((v) => (Array.isArray(v) ? v.length : v))
    if (msg) {
      // Thinking trace.
      if (typeof msg.thinking === "string" && msg.thinking.length > 0) {
        if (thinkingIndex === null) {
          thinkingIndex = nextBlockIndex++
          yield { type: "thinking_start", index: thinkingIndex }
        }
        yield { type: "thinking_delta", index: thinkingIndex, text: msg.thinking }
      }

      // Visible content. Close any open thinking block first.
      if (typeof msg.content === "string" && msg.content.length > 0) {
        if (thinkingIndex !== null) {
          yield { type: "thinking_stop", index: thinkingIndex }
          thinkingIndex = null
        }
        if (textIndex === null) {
          textIndex = nextBlockIndex++
          yield { type: "text_start", index: textIndex }
        }
        yield { type: "text_delta", index: textIndex, text: msg.content }
      }

      // Tool calls (whole, not streamed in fragments).
      if (msg.tool_calls && msg.tool_calls.length > 0) {
        if (thinkingIndex !== null) {
          yield { type: "thinking_stop", index: thinkingIndex }
          thinkingIndex = null
        }
        sawToolCall = true
        for (const tc of msg.tool_calls) {
          const blockIdx = nextBlockIndex++
          const name = tc.function?.name ?? "unknown"
          // Ollama assigns NO id to a tool call, so mint a monotonic one. It
          // MUST satisfy the host's tool_use-id contract (a 1-64 char string of
          // letters, digits, underscore, and dash). A plain call_<n> counter
          // does; an earlier created_at-based id embedded ISO colons and dots
          // and overran 64 chars, which the agent rejected as "Invalid
          // tool_use id or name".
          const id = `call_${toolCallSeq++}`
          const { json, ...stop } = readArgs(tc.function?.arguments)
          yield { type: "tool_use_start", index: blockIdx, id, name }
          yield { type: "tool_use_input_delta", index: blockIdx, partialJson: json }
          yield { type: "tool_use_stop", index: blockIdx, ...stop }
        }
      }
    }

    if (chunk.done) {
      // Tool calls in the turn override the natural stop reason: the agent
      // loop must see `tool_use` to dispatch the calls. The output limit stays:
      // it can cut a call, and the loop still runs a batch that is complete.
      stopReason = mapDoneReason(chunk.done_reason)
      if (sawToolCall && stopReason !== "max_tokens") stopReason = "tool_use"
      usage = mapUsage(chunk)
      if (thinkingIndex !== null) {
        yield { type: "thinking_stop", index: thinkingIndex }
        thinkingIndex = null
      }
      if (textIndex !== null) {
        yield { type: "text_stop", index: textIndex }
        textIndex = null
      }
      ended = true
      // An unknown `done_reason`: the text is complete enough for a summary.
      const use = stopReason === "error" ? { partialTextFor: "request" as const } : {}
      yield { type: "message_delta", stopReason, ...use, ...loss(), usage }
      yield { type: "message_stop" }
    }
  }
  if (ended) return

  // The stream ended with no `done:true`.
  if (thinkingIndex !== null) yield { type: "thinking_stop", index: thinkingIndex }
  if (textIndex !== null) yield { type: "text_stop", index: textIndex }

  const lost = loss()
  if (!lost.lostToolData) {
    const error = cutStreamError(answered || opts.jsonBody?.() === true)
    // A side call sends no tools, so its text is usable, also after a call.
    yield sawToolCall ? { ...error, partialTextFor: "request" } : error
    return
  }
  // Lost data comes first: core must not run the calls of a damaged batch.
  yield { type: "message_delta", stopReason, ...lost, usage }
  yield { type: "message_stop" }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * The error of a stream that ended with no `done:true`. Core keeps partial text
 * and continues, and runs complete tool calls one time. With only a thought or
 * output tokens it sends the request again. The same request can end the same way, so the error
 * has a provider code and core limits these retries.
 *
 * With no content at all (`answered` is false), the reply looks the same as a
 * server that restarts. It is then a connection fault with no provider code:
 * core retries with no limit, and the wait grows from 2 s. `retryDetail` makes
 * the retry status name the cause.
 */
function cutStreamError(answered: boolean): StreamErrorEvent {
  const empty = "The server sent an empty reply"
  const cause = new Error(
    answered ? "The Ollama stream ended before the reply was complete (no done: true)." : empty,
  )
  const code = "no_answer"
  const hint = answered
    ? "The server sent no answer. Try again, or change the prompt."
    : `${empty}. If this continues, check the URL and the server.`
  return {
    type: "stream_error",
    retryable: true,
    category: "api",
    upstreamType: "stream_closed_without_terminal",
    cause: Object.assign(
      cause,
      { hint },
      answered ? { code, unknownProviderCode: code } : { retryDetail: "empty_reply" },
    ),
  }
}

/** The message of an answer. An error can have a text or a list in this field. */
function messageOf(chunk: OllamaChatChunk | undefined): OllamaChatChunk["message"] {
  const message = chunk?.message
  return message && typeof message === "object" && !Array.isArray(message) ? message : undefined
}

/**
 * The argument text of a call, and the fields of its stop event. The server
 * sends the arguments whole, so an object is the final input. No arguments,
 * `null` and a blank string are the default `{}`. Other arguments stay as
 * they are with no input: core then refuses the call, and it does not run
 * with `{}`.
 */
function readArgs(args: unknown): { json: string } & Pick<ToolUseStop, "input" | "inputSource"> {
  const json = typeof args === "string" ? args : JSON.stringify(args ?? "")
  if (args === undefined || args === null || json.trim() === "") {
    return { json: "{}", input: {}, inputSource: "default" }
  }
  try {
    const parsed: unknown = JSON.parse(json)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { json, input: parsed, inputSource: "final" }
    }
  } catch {
    // Not JSON: no input.
  }
  return { json }
}

function mapUsage(chunk: OllamaChatChunk): CanonicalUsage {
  return {
    inputTokens: chunk.prompt_eval_count ?? 0,
    outputTokens: chunk.eval_count ?? 0,
  }
}

/**
 * Map Ollama's `done_reason` onto a canonical stop reason. Ollama uses `"stop"`
 * (natural end) and `"length"` (hit num_predict); tool calls flip the stop
 * reason to `tool_use` at the call site. A reply that only loads or unloads the
 * model has `"load"` or `"unload"`. An unknown value is `error`.
 */
function mapDoneReason(reason: string | undefined): StopReason {
  switch (reason) {
    case "length":
      return "max_tokens"
    default:
      return ["stop", "load", "unload", "", undefined].includes(reason) ? "end_turn" : "error"
  }
}
