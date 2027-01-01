// source: ma-llm-openai-plugin/responses/response-stream.ts (vendored for OpenCode Go Responses surface; keep in sync)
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
 * - `response.output_text.done` / `response.content_part.done` → `TextStopEvent`
 * - `response.output_item.added type:"reasoning"` (or first
 *   `response.reasoning_summary_text.delta`) → `ThinkingStartEvent`
 * - `response.reasoning_summary_text.delta` → `ThinkingDeltaEvent`
 * - `response.reasoning_summary_text.done` → `ThinkingStopEvent`
 * - `response.output_item.added type:"function_call"` → `ToolUseStartEvent`
 * - `response.function_call_arguments.delta` → `ToolUseInputDeltaEvent`
 * - `response.function_call_arguments.done` → one `ToolUseInputDeltaEvent`
 *   with the full arguments, only when no delta came for that call. Its text
 *   replaces the collected deltas
 * - `response.output_item.done type:"function_call"` → `ToolUseStopEvent`
 *   with the parsed input, only when the item is complete and its arguments
 *   are a JSON object
 * - `response.refusal.delta` → `RefusalDeltaEvent`
 * - `response.completed` → `MessageDeltaEvent` + `MessageStopEvent`
 * - `response.incomplete` → `MessageDeltaEvent` + `MessageStopEvent`
 * - `response.failed` / `error` → `StreamErrorEvent`, and the stream ends
 *
 * @module llm/providers/openai/responses/response-stream
 */

import { createHash } from "node:crypto"

import type {
  CanonicalEvent,
  CanonicalUsage,
  StopDetails,
  StopReason,
} from "@minimal-agent/core/plugin-api/llm/canonical-events"
import { classifyUpstreamError, tagUpstreamError } from "@minimal-agent/core/plugin-api/llm/errors"
import {
  createToolArgGuard,
  DEFAULT_TOOL_ARG_GUARD,
  type ToolArgScanner,
  toolArgLimitsFor,
} from "@minimal-agent/core/plugin-api/llm/tool-arg-guard"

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
  output_index?: number
  item: {
    type: "message" | "function_call" | "reasoning"
    status?: string | null
    id?: string
    role?: string
    call_id?: string
    name?: string
    arguments?: string
  }
}

interface OutputItemDone extends OpenAIResponsesEventBase {
  type: "response.output_item.done"
  output_index?: number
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
  output_index?: number
  item_id?: string
  delta: string
}

