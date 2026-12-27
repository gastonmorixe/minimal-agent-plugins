/**
 * OpenAI Responses API SSE → CanonicalEvent translator.
 *
 * The Responses API streams a typed event union (not the
 * delta-merging shape Chat Completions uses). Each event has a
 * `type` discriminator like `"response.created"`,
 * `"response.output_text.delta"`, `"response.completed"`.
 *
 * Reference: https://platform.openai.com/docs/api-reference/responses-streaming
 *
 * We track:
 * - `response.created` → `MessageStartEvent`
 * - `response.content_part.added type:"output_text"` → `TextStartEvent`
 * - `response.output_text.delta` → `TextDeltaEvent`
 * - `response.output_text.done` (preferred) or `response.content_part.done` →
 *   one `TextStopEvent` (first wins; the other is ignored)
 * - `response.output_item.added type:"reasoning"` (or first
 *   `response.reasoning_summary_text.delta`) → `ThinkingStartEvent`
 * - `response.reasoning_summary_text.delta` → `ThinkingDeltaEvent`
 * - `response.reasoning_summary_text.done` → `ThinkingStopEvent`
 * - `response.output_item.added type:"function_call"` → `ToolUseStartEvent`
 * - `response.function_call_arguments.delta` → `ToolUseInputDeltaEvent`
 *   (a strict call holds it back, and a tool-argument guard reads it: a
 *   runaway ends the stream with a `tool_args_runaway` `StreamErrorEvent`)
 * - `response.function_call_arguments.done` → one `ToolUseInputDeltaEvent`
 *   with the full arguments, only when no delta came for that call
 * - `response.output_item.done type:"function_call"` → `ToolUseStopEvent`
 *   with the parsed input
 * - `response.refusal.delta` → `RefusalDeltaEvent`
 * - `response.completed` → `MessageDeltaEvent` + `MessageStopEvent`
 * - `response.failed` / `response.incomplete` → `MessageDeltaEvent` (error)
 * - `error` → `StreamErrorEvent`
 *
 * @module llm/providers/openai/responses/response-stream
 */

import type {
  CanonicalEvent,
  CanonicalUsage,
  StopReason,
} from "@minimal-agent/core/plugin-api/llm/canonical-events"
import { classifyUpstreamError, tagUpstreamError } from "@minimal-agent/core/plugin-api/llm/errors"
import {
  createToolArgGuard,
  type GuardTrip,
  TOOL_ARGS_RUNAWAY_TAG,
  type ToolArgScanner,
  toolArgLimitsFor,
  toolArgsRunawayError,
} from "@minimal-agent/core/plugin-api/llm/tool-arg-guard"

import { dropOptionalNulls } from "./strict-tools.ts"

// ---------------------------------------------------------------------------
// Wire types (subset we consume)
// ---------------------------------------------------------------------------

export interface OpenAIResponsesEventBase {
  type: string
}

interface ResponseCreated extends OpenAIResponsesEventBase {
  type: "response.created" | "response.in_progress"
  response: {
    id: string
    model: string
    status?: string
    usage?: OpenAIResponsesUsage
  }
}

interface OutputItemAdded extends OpenAIResponsesEventBase {
  type: "response.output_item.added"
  output_index: number
  item: {
    type: "message" | "function_call" | "reasoning"
    status?: string
    id?: string
    role?: string
    call_id?: string
    name?: string
    arguments?: string
  }
}

interface OutputItemDone extends OpenAIResponsesEventBase {
  type: "response.output_item.done"
  output_index: number
  item: OutputItemAdded["item"]
}

interface ContentPartAdded extends OpenAIResponsesEventBase {
  type: "response.content_part.added"
  output_index: number
  content_index: number
  item_id: string
  part: { type: "output_text" | "refusal" | (string & {}); text?: string }
}

interface ContentPartDone extends OpenAIResponsesEventBase {
  type: "response.content_part.done"
  output_index: number
  content_index: number
  item_id: string
  part: { type: string; text?: string }
}

