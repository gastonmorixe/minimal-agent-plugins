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

import { createHash } from "node:crypto"

import type {
  CanonicalEvent,
  CanonicalUsage,
  StopDetails,
  StopReason,
  ToolInputSource,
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

interface ArgumentTarget {
  output_index?: number
  item_id?: string
}

interface FunctionCallArgumentsDelta extends ArgumentTarget {
  type: "response.function_call_arguments.delta"
  delta: string
}

interface FunctionCallArgumentsDone extends ArgumentTarget {
  type: "response.function_call_arguments.done"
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

interface FunctionCall {
  index: number
  output_index: number
  item: OutputItemAdded["item"]
  open: boolean
  learnedId?: boolean
  argumentAlias?: string
  strict: boolean
  args: string
  emptyDeltas?: number
  sawArgsDone?: boolean
  finalArgs?: string
  inputDigest?: string
  implicitEmpty?: boolean
  guard?: ToolArgScanner
  discarded: { item?: ToolArgScanner; arguments?: ToolArgScanner }
}

// Empty deltas are normal at the start of each call in a large batch.
const MAX_EMPTY_DELTAS_PER_CALL = 1024
const MAX_DISCARDED_EVENTS = 1024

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
  /** True if the adapter lost a frame before the terminal event. */
  frameLost?: () => boolean,
): AsyncIterable<CanonicalEvent> {
  const calls: FunctionCall[] = []
  // An argument or final item can be the only evidence of a lost opening item.
  let sawCallEvent = false
  const newGuard = (tool: string) => createToolArgGuard({ tool, ...toolArgLimitsFor(tool) })
  let strayGuard: ToolArgScanner | undefined
  let extraEvents = 0
  // The assembler never sees these events. Count empty ones and scan each
  // kind separately so a normal item echo does not double the argument size.
  const discard = (kind: keyof FunctionCall["discarded"], owners: FunctionCall[], text = "") => {
    if (++extraEvents > MAX_DISCARDED_EVENTS) return true
    if (!text) return false
    if (!owners.length) {
      strayGuard ??= newGuard("unknown")
      return !!strayGuard.push(text)
    }
    // For several possible closed calls, use the largest tool limit.
    const trips = owners.map((call) => {
      const guard = (call.discarded[kind] ??= newGuard(call.item.name ?? "unknown"))
      return guard.push(text)
    })
    return !trips.includes(null)
  }
  let messageStartEmitted = false
  let lastUsage: CanonicalUsage = { inputTokens: 0, outputTokens: 0 }
  let stopReason: StopReason | null = null
  let stopDetails: StopDetails | null = null
  // True once we've seen ANY terminal event (completed / failed / incomplete).
  // If the upstream closes the SSE stream without one, we must NOT treat it as
  // a clean end_turn -- see the post-loop truncation guard below.
  let sawTerminal = false

  // An invalid final item never closes its tool block. Wait for the terminal
  // event to distinguish an output limit from a malformed response.
  let invalidCall = false
  let stoppedByGuard = false
  let nextBlockIndex = 0
  // (item_id + part-suffix) → canonical block index
  const textBlocks = new Map<string, number>()
  const reasoningBlocks = new Map<string, number>()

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
          sawCallEvent = true
          const idx = nextBlockIndex++
          const { id, call_id } = added.item
          // Explicitly shared ids can be distinguished by index. A learned
          // id, however, was routed on the assumption of a single owner.
          if (
            calls.some(
              (c) =>
                (id && (c.argumentAlias === id || (c.learnedId && c.item.id === id))) ||
                (c.open &&
                  c.output_index === added.output_index &&
                  (c.item.id ?? c.item.call_id) === (id ?? call_id)),
            )
          )
            invalidCall = true
          calls.push({
            index: idx,
            open: true,
            discarded: {},
            output_index: added.output_index,
            item: { ...added.item },
            strict: strictSchemas.has(added.item.name ?? ""),
            args: "",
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
          const owners = findOwners(
            calls,
            { output_index: done.output_index, item_id: done.item.id },
            done.item,
          )
          const call = owners?.[0]
          // A repeated item can still report an incomplete call.
          const incomplete = (done.item.status ?? "completed") !== "completed"
          if (!owners || owners.length > 1 || incomplete) invalidCall = true
          if (!call?.open) {
            const text = done.item.arguments
            if (discard("item", owners ?? [], text)) {
              stoppedByGuard = true
              break stream
            }
            if (text && call && call.inputDigest !== inputDigest(text)) invalidCall = true
            break
          }
          const finalArgs = done.item.arguments || call.finalArgs
          const raw = finalArgs || call.args
          let input: unknown
          try {
            input = raw ? JSON.parse(raw) : {}
          } catch {
            input = undefined
          }
          if (
            incomplete ||
            // Only explicit final item text can override nonempty opening text.
            (!done.item.arguments && call.item.arguments && call.item.arguments !== raw) ||
            !input ||
            typeof input !== "object" ||
            Array.isArray(input)
          ) {
            invalidCall = true
            // Count a cut item without scanning it before a possible token cap.
            if (discard("item", [call])) {
              stoppedByGuard = true
              break stream
            }
            break
          }
          // Only calls that held back their deltas at open need a cleaned delta.
          if (call.strict) {
            input = dropOptionalNulls(input, strictSchemas.get(call.item.name ?? ""))
            if (raw) {
              yield {
                type: "tool_use_input_delta",
                index: call.index,
                partialJson: JSON.stringify(input),
              }
            }
          }
          let inputSource: ToolInputSource | undefined
          if (finalArgs) inputSource = "final"
          else if (!raw) inputSource = "default"
          yield {
            type: "tool_use_stop",
            index: call.index,
            input,
            ...(inputSource ? { inputSource } : {}),
          }
          // Keep the identity for late events, but release the input and scanner.
          call.open = false
          call.implicitEmpty = !raw
          call.inputDigest = inputDigest(raw || "{}")
          call.args = ""
          delete call.finalArgs
          delete call.item.arguments
          delete call.guard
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
      case "response.function_call_arguments.delta":
      case "response.function_call_arguments.done": {
        sawCallEvent = true
        const d = ev as FunctionCallArgumentsDelta | FunctionCallArgumentsDone
        const owners = findOwners(calls, d)
        const call = owners?.[0]
        const final = d.type === "response.function_call_arguments.done"
        const text = (final ? d.arguments : d.delta) ?? ""
        if (!owners) invalidCall = true
        if (call?.open && !call.finalArgs && !final && !text) {
          call.emptyDeltas = (call.emptyDeltas ?? 0) + 1
          if (call.emptyDeltas <= MAX_EMPTY_DELTAS_PER_CALL) break
          stoppedByGuard = true
          break stream
        }
        if (!call?.open || (final ? call.sawArgsDone : call.finalArgs)) {
          if (discard("arguments", owners ?? [], text)) {
            stoppedByGuard = true
            break stream
          }
          // Late text contradicts an input inferred solely from missing arguments.
          if (text && owners?.some((owner) => owner.implicitEmpty)) invalidCall = true
          if (!call?.open || !final) break
        }
        const tool = call.item.name ?? "unknown"
        const previous = call.finalArgs || call.args
        if (final) {
          call.sawArgsDone = true
          if (!text) break
          call.finalArgs = text
          if (text === previous) break
        }
        // Preserve a replacement for stop.input, but never append it to the
        // deltas already sent. Guard any text that the assembler will not see.
        const emit = !call.strict && !(final && previous)
        if (emit) {
          yield { type: "tool_use_input_delta", index: call.index, partialJson: text }
        } else {
          if (final || !call.guard) call.guard = newGuard(tool)
          const trip = call.guard.push(text)
          if (trip) {
            yield runawayStreamError(trip)
            return
          }
        }
        if (!final) call.args += text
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
        // Responses has no finish_reason. The list retains closed calls too.
        stopReason = calls.length ? "tool_use" : "end_turn"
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
    if (sawTerminal) break
  }

  // Frame loss can make a call look invalid or complete. Block salvage first.
  if (sawCallEvent && frameLost?.()) {
    yield {
      type: "message_delta",
      stopReason,
      lostToolData: true,
      stopDetails: null,
      usage: lastUsage,
    }
    if (sawTerminal) yield { type: "message_stop" }
    // Only a transport EOF gets unlimited retries. A local guard stopped the read itself.
    if (sawTerminal || stoppedByGuard) return
  } else if (
    (stoppedByGuard || invalidCall || (sawTerminal && calls.some((c) => c.open))) &&
    stopReason !== "max_tokens"
  ) {
    // At the token limit core discards the batch and requests a continuation.
    // Otherwise, reject invalid input before EOF salvage can run tools.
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
    stopDetails,
    usage: lastUsage,
  }
  yield { type: "message_stop" }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Compare repeated item text without keeping each closed call's arguments. */
function inputDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

/**
 * Only a unique open match may consume an event. Closed matches count too:
 * an echo must not close another call. Undefined marks an invalid batch.
 */
function findOwners(
  calls: readonly FunctionCall[],
  event: ArgumentTarget,
  final?: OutputItemDone["item"],
): FunctionCall[] | undefined {
  const agrees = (a?: string, b?: string) => !a || !b || a === b
  const { output_index, item_id } = event
  const matches = calls.filter(
    (c) =>
      (output_index == null ||
        c.output_index === output_index ||
        (!final && c.output_index == null)) &&
      agrees(c.item.id, item_id) &&
      agrees(c.item.call_id, final?.call_id) &&
      agrees(c.item.name, final?.name),
  )
  const [call] = matches
  if (!call) {
    // An unmatched final item can contradict an open or closed call.
    if (!final || (output_index == null && calls.length)) return undefined
    const conflict = calls.some(
      (c) =>
        c.output_index === output_index ||
        (item_id && item_id === c.item.id) ||
        (final.call_id && final.call_id === c.item.call_id),
    )
    return conflict ? undefined : []
  }
  if (matches.length > 1) return matches.some((c) => c.open) ? undefined : matches
  // After another call has opened, a first close without an index must
  // confirm an existing id. A name or a newly supplied id is not enough.
  if (final && output_index == null && call.open && calls.length > 1) {
    const known =
      (item_id && call.item.id === item_id) ||
      (final.call_id && call.item.call_id === final.call_id)
    if (!known) return undefined
  }
  if (item_id && !call.item.id) {
    if (calls.some((c) => c !== call && (c.item.id === item_id || c.argumentAlias === item_id)))
      return undefined
    // Some argument events use the call id until the item id arrives.
    if (!final && item_id === call.item.call_id) call.argumentAlias = item_id
    else {
      call.item.id = item_id
      call.learnedId = true
    }
  }
  if (final) {
    if (!call.item.call_id && final.call_id) call.item.call_id = final.call_id
    if (!call.item.name && final.name) call.item.name = final.name
  }
  return matches
}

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