interface FunctionCallArgumentsDone extends OpenAIResponsesEventBase {
  type: "response.function_call_arguments.done"
  output_index?: number
  item_id?: string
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
  // The documented Responses event is flat. Some backends nest the error.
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

/** One function call of the reply. It stays known after its final item. */
interface FunctionCall {
  /** Canonical block index. */
  block: number
  opening: OutputItemAdded
  open: boolean
  /** The item ids that name this call. Empty: not known yet, so each id fits. */
  ids: Set<string>
  /** From the opening item, or else from the final item. */
  callId: string | undefined
  name: string | undefined
  /** `undefined`: not known yet, so each index fits. */
  outputIndex: number | undefined
  /** Empty argument deltas while the call is open. */
  emptyDeltas: number
  /** The argument deltas, for a provider that omits the text on the final item. */
  deltas: string
  /** The text of `arguments.done`. It replaces the deltas when it is not empty. */
  doneText: string | undefined
  /** Digest of the raw input that closed the call. */
  inputDigest: string | undefined
  /** True when no event gave an input before the close, so the input is `{}`. */
  noInput: boolean
  /** Read the discarded text of this call. One guard for each kind of event. */
  discarded: { arguments?: ToolArgScanner; item?: ToolArgScanner }
}

/**
 * Most argument events and final items that one reply can discard. A normal
 * reply has few: for example, one repeat of each for a closed call.
 */
const MAX_DISCARDED_EVENTS = 1024

/**
 * Most empty argument deltas of one open call. The guard of core reads only
 * text, so it cannot stop an endless stream of them.
 */
const MAX_EMPTY_DELTAS_PER_CALL = 1024

/** Options for {@link translateOpenAIResponsesStream}. */
export interface TranslateResponsesOptions {
  /**
   * True when the reader skipped a malformed frame before the end event. The
   * translator asks at the end of the reply. A reply with a tool call then gets
   * `lostToolData`: core runs none of its calls, and sends the request again.
   */
  frameLost?: () => boolean
}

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
  options: TranslateResponsesOptions = {},
): AsyncIterable<CanonicalEvent> {
  let messageStartEmitted = false
  let lastUsage: CanonicalUsage = { inputTokens: 0, outputTokens: 0 }
  let stopReason: StopReason | null = null
  let stopDetails: StopDetails | null = null
  // True once we've seen ANY terminal event (completed / failed / incomplete).
  // If the upstream closes the SSE stream without one, we must NOT treat it as
  // a clean end_turn -- see the post-loop truncation guard below.
  let sawTerminal = false
  // Latched when the first function_call item is added.
  let sawToolCall = false
  // True after any event of a tool call, also when its opening item is absent.
  let sawCallEvent = false
  // An invalid final item never closes its tool block. Wait for the terminal
  // event to distinguish an output limit from a malformed response.
  let invalidCall = false
  // True when a limit stopped the read. The connection was then not cut.
  let overLimit = false
  let nextBlockIndex = 0
  // (item_id + part-suffix) → canonical block index
  const textBlocks = new Map<string, number>()
  const reasoningBlocks = new Map<string, number>()
  const calls: FunctionCall[] = []
  // Core never gets a discarded event, so its guard cannot stop an endless
  // stream of them. Count the events too: they can be empty.
  let discardedEvents = 0
  const strayGuard = createToolArgGuard({ ...DEFAULT_TOOL_ARG_GUARD, tool: "unknown" })
  /** Discard one event of these calls. True: the reply is over the limit. */
  const discard = (
    kind: keyof FunctionCall["discarded"],
    owners: readonly FunctionCall[],
    text = "",
  ): boolean => {
    discardedEvents++
    const guards = owners.length > 0 ? owners.map((c) => discardGuard(c, kind)) : [strayGuard]
    const trips = guards.map((guard) => guard.push(text))
    // The text can belong to each owner, so the largest limit applies.
    return discardedEvents > MAX_DISCARDED_EVENTS || !trips.includes(null)
  }

  stream: for await (const ev of events) {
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
          sawCallEvent = true
          const idx = nextBlockIndex++
          if (contradictsOpenCall(calls, added)) invalidCall = true
          calls.push({
            block: idx,
            opening: added,
            open: true,
            ids: new Set(added.item.id ? [added.item.id] : []),
            callId: added.item.call_id || undefined,
            name: added.item.name || undefined,
            outputIndex: added.output_index ?? undefined,
            emptyDeltas: 0,
            deltas: "",
            doneText: undefined,
            inputDigest: undefined,
            noInput: false,
            discarded: {},
          })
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
          sawCallEvent = true
          const owners = findFinalOwners(calls, done)
          const call = owners?.[0]
          if (!owners) invalidCall = true
          if (!call?.open) {
            // Only an echo is harmless. A different repeat means lost input.
            if (owners?.length && !owners.some((c) => isEcho(c, done))) invalidCall = true
            if (!discard("item", owners ?? [], done.item.arguments)) break
            overLimit = true
            break stream
          }
          const streamed = call.doneText || call.deltas
          const finalText = done.item.arguments || call.doneText
          const raw = finalText || call.deltas
          const input = raw ? parseJson(raw) : {}
          // A done event can carry an incomplete item, even with valid JSON.
          // An absent or null status counts as completed: a provider can omit it.
          if (
            (done.item.status ?? "completed") !== "completed" ||
            !input ||
            typeof input !== "object" ||
            Array.isArray(input) ||
            (!done.item.arguments && !coversOpening(call, streamed))
          ) {
            invalidCall = true
            // Count only the event: a large cut call can end at the output limit.
            if (!discard("item", [call])) break
            overLimit = true
            break stream
          }
          // A final value of the server wins over the deltas in core. The `{}`
          // of a call with no arguments does not.
          const inputSource = finalText ? "final" : raw ? undefined : "default"
          yield {
            type: "tool_use_stop",
            index: call.block,
            input,
            ...(inputSource ? { inputSource } : {}),
          }
          call.open = false
          call.deltas = ""
          call.doneText = undefined
          call.inputDigest = digest(raw || "{}")
          call.noInput = !raw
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
        sawCallEvent = true
        const owners = findArgumentsOwners(calls, d)
        const [call] = owners
        if (!call || losesInput(owners, d.delta)) invalidCall = true
        // After a nonempty `arguments.done` the input is complete. Core puts
        // the deltas together, so a late one can change the input there.
        if (call?.open && !call.doneText) {
          if (!d.delta && ++call.emptyDeltas > MAX_EMPTY_DELTAS_PER_CALL) {
            overLimit = true
            break stream
          }
          call.deltas += d.delta ?? ""
          yield { type: "tool_use_input_delta", index: call.block, partialJson: d.delta }
        } else if (discard("arguments", owners, d.delta)) {
          overLimit = true
          break stream
        }
        break
      }
      case "response.function_call_arguments.done": {
        // Final aggregated arguments: they replace the collected deltas. When
        // deltas streamed, send no delta for them. The backend can also send
        // NO delta and only this event (often for parallel calls). Then send
        // the full arguments as one delta, so the consumer that builds the
        // input from deltas does not get `{}`. The later `output_item.done`
        // still reports the parsed input on `tool_use_stop`.
        const d = ev as FunctionCallArgumentsDone
        sawCallEvent = true
        const owners = findArgumentsOwners(calls, d)
        const [call] = owners
        if (!call || losesInput(owners, d.arguments)) invalidCall = true
        const repeated = !call?.open || call.doneText !== undefined
        const first = call?.open && !call.deltas && !call.doneText
        if (call?.open) call.doneText = d.arguments || call.doneText || ""
        if (first && d.arguments) {
          yield { type: "tool_use_input_delta", index: call.block, partialJson: d.arguments }
        } else if (repeated && discard("arguments", owners, d.arguments)) {
          overLimit = true
          break stream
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
        // tell us. Use the latched `sawToolCall` flag.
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
        if (stopReason === "error") {
          stopDetails = { type: "response_incomplete", ...(reason ? { message: reason } : {}) }
        }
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
        // The error is already terminal. Do not make a second error at EOF.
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
    // The first terminal event decides the result. A later event cannot change it.
    if (sawTerminal) break
  }

  // A lost frame can be a part of any call, also of one that looks complete. It
  // can also be the cause of an invalid call, so this comes first: a new
  // request can give a good reply. With an end event, core limits the retries.
  // With none, the connection was cut, and that has no retry limit.
  if (sawCallEvent && options.frameLost?.()) {
    yield {
      type: "message_delta",
      stopReason,
      lostToolData: true,
      stopDetails: null,
      usage: lastUsage,
    }
    yield sawTerminal || overLimit ? { type: "message_stop" } : closedWithoutEnd()
    return
  }

  const unclosedCall = calls.some((c) => c.open)
  // Never convert an invalid call into an empty executable input. At the
  // token limit core discards the entire batch and requests a continuation.
  // For any other end, report the failure before EOF salvage can run tools.
  if ((invalidCall || overLimit || (sawTerminal && unclosedCall)) && stopReason !== "max_tokens") {
    yield invalidToolInput()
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
    yield closedWithoutEnd()
    return
  }

  yield {
    type: "message_delta",
    stopReason,
    ...(invalidCall || unclosedCall ? { truncatedToolBatch: true } : {}),
    stopDetails,
    usage: lastUsage,
  }
  yield { type: "message_stop" }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Hold the event that ends the reply until the source ends, and discard each
 * later event. The translator stops at the end event. Without the hold, that
 * closes the source before its grace time, so a user abort in that time shows
 * as a complete reply. The source must have a limit: `parseSse` with
 * `stopAfter` has one. An abort that the source throws goes to the caller. The
 * source can also end normally after an abort (a `[DONE]` in its buffer), so
 * the signal is checked before the end event.
 *
 * @yields Each event up to the end event, and the end event last.
 */
export async function* holdReplyEnd(
  events: AsyncIterable<OpenAIResponsesEvent>,
  signal: AbortSignal | undefined,
): AsyncIterable<OpenAIResponsesEvent> {
  let end: OpenAIResponsesEvent | undefined
  for await (const ev of events) {
    if (end) continue
    if (ev.type === "response.completed" || ev.type === "response.incomplete") end = ev
    else yield ev
  }
  if (end) {
    signal?.throwIfAborted()
    yield end
  }
}

/** The value of a JSON text. Invalid JSON gives undefined. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** Compares a repeated input without keeping the input of each closed call. */
function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

/**
 * True when a repeated final item brings no new status and no new raw input.
 * An absent input is no conflict. `{}` is the same as an input that was absent.
 */
function isEcho(call: FunctionCall, { item }: OutputItemDone): boolean {
  if ((item.status ?? "completed") !== "completed") return false
  if (!item.arguments) return true
  return digest(item.arguments) === call.inputDigest
}

/**
 * True when the streamed text has all the input of the opening item. Without
 * this check, a call with input in the opening item only runs with `{}`.
 */
function coversOpening(call: FunctionCall, streamed: string): boolean {
  return streamed.startsWith(call.opening.item.arguments ?? "")
}

/** True when arguments come after a close with no input: the call has more than `{}`. */
function losesInput(owners: readonly FunctionCall[], text: string | undefined): boolean {
  return !!text && owners.some((c) => c.noInput)
}

/** True when a different call has this id, index or call_id, and no call of `fits` has it. */
function belongsToOther(
  calls: readonly FunctionCall[],
  fits: readonly FunctionCall[],
  id: string | undefined,
  index: number | undefined,
  callId?: string,
): boolean {
  const taken = (owns: (c: FunctionCall) => boolean) => calls.some(owns) && !fits.some(owns)
  return (
    (id !== undefined && taken((c) => c.ids.has(id))) ||
    (index !== undefined && taken((c) => c.outputIndex === index)) ||
    (!!callId && taken((c) => c.callId === callId))
  )
}

/**
 * True when a new call cannot be told apart from an open call, or when it has
 * an id or an index that an earlier call got from a later event.
 */
function contradictsOpenCall(calls: readonly FunctionCall[], added: OutputItemAdded): boolean {
  const { id, call_id } = added.item
  const index = added.output_index ?? undefined
  return calls.some(
    (c) =>
      (c.open &&
        c.opening.output_index === added.output_index &&
        (c.opening.item.id ?? c.opening.item.call_id) === (id ?? call_id)) ||
      (!!id && !c.opening.item.id && c.ids.has(id)) ||
      (index !== undefined && c.opening.output_index == null && c.outputIndex === index),
  )
}

/**
 * The calls that a final item can belong to. No known `output_index`, `id`,
 * `call_id` or `name` may contradict them. A provider can omit a field on one
 * of the two events: an absent field contradicts nothing. The closed calls
 * count too: a repeated item of a closed call must not close an open call. An
 * call with one clear match keeps the identity fields of the item.
 *
 * @returns One open call: close it. Only closed calls: a repeat. Empty: the
 * item names no known call. `undefined`: the item contradicts a call, or its
 * owner is not known, so no call of the reply can run.
 */
function findFinalOwners(
  calls: readonly FunctionCall[],
  done: OutputItemDone,
): FunctionCall[] | undefined {
  const agrees = (a?: string | null, b?: string | null) => !a || !b || a === b
  const { call_id, name } = done.item
  const id = done.item.id || undefined
  const index = done.output_index ?? undefined
  const fits = calls.filter((c) => {
    if (!agrees(c.callId, call_id) || !agrees(c.name, name)) return false
    const sameCallId = !!call_id && c.callId === call_id
    const sameId = id !== undefined && c.ids.has(id)
    // A call with no known index gets one only from an item with its id.
    const indexFits =
      index === undefined ||
      c.outputIndex === index ||
      (c.outputIndex === undefined && (sameId || sameCallId))
    // An argument event can use the call_id as its item_id. The id of the
    // final item is then no conflict.
    const idFits =
      id === undefined || c.ids.size === 0 || sameId || (sameCallId && onlyCallIdKnown(c))
    return indexFits && idFits
  })
  // With no fit, this is true when the item names a call that it contradicts.
  if (belongsToOther(calls, fits, id, index, call_id)) return undefined
  // Two calls fit, or an item with no index fits none: the owner is not known.
  if (fits.length > 1 || (index === undefined && fits.length === 0)) return undefined
  const [call] = fits
  if (call) {
    // An open call with an index, and an item with none: when the reply has a
    // second call, only a known id shows that the item is for this one.
    const known = (!!id && call.ids.has(id)) || (!!call_id && call.callId === call_id)
    const needsId = index === undefined && call.open && call.outputIndex !== undefined
    if (needsId && calls.length > 1 && !known) return undefined
    learn(call, id, index)
    call.callId ??= call_id || undefined
    call.name ??= name || undefined
  }
  return fits
}

/**
 * True when the only known id of an open call is its call_id, from an argument
 * event. A closed call keeps its id: a different one is a conflict.
 */
function onlyCallIdKnown({ open, ids, callId, opening }: FunctionCall): boolean {
  return open && !opening.item.id && !!callId && ids.size === 1 && ids.has(callId)
}

/** Keep the id and the index of an event that belongs to this call. */
function learn(call: FunctionCall, id: string | undefined, index: number | undefined): void {
  if (id !== undefined) call.ids.add(id)
  call.outputIndex ??= index
}

/**
 * The calls that an argument event can belong to. Each field of the event
 * (`item_id`, `output_index`) must agree with what is known of the call. An
 * absent field agrees with each call. The closed calls count too: when an open
 * and a closed call agree, the event can belong to the two. A call with one
 * clear match keeps the id and the index of the event.
 *
 * @returns One open call: use the event. Only closed calls: ignore the event.
 * Empty: the owner is not known, so no call of the reply can run.
 */
function findArgumentsOwners(
  calls: readonly FunctionCall[],
  ev: { item_id?: string | null; output_index?: number | null },
): FunctionCall[] {
  const id = ev.item_id || undefined
  const index = ev.output_index ?? undefined
  const fits = calls.filter(
    (c) =>
      (index === undefined || c.outputIndex === undefined || c.outputIndex === index) &&
      (id === undefined || c.ids.size === 0 || c.ids.has(id)),
  )
  if (fits.length > 1 && fits.some((c) => c.open)) return []
  if (belongsToOther(calls, fits, id, index)) return []
  if (fits.length === 1 && fits[0]) learn(fits[0], id, index)
  return fits
}

/** The guard for the discarded text of one call, with the limits of its tool. */
function discardGuard(call: FunctionCall, kind: keyof FunctionCall["discarded"]): ToolArgScanner {
  const tool = call.name ?? "unknown"
  call.discarded[kind] ??= createToolArgGuard({
    ...DEFAULT_TOOL_ARG_GUARD,
    ...toolArgLimitsFor(tool),
    tool,
  })
  return call.discarded[kind]
}

/** The retryable error of a stream that closed with no end event. */
function closedWithoutEnd(): CanonicalEvent {
  return {
    type: "stream_error",
    retryable: true,
    category: "api",
    upstreamType: "stream_closed_without_terminal",
    cause: new Error("OpenAI Responses stream closed without a terminal event (truncated)"),
  }
}

/** The error of a reply with a call that must not run. */
function invalidToolInput(): CanonicalEvent {
  return {
    type: "stream_error",
    category: "unknown",
    retryable: false,
    cause: new Error(
      "OpenAI Responses: incomplete or invalid tool input. The tools in this response were not run.",
    ),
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