interface OutputTextDelta extends OpenAIResponsesEventBase {
  type: "response.output_text.delta"
  output_index: number
  content_index: number
  item_id: string
  delta: string
}

interface OutputTextDone extends OpenAIResponsesEventBase {
  type: "response.output_text.done"
  output_index: number
  content_index: number
  item_id: string
  text: string
}

interface RefusalDelta extends OpenAIResponsesEventBase {
  type: "response.refusal.delta"
  output_index: number
  content_index: number
  item_id: string
  delta: string
}

interface FunctionCallArgumentsDelta extends OpenAIResponsesEventBase {
  type: "response.function_call_arguments.delta"
  output_index: number
  item_id: string
  delta: string
}

interface FunctionCallArgumentsDone extends OpenAIResponsesEventBase {
  type: "response.function_call_arguments.done"
  output_index: number
  item_id: string
  arguments: string
}

interface ReasoningSummaryTextDelta extends OpenAIResponsesEventBase {
  type: "response.reasoning_summary_text.delta"
  output_index: number
  summary_index: number
  item_id: string
  delta: string
}

interface ReasoningSummaryTextDone extends OpenAIResponsesEventBase {
  type: "response.reasoning_summary_text.done"
  output_index: number
  summary_index: number
  item_id: string
  text: string
}

interface ResponseCompleted extends OpenAIResponsesEventBase {
  type: "response.completed"
  response: {
    id: string
    status: "completed"
    usage?: OpenAIResponsesUsage
  }
}

interface ResponseFailed extends OpenAIResponsesEventBase {
  type: "response.failed"
  response: { id: string; status: "failed"; error?: { code?: string; message?: string } }
}

interface ResponseIncomplete extends OpenAIResponsesEventBase {
  type: "response.incomplete"
  response: {
    id: string
    status: "incomplete"
    incomplete_details?: { reason?: string }
    usage?: OpenAIResponsesUsage
  }
}

interface ErrorEvent extends OpenAIResponsesEventBase {
  type: "error"
  // The documented Responses event is flat. Codex also uses a nested error.
  code?: string | null
  message?: string
  error?: { code?: string | null; message?: string }
}

export type OpenAIResponsesEvent =
  | ResponseCreated
  | OutputItemAdded
  | OutputItemDone
  | ContentPartAdded
  | ContentPartDone
  | OutputTextDelta
  | OutputTextDone
  | RefusalDelta
  | FunctionCallArgumentsDelta
  | FunctionCallArgumentsDone
  | ReasoningSummaryTextDelta
  | ReasoningSummaryTextDone
  | ResponseCompleted
  | ResponseFailed
  | ResponseIncomplete
  | ErrorEvent
  | OpenAIResponsesEventBase // catch-all for future event types

interface OpenAIResponsesUsage {
  input_tokens?: number
  input_tokens_details?: { cached_tokens?: number }
  output_tokens?: number
  output_tokens_details?: { reasoning_tokens?: number }
  total_tokens?: number
}

// ---------------------------------------------------------------------------
// Translator
// ---------------------------------------------------------------------------

/**
 * Yield canonical events from a stream of Responses API events.
 *
 * Block-index assignment: we mint a fresh sequential index for each
 * (output_index, content_index | summary_index) tuple so the canonical
 * consumer's "one open block at a time" assumption holds across the
 * interleaved reasoning/message/function-call items.
 *
 * @yields Canonical events translated from each Responses API event.
 */
export async function* translateOpenAIResponsesStream(
  events: AsyncIterable<OpenAIResponsesEvent>,
  /**
   * Original schema of each tool sent as strict, by tool name. The model sends
   * `null` for each optional property it does not use; the final input of the
   * call drops those nulls (see `strict-tools.ts`).
   */
  strictSchemas: ReadonlyMap<string, unknown> = new Map(),
): AsyncIterable<CanonicalEvent> {
  /** Tool name of each open function-call block, by its key. */
  const functionNames = new Map<string, string>()
  /**
   * Argument text by call, for providers that omit it on `output_item.done`.
   * Only strict calls hold back deltas until the optional nulls are removed.
   */
  const collectedArgs = new Map<string, string>()
  /**
   * One tool-argument guard per open STRICT call, by its key. The core
   * assembler guards each delta it gets, but a strict call sends no delta
   * until `output_item.done`. A runaway that never ends never reaches it.
   * The guard takes the per-tool limits of core, so `Write` and `Edit` get
   * the same byte cap here as in the assembler.
   */
  const strictGuards = new Map<string, ToolArgScanner>()
  const strictGuard = (key: string): ToolArgScanner => {
    let guard = strictGuards.get(key)
    if (!guard) {
      const tool = functionNames.get(key) ?? "unknown"
      guard = createToolArgGuard({ tool, ...toolArgLimitsFor(tool) })
      strictGuards.set(key, guard)
    }
    return guard
  }
  let messageStartEmitted = false
  let lastUsage: CanonicalUsage = { inputTokens: 0, outputTokens: 0 }
  let stopReason: StopReason | null = null
  // True once we've seen ANY terminal event (completed / failed / incomplete).
  // If the upstream closes the SSE stream without one, we must NOT treat it as
  // a clean end_turn -- see the post-loop truncation guard below.
  let sawTerminal = false
  // Latched when the first function_call item is added. We can't rely on
  // `functionBlocks.size` at `response.completed` time because each call's
  // `output_item.done` already deleted its entry, leaving size 0.
  let sawToolCall = false
  // An invalid final item never closes its tool block. Wait for the terminal
  // event to distinguish an output limit from a malformed response.
  let invalidCall = false
  let nextBlockIndex = 0
  // (item_id + part-suffix) → canonical block index
  const textBlocks = new Map<string, number>()
  const reasoningBlocks = new Map<string, number>()
  const functionBlocks = new Map<string, number>()

  for await (const ev of events) {
    switch (ev.type) {
      case "response.created":
      case "response.in_progress": {
        const created = ev as ResponseCreated
        if (!messageStartEmitted) {
          messageStartEmitted = true
          if (created.response.usage) lastUsage = mapUsage(created.response.usage)
          yield {
            type: "message_start",
            messageId: created.response.id,
            modelId: created.response.model,
            initialUsage: lastUsage,
          }
        }
        break
      }
      case "response.output_item.added": {
        const added = ev as OutputItemAdded
        if (added.item.type === "function_call") {
          sawToolCall = true
          const key = `${added.output_index}:${added.item.id ?? added.item.call_id ?? ""}`
          const idx = nextBlockIndex++
          functionBlocks.set(key, idx)
          functionNames.set(key, added.item.name ?? "")
          yield {
            type: "tool_use_start",
            index: idx,
            id: added.item.call_id ?? added.item.id ?? `call_${idx}`,
            name: added.item.name ?? "unknown",
          }
        } else if (added.item.type === "reasoning") {
          const key = `${added.output_index}:${added.item.id ?? "reasoning"}`
          const idx = nextBlockIndex++
          reasoningBlocks.set(key, idx)
          yield { type: "thinking_start", index: idx }
        }
        break
      }
      case "response.output_item.done": {
        const done = ev as OutputItemDone
        if (done.item.type === "function_call") {
          const key = `${done.output_index}:${done.item.id ?? done.item.call_id ?? ""}`
          const blockIdx = functionBlocks.get(key)
          if (blockIdx !== undefined) {
            const name = functionNames.get(key) ?? done.item.name ?? ""
            const strict = strictSchemas.has(name)
            // A done event can carry an incomplete item, even with valid JSON.
            const raw = done.item.arguments || collectedArgs.get(key) || ""
            let input: unknown
            try {
              input = raw ? JSON.parse(raw) : {}
            } catch {
              input = undefined
            }
            if (
              (done.item.status !== undefined && done.item.status !== "completed") ||
              !input ||
              typeof input !== "object" ||
              Array.isArray(input)
            ) {
              invalidCall = true
              break
            }
            if (strict) {
              // Strict tool: drop the nulls of unused optional properties, and
              // send the cleaned input as the call's only delta. A consumer
              // that builds the input from deltas then gets the same input.
              input = dropOptionalNulls(input, strictSchemas.get(name))
              if (raw) {
                const json = JSON.stringify(input)
                yield { type: "tool_use_input_delta", index: blockIdx, partialJson: json }
              }
            }
            yield { type: "tool_use_stop", index: blockIdx, input }
            functionBlocks.delete(key)
            functionNames.delete(key)
            collectedArgs.delete(key)
            strictGuards.delete(key)
          }
        }
        break
      }
      case "response.content_part.added": {
        const added = ev as ContentPartAdded
        if (added.part.type === "output_text") {
          const key = `${added.item_id}:${added.output_index}:${added.content_index}`
          const idx = nextBlockIndex++
          textBlocks.set(key, idx)
          yield { type: "text_start", index: idx }
          if (added.part.text) {
            yield { type: "text_delta", index: idx, text: added.part.text }
          }
        }
        break
      }
      case "response.content_part.done": {
        const done = ev as ContentPartDone
        const key = `${done.item_id}:${done.output_index}:${done.content_index}`
        const idx = textBlocks.get(key)
        if (idx !== undefined && done.part.type === "output_text") {
          yield { type: "text_stop", index: idx, finalText: done.part.text }
          textBlocks.delete(key)
        }
        break
      }
      case "response.output_text.delta": {
        const delta = ev as OutputTextDelta
        const key = `${delta.item_id}:${delta.output_index}:${delta.content_index}`
        const idx = textBlocks.get(key)
        if (idx !== undefined) {
          yield { type: "text_delta", index: idx, text: delta.delta }
        }
        break
      }
      case "response.output_text.done": {
        const done = ev as OutputTextDone
        const key = `${done.item_id}:${done.output_index}:${done.content_index}`
        const idx = textBlocks.get(key)
        if (idx !== undefined) {
          // Delete here so the later `content_part.done` does not emit a
          // second text_stop for the same block (duplicate content[] parts).
          yield { type: "text_stop", index: idx, finalText: done.text }
          textBlocks.delete(key)
        }
        break
      }
      case "response.refusal.delta": {
        const r = ev as RefusalDelta
        yield { type: "refusal_delta", text: r.delta }
        break
      }
      case "response.function_call_arguments.delta": {
        const d = ev as FunctionCallArgumentsDelta
        // Match by item_id (output_index alone isn't always reliable when
        // multiple function calls coexist).
        for (const [k, idx] of functionBlocks.entries()) {
          if (k.endsWith(`:${d.item_id}`)) {
            // A strict tool's raw arguments carry `null` for each unused
            // optional property. Its input goes out once, cleaned, at
            // `output_item.done` (see there), so no raw delta here.
            if (strictSchemas.has(functionNames.get(k) ?? "")) {
              collectedArgs.set(k, (collectedArgs.get(k) ?? "") + d.delta)
              const trip = strictGuard(k).push(d.delta)
              if (trip) {
                yield runawayStreamError(trip)
                return
              }
              break
            }
            if (d.delta) collectedArgs.set(k, (collectedArgs.get(k) ?? "") + d.delta)
            yield { type: "tool_use_input_delta", index: idx, partialJson: d.delta }
            break
          }
        }
        break
      }
      case "response.function_call_arguments.done": {
        // Final aggregated arguments. When deltas streamed, they already
        // carry this text, so do nothing. The backend can also send NO
        // delta and only this event (often for parallel calls). Then send
        // the full arguments as one delta, so the consumer that builds the
        // input from deltas does not get `{}`. The later `output_item.done`
        // still reports the parsed input on `tool_use_stop`.
        const d = ev as FunctionCallArgumentsDone
        for (const [k, idx] of functionBlocks.entries()) {
          if (k.endsWith(`:${d.item_id}`)) {
            if (strictSchemas.has(functionNames.get(k) ?? "")) {
              // The full text: it wins over the collected deltas. With no
              // delta before it, the guard has not read this text yet. When
              // it differs from the deltas, a fresh guard reads all of it.
              // When it is equal, the guard already read it.
              if (d.arguments) {
                const guard = strictGuard(k)
                let trip: GuardTrip | null = null
                if (guard.bytes === 0) trip = guard.push(d.arguments)
                else if (d.arguments !== collectedArgs.get(k)) {
                  const tool = functionNames.get(k) ?? "unknown"
                  trip = createToolArgGuard({ tool, ...toolArgLimitsFor(tool) }).push(d.arguments)
                }
                if (trip) {
                  yield runawayStreamError(trip)
                  return
                }
                collectedArgs.set(k, d.arguments)
              }
              break
            }
            if (!collectedArgs.has(k) && d.arguments) {
              collectedArgs.set(k, d.arguments)
              yield { type: "tool_use_input_delta", index: idx, partialJson: d.arguments }
            }
            break
          }
        }
        break
      }
      case "response.reasoning_summary_text.delta": {
        const d = ev as ReasoningSummaryTextDelta
        // Find the matching reasoning block.
        for (const [k, idx] of reasoningBlocks.entries()) {
          if (k.endsWith(`:${d.item_id}`)) {
            yield { type: "thinking_delta", index: idx, text: d.delta }
            break
          }
        }
        break
      }
      case "response.reasoning_summary_text.done": {
        const d = ev as ReasoningSummaryTextDone
        for (const [k, idx] of reasoningBlocks.entries()) {
          if (k.endsWith(`:${d.item_id}`)) {
            yield { type: "thinking_stop", index: idx }
            reasoningBlocks.delete(k)
            break
          }
        }
        break
      }
      case "response.completed": {
        sawTerminal = true
        const c = ev as ResponseCompleted
        if (c.response.usage) lastUsage = mergeUsageMax(lastUsage, mapUsage(c.response.usage))
        // Default to end_turn unless we saw function_calls — but Responses
        // doesn't fire a separate `finish_reason`; the items themselves
        // tell us. Use the latched `sawToolCall` flag: by the time
        // `response.completed` arrives, each call's `output_item.done` has
        // already deleted its `functionBlocks` entry, so `.size` is 0 here.
        stopReason = sawToolCall ? "tool_use" : "end_turn"
        break
      }
      case "response.failed": {
        const f = ev as ResponseFailed
        const code = f.response.error?.code
        const c = classifyUpstreamError({ upstreamCode: code })
        yield {
          type: "stream_error",
          retryable: c.retryable,
          category: c.category,
          upstreamType: c.streamErrorType,
          // The class rides on the cause, which the host throws.
          cause: tagUpstreamError(
            new Error(
              `OpenAI Responses failed: ${code ?? "unknown"}: ${f.response.error?.message ?? ""}`,
            ),
            c,
          ),
        }
        return
      }
      case "response.incomplete": {
        sawTerminal = true
        const i = ev as ResponseIncomplete
        if (i.response.usage) lastUsage = mergeUsageMax(lastUsage, mapUsage(i.response.usage))
        const reason = i.response.incomplete_details?.reason
        stopReason =
          reason === "max_output_tokens"
            ? "max_tokens"
            : reason === "content_filter"
              ? "refusal"
              : "error"
        break
      }
      case "error": {
        const e = ev as ErrorEvent
        const code = e.error?.code ?? e.code ?? undefined
        const message = e.error?.message ?? e.message ?? ""
        const c = classifyUpstreamError({ upstreamCode: code })
        yield {
          type: "stream_error",
          retryable: c.retryable,
          category: c.category,
          upstreamType: c.streamErrorType,
          // The class rides on the cause, which the host throws.
          cause: tagUpstreamError(
            new Error(`OpenAI Responses error: ${code ?? "unknown"}: ${message}`),
            c,
          ),
        }
        // The error is already terminal. Do not synthesize a second error at EOF.
        return
      }
      case "keepalive":
        // OpenAI may emit keepalive events while a reasoning block is open but
        // no text/tool deltas are ready yet. Surface them as canonical ping
        // events so the provider-neutral watchdog sees real SSE activity and
        // does not abort a healthy long-thinking stream.
        yield { type: "ping" }
        break
      // Ignore other future event types (audio, etc.) silently.
      default:
        break
    }
  }

  // Never convert an invalid call into an empty executable input. At the
  // token limit core discards the entire batch and requests a continuation.
  // For any other end, report the failure before EOF salvage can run tools.
  if ((invalidCall || (sawTerminal && functionBlocks.size > 0)) && stopReason !== "max_tokens") {
    yield {
      type: "stream_error",
      category: "unknown",
      retryable: false,
      cause: new Error(
        "OpenAI Responses: incomplete or invalid tool input. The tools in this response were not run.",
      ),
    }
    return
  }

  // The upstream closed the SSE stream without ANY terminal event (no
  // response.completed / failed / incomplete). Observed on gpt-5.5: the
  // server sends response.created → output_item.added(reasoning) → keepalive,
  // then closes the connection. HTTP 200, no error frame. Falling through here
  // with stopReason=null yields an empty response, which the agent loop reads
  // as "no tool calls ⇒ model is done" and silently drops to the prompt mid-task
  // (session 98105c24, 2026-05-30, turn 036). Treat a terminal-event-less close
  // as retryable, but tag it separately from provider `api_error`: a reasoning
  // stream that closes after ~30s should not hammer the same request on the
  // fast 200ms retry curve (session 4fa11083, 2026-06-26).
  if (!sawTerminal) {
    yield {
      type: "stream_error",
      retryable: true,
      category: "api",
      upstreamType: "stream_closed_without_terminal",
      cause: new Error("OpenAI Responses stream closed without a terminal event (truncated)"),
    }
    return
  }

  yield {
    type: "message_delta",
    stopReason,
    ...(invalidCall ? { truncatedToolBatch: true } : {}),
    stopDetails: null,
    usage: lastUsage,
  }
  yield { type: "message_stop" }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * The stream error of a runaway strict tool argument. The cause is the core
 * tagged error (`streamErrorType` `tool_args_runaway`), so the assembler
 * throws it with the attempt progress and the retry policy reads the tag.
 */
function runawayStreamError(trip: GuardTrip): CanonicalEvent {
  return {
    type: "stream_error",
    retryable: true,
    category: "api",
    upstreamType: TOOL_ARGS_RUNAWAY_TAG,
    cause: toolArgsRunawayError(trip),
  }
}

/**
 * Map Responses usage to CanonicalUsage. `input_tokens` includes
 * `input_tokens_details.cached_tokens`. Canonical `inputTokens` excludes
 * cached tokens, so subtract them. Without this, `used` and cost count the
 * cached tokens twice.
 */
function mapUsage(usage: OpenAIResponsesUsage): CanonicalUsage {
  const cached = usage.input_tokens_details?.cached_tokens
  const out: CanonicalUsage = {
    inputTokens: Math.max(0, (usage.input_tokens ?? 0) - (cached ?? 0)),
    outputTokens: usage.output_tokens ?? 0,
  }
  if (cached !== undefined) out.cacheReadTokens = cached
  if (usage.output_tokens_details?.reasoning_tokens !== undefined) {
    out.reasoningTokens = usage.output_tokens_details.reasoning_tokens
  }
  return out
}

function mergeUsageMax(a: CanonicalUsage, b: CanonicalUsage): CanonicalUsage {
  return {
    inputTokens: Math.max(a.inputTokens, b.inputTokens),
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
    cacheReadTokens:
      a.cacheReadTokens === undefined && b.cacheReadTokens === undefined
        ? undefined
        : Math.max(a.cacheReadTokens ?? 0, b.cacheReadTokens ?? 0),
    cacheCreationTokens: a.cacheCreationTokens ?? b.cacheCreationTokens,
    reasoningTokens:
      a.reasoningTokens === undefined && b.reasoningTokens === undefined
        ? undefined
        : Math.max(a.reasoningTokens ?? 0, b.reasoningTokens ?? 0),
    webSearchRequests: a.webSearchRequests ?? b.webSearchRequests,
  }
}
