/**
 * Connect envelope → CanonicalEvent for bidi AgentService/Run.
 *
 * Handles interaction_update (text/thinking/tools UI) and exec_server_message
 * (authoritative MCP execution requests).
 *
 * @module llm/providers/cursor/response-stream-bidi
 */

import { isDeepStrictEqual } from "node:util"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import { tagUpstreamError } from "@minimal-agent/core/plugin-api/llm/errors"

import { cursorBidiLog } from "./bidi-debug.ts"
import type { ExecResult, HostCall } from "./bidi-turn.ts"
import { sameCallId } from "./call-id.ts"
import type { ConnectEnvelope } from "./connect/stream.ts"
import {
  applyCursorUsageEvent,
  type CursorUsageState,
  cursorUsageReceipts,
  cursorUsageToCanonical,
} from "./cursor-usage.ts"
import { classifyConnectCode, connectEndStreamCause } from "./error-class.ts"
import { extractServerTextEvents, parseConnectEndStreamError } from "./proto/agent-run.ts"
import {
  type DecodedExecMcpArgs,
  decodeAgentServerExec,
  decodeAgentServerMessage,
  type ExecFault,
  execFaultText,
} from "./proto/exec-server-decode.ts"
import type { DecodedCursorMcpToolCall } from "./proto/tool-call-decode.ts"

export type TranslateCursorBidiOpts = {
  modelId: string
  messageId?: string
  onExecMcp?: (exec: DecodedExecMcpArgs) => void
  resolveExecMcp?: (payload: Uint8Array) => DecodedExecMcpArgs | undefined
  /** The calls of the turn, also from earlier Runs. The translator adds its calls. */
  turnCalls?: HostCall[]
}

export type BidiTranslatorPush = {
  events: CanonicalEvent[]
  /** Stream finished (turn ended or end-stream frame). */
  streamEnded: boolean
  /** Pause after tool_use; caller writes mcp_result on same h2 stream when pendingExec is set. */
  pauseForToolUse: boolean
  /** The caller must send this result now: the host does not run this exec. */
  reply?: { exec: DecodedExecMcpArgs; result: ExecResult }
}

// Core requires tool_use id/name to match /^[a-zA-Z0-9_-]{1,64}$/.
const TOOL_USE_TOKEN_RE = /^[a-zA-Z0-9_-]{1,64}$/

/**
 * Normalize a Cursor toolCallId/name for MA's adapter-legacy regex.
 * Cursor sometimes packs two ids separated by a newline; keep the first
 * valid segment rather than mangling both into a truncated mash.
 */
function sanitizeToolUseToken(raw: string | undefined, fallbackPrefix: string): string {
  const candidates = (raw ?? "")
    .split(/[\r\n\u0000]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  for (const c of candidates) {
    if (TOOL_USE_TOKEN_RE.test(c)) return c
    const cleaned = c
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .replace(/_+/g, "_")
      .slice(0, 64)
    if (TOOL_USE_TOKEN_RE.test(cleaned)) return cleaned
  }
  return `${fallbackPrefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`
}

/** True when `exec` asks for the same tool with the same input as `call`. */
function sameRequest(call: HostCall, exec: DecodedExecMcpArgs): boolean {
  return (
    call.tool === (exec.maToolName ?? exec.toolName) &&
    isDeepStrictEqual(call.input, exec.input ?? {})
  )
}

/** True when `rawId` can name `call`. */
const hasRawId = (call: HostCall, rawId: string): boolean =>
  call.rawIds.every((id) => sameCallId(id, rawId))

const notRun = (text: string): ExecResult => ({
  text: `${text} This call did not run.`,
  isError: true,
})

/** The permanent error for a request that the client cannot answer safely. */
export function damagedRequestError(what: string): CanonicalEvent {
  return {
    type: "stream_error",
    retryable: false,
    category: "api",
    upstreamType: "cursor_tool_call_mismatch",
    cause: tagUpstreamError(
      new Error(`Cursor sent ${what}. No tool ran for it. Send a new prompt to continue.`),
      { errorClass: "permanent" },
    ),
  }
}

/**
 * Stateful translator for one bidi wire session.
 *
 * Use `push()` from a single manual `envelopeGen.next()` loop so pausing for
 * tool_use does not close the shared async iterator (unlike nested for-await).
 */
export class CursorBidiEnvelopeTranslator {
  private readonly messageId: string
  private readonly usageState: CursorUsageState = {}
  private started = false
  private textOpen = false
  private thinkingOpen = false
  private textIndex = 0
  private thinkingIndex = 0
  private blockIndex = 0
  private sawToolUse = false
  private pendingExec: DecodedExecMcpArgs | undefined
  private pendingToolIndex: number | undefined
  private pendingToolId: string | undefined
  private pendingToolName: string | undefined
  private pendingToolInput: Record<string, unknown> | undefined
  private readonly hostCalls: HostCall[] = []
  /**
   * The request of each exec number of this wire: the call, or the payload of a
   * request that the host did not get.
   */
  private readonly execNumbers = new Map<number, HostCall | Uint8Array>()
  /** A tool result went on the wire, so the server must end with `turn_ended`. */
  private continued = false

  constructor(private readonly opts: TranslateCursorBidiOpts) {
    this.messageId = opts.messageId ?? crypto.randomUUID()
  }

  /** Save the result that the host gave for the pending exec. */
  recordResult(result: ExecResult): void {
    const call = this.hostCalls.find((c) => c.hostId === this.pendingExec?.toolCallId)
    if (call) call.result = result
  }

  /** A tool result went on the wire. */
  noteResultSent(): void {
    this.continued = true
  }

  /**
   * Note a numbered exec that is not a tool call, before the caller answers it.
   * Returns the error that must stop the reply when a different request has
   * that number.
   */
  noteOtherExec(execNumber: number, payload: Uint8Array): CanonicalEvent | undefined {
    const known = this.execNumbers.get(execNumber)
    if (known === undefined) this.execNumbers.set(execNumber, payload)
    else if (!isDeepStrictEqual(known, payload)) return this.execNumberError(execNumber)
    return undefined
  }

  /** Clear the pause after the result of the pending exec went on the wire. */
  clearAfterMcpReply(): void {
    this.noteResultSent()
    this.pendingExec = undefined
    this.pendingToolIndex = undefined
    this.pendingToolId = undefined
    this.pendingToolName = undefined
    this.pendingToolInput = undefined
    this.sawToolUse = false
  }

  /** Last exec_server_message args (set before pause when server awaits mcp_result). */
  getPendingExec(): DecodedExecMcpArgs | undefined {
    return this.pendingExec
  }

  /** Translate one Connect envelope; may request pause after tool_use. */
  push(frame: ConnectEnvelope): BidiTranslatorPush {
    if (frame.endStream) {
      const events: CanonicalEvent[] = []
      const parsed = parseConnectEndStreamError(frame.payload)
      if (parsed) {
        const cause = connectEndStreamCause(parsed.code, parsed.message)
        events.push({
          type: "stream_error",
          retryable: classifyConnectCode(parsed.code).retryable,
          category: "api",
          upstreamType: (parsed.code ?? "connect_end_stream").slice(0, 200),
          cause,
        })
        return { events, streamEnded: true, pauseForToolUse: false }
      }
      events.push(...this.finishOnClose())
      return { events, streamEnded: true, pauseForToolUse: false }
    }

    if (frame.payload.length === 0) {
      return { events: [], streamEnded: false, pauseForToolUse: false }
    }

    const decoded = decodeAgentServerMessage(frame.payload)
    cursorBidiLog("translate.frame", {
      payloadBytes: frame.payload.length,
      kind: decoded.kind,
      endStream: frame.endStream,
    })

    const execFromField2 =
      this.opts.resolveExecMcp?.(frame.payload) ?? decodeAgentServerExec(frame.payload)
    if (execFromField2?.fault) {
      return this.answerFault(execFromField2, execFromField2.fault, frame.payload)
    }
    if (execFromField2) {
      const known = this.execNumbers.get(execFromField2.id)
      if (known !== undefined && !this.isRepeat(known, execFromField2, frame.payload)) {
        const events = [this.execNumberError(execFromField2.id)]
        return { events, streamEnded: true, pauseForToolUse: false }
      }
      const result = this.answerWithoutRun(execFromField2, frame.payload)
      if (result) {
        const reply = { exec: execFromField2, result }
        return { events: [], streamEnded: false, pauseForToolUse: false, reply }
      }
      const events = this.emitExecMcpToolUse(execFromField2)
      if (events.length > 0) {
        this.pendingExec = execFromField2
        this.opts.onExecMcp?.(execFromField2)
        return { events, streamEnded: false, pauseForToolUse: true }
      }
      return { events: [], streamEnded: false, pauseForToolUse: false }
    }

    const { events, turnEnded, pauseForToolUse } = this.handleServerPayload(frame.payload)
    if (turnEnded) {
      return { events, streamEnded: true, pauseForToolUse: this.sawToolUse }
    }
    return { events, streamEnded: false, pauseForToolUse }
  }

  /**
   * A damaged exec does not run. It gets an error on its exec number. When that
   * number or the call id is damaged too, the reply stops.
   */
  private answerFault(
    exec: DecodedExecMcpArgs,
    fault: ExecFault,
    payload: Uint8Array,
  ): BidiTranslatorPush {
    const stop = fault.noReply
      ? damagedRequestError(`a tool call that cannot be decoded (${fault.reason})`)
      : this.noteOtherExec(exec.id, payload)
    if (stop) return { events: [stop], streamEnded: true, pauseForToolUse: false }
    const reply = { exec, result: { text: execFaultText(fault), isError: true } }
    return { events: [], streamEnded: false, pauseForToolUse: false, reply }
  }

  /** Emit terminal events when the envelope stream ends without turn_ended. */
  finishIfStarted(): CanonicalEvent[] {
    if (!this.started) return []
    return this.finish(this.sawToolUse ? "tool_use" : "end_turn")
  }

  /**
   * Terminal events when the wire closes. Unlike {@link finishIfStarted}, a
   * stream that produced no content at all is an error, not a silent empty
   * turn. Cursor answers HTTP 200 and then closes at once when the account is
   * at its usage limit, so the user saw "no reply, no error".
   *
   * After a tool result, a close with no `turn_ended` is an error also when
   * there is output. An abort by the host (`aborted`) is not an error.
   */
  finishOnClose(aborted = false): CanonicalEvent[] {
    if (this.continued && !aborted) {
      return [...this.closeText(), ...this.closeThinking(), this.closedEarlyError()]
    }
    if (this.started || this.sawToolUse) return this.finishIfStarted()
    return [this.emptyStreamError()]
  }

  /**
   * The host keeps partial text and continues from it. With no text it sends
   * the request again. That opens a new Run, and the results of the completed
   * tools are in its history, so the host does not run them again.
   */
  private closedEarlyError(): CanonicalEvent {
    return {
      type: "stream_error",
      retryable: true,
      category: "api",
      upstreamType: "stream_closed_without_terminal",
      cause: new Error("Cursor closed the connection after a tool result, before the turn ended."),
    }
  }

  private emptyStreamError(): CanonicalEvent {
    return {
      type: "stream_error",
      retryable: false,
      category: "api",
      upstreamType: "cursor_empty_stream",
      // Usually the usage limit: retrying the same request does not help.
      cause: tagUpstreamError(
        new Error(
          "Cursor closed the stream with no content (HTTP 200, zero frames of output). " +
            "This usually means the account hit its usage limit or the request was rejected. " +
            "Check cursor.com usage, or try another Cursor credential.",
        ),
        { errorClass: "permanent" },
      ),
    }
  }

  private openMessage(): CanonicalEvent[] {
    if (this.started) return []
    this.started = true
    return [
      {
        type: "message_start",
        messageId: this.messageId,
        modelId: this.opts.modelId,
        initialUsage: cursorUsageToCanonical(this.usageState),
      },
    ]
  }

  private closeText(): CanonicalEvent[] {
    if (!this.textOpen) return []
    this.textOpen = false
    return [{ type: "text_stop", index: this.textIndex }]
  }

  private closeThinking(): CanonicalEvent[] {
    if (!this.thinkingOpen) return []
    this.thinkingOpen = false
    return [{ type: "thinking_stop", index: this.thinkingIndex }]
  }

  private emitToolUseStop(): CanonicalEvent[] {
    if (this.pendingToolIndex === undefined || !this.pendingToolId || !this.pendingToolName) {
      return []
    }
    const input = this.pendingToolInput ?? {}
    const out: CanonicalEvent[] = [
      {
        type: "tool_use_input_delta",
        index: this.pendingToolIndex,
        partialJson: JSON.stringify(input),
      },
      {
        type: "tool_use_stop",
        index: this.pendingToolIndex,
        input,
      },
    ]
    this.pendingToolIndex = undefined
    this.pendingToolId = undefined
    this.pendingToolName = undefined
    this.pendingToolInput = undefined
    return out
  }

  private finish(stopReason: "end_turn" | "tool_use"): CanonicalEvent[] {
    const receipts = cursorUsageReceipts(this.usageState)
    return [
      ...this.closeText(),
      ...this.closeThinking(),
      ...this.emitToolUseStop(),
      ...this.openMessage(),
      {
        type: "message_delta",
        stopReason,
        usage: cursorUsageToCanonical(this.usageState),
        ...(receipts ? { receipts } : {}),
      },
      { type: "message_stop" },
    ]
  }

  /** True when `exec` is the request `known` again, and its answer is there. */
  private isRepeat(
    known: HostCall | Uint8Array,
    exec: DecodedExecMcpArgs,
    payload: Uint8Array,
  ): boolean {
    if (known instanceof Uint8Array) return isDeepStrictEqual(known, payload)
    return (
      known.result !== undefined && hasRawId(known, exec.toolCallId) && sameRequest(known, exec)
    )
  }

  /**
   * A second reply on an exec number would answer the first call. So a
   * different call with the same number stops the reply, with no retry.
   */
  private execNumberError(execNumber: number): CanonicalEvent {
    return {
      type: "stream_error",
      retryable: false,
      category: "api",
      upstreamType: "cursor_exec_number_reused",
      cause: tagUpstreamError(
        new Error(
          `Cursor used exec number ${execNumber} for two different requests. ` +
            "The second request did not run. Send a new prompt to continue.",
        ),
        { errorClass: "permanent" },
      ),
    }
  }

  /**
   * The result for an exec that the host must not run, or `undefined` for a
   * new call. The server waits for a result on each exec number, so an exec
   * that does not run must also get one.
   */
  private answerWithoutRun(exec: DecodedExecMcpArgs, payload: Uint8Array): ExecResult | undefined {
    const rawId = exec.toolCallId
    const reject = (text: string): ExecResult => {
      cursorBidiLog("translate.exec-rejected", { id: exec.id, text })
      this.execNumbers.set(exec.id, payload)
      return notRun(text)
    }
    if (!rawId.trim() || !sameCallId(rawId, rawId))
      return reject("The tool call has no tool call id.")
    const hostId = sanitizeToolUseToken(rawId, "tool")
    // The ids first, in all the Runs of the turn: the history of the host has
    // these calls, so a different call must not get one of their ids.
    const calls = [...new Set([...this.hostCalls, ...(this.opts.turnCalls ?? [])])]
    const same = calls.find((c) => hasRawId(c, rawId))
    if (!same && !calls.some((c) => c.hostId === hostId)) return undefined
    if (!same?.result || !sameRequest(same, exec)) {
      return reject("A different tool call already used this tool call id.")
    }
    cursorBidiLog("translate.repeated-call", { id: exec.id, hostId })
    if (!same.rawIds.includes(rawId)) same.rawIds.push(rawId)
    this.execNumbers.set(exec.id, same)
    return same.result
  }

  private emitExecMcpToolUse(exec: DecodedExecMcpArgs): CanonicalEvent[] {
    const rawName = exec.maToolName ?? exec.toolName
    if (!rawName) return []
    const rawId = exec.toolCallId
    // Core adapter-legacy rejects ids/names outside [a-zA-Z0-9_-]{1,64}.
    const id = sanitizeToolUseToken(rawId, "tool")
    const name = sanitizeToolUseToken(rawName, "Tool")
    // Host tool_result matching uses pending.toolCallId (bidi-run continue).
    // Wire mcp_result correlation uses pending.id, not this string.
    exec.hostToolCallId = id
    exec.toolCallId = id
    exec.maToolName = name
    const call = { rawIds: [rawId], hostId: id, tool: rawName, input: exec.input ?? {} }
    this.hostCalls.push(call)
    this.opts.turnCalls?.push(call)
    this.execNumbers.set(exec.id, call)
    cursorBidiLog("emit-exec-tool-use", {
      toolName: name,
      toolCallId: id,
      rawToolCallId: rawId,
      sanitized: id !== rawId || name !== rawName,
      hasInput: exec.input != null,
      inputKeys: exec.input ? Object.keys(exec.input) : [],
      inputPreview: exec.input ? JSON.stringify(exec.input).slice(0, 200) : "(none)",
    })
    const idx = this.blockIndex++
    this.sawToolUse = true
    return [
      ...this.openMessage(),
      ...this.closeText(),
      ...this.closeThinking(),
      { type: "tool_use_start", index: idx, id, name },
      {
        type: "tool_use_input_delta",
        index: idx,
        partialJson: JSON.stringify(exec.input ?? {}),
      },
      { type: "tool_use_stop", index: idx, input: exec.input ?? {} },
      ...this.finish("tool_use"),
    ]
  }

  private handleMcpToolCall(
    call: DecodedCursorMcpToolCall | undefined,
    phase: "started" | "completed",
  ): { events: CanonicalEvent[]; pause: boolean } {
    if (!call) return { events: [], pause: false }
    if (call.builtinOneof && call.builtinOneof !== "mcpToolCall") {
      cursorBidiLog("translate.skip-native-tool", { builtin: call.builtinOneof })
      return { events: [], pause: false }
    }
    // Bidi: only exec_server_message (field 2) drives tool execution.
    // interaction_update tool_call_* frames are UI-only duplicates.
    cursorBidiLog("translate.skip-interaction-tool", { phase, tool: call.toolName })
    return { events: [], pause: false }
  }

  private handleServerPayload(payload: Uint8Array): {
    events: CanonicalEvent[]
    turnEnded: boolean
    pauseForToolUse: boolean
  } {
    const events: CanonicalEvent[] = []
    let pauseForToolUse = false
    for (const ev of extractServerTextEvents(payload)) {
      applyCursorUsageEvent(this.usageState, ev)
      if (
        ev.kind === "heartbeat" ||
        ev.kind === "token_delta" ||
        ev.kind === "conversation_checkpoint_update" ||
        ev.kind === "model_call_completed" ||
        ev.kind === "summary" ||
        ev.kind === "summary_started" ||
        ev.kind === "summary_completed" ||
        ev.kind === "interaction_query"
      ) {
        continue
      }
      if (ev.kind === "tool_call_started") {
        const tool = this.handleMcpToolCall(ev.toolCall, "started")
        events.push(...tool.events)
        if (tool.pause) pauseForToolUse = true
        continue
      }
      if (ev.kind === "tool_call_completed") {
        const tool = this.handleMcpToolCall(ev.toolCall, "completed")
        events.push(...tool.events)
        if (tool.pause) pauseForToolUse = true
        continue
      }
      if (ev.kind === "text_delta" && ev.text) {
        events.push(...this.openMessage())
        events.push(...this.closeThinking())
        if (!this.textOpen) {
          this.textIndex = this.blockIndex++
          this.textOpen = true
          events.push({ type: "text_start", index: this.textIndex })
        }
        events.push({ type: "text_delta", index: this.textIndex, text: ev.text })
      } else if (ev.kind === "thinking_delta" && ev.text) {
        events.push(...this.openMessage())
        events.push(...this.closeText())
        if (!this.thinkingOpen) {
          this.thinkingIndex = this.blockIndex++
          this.thinkingOpen = true
          events.push({ type: "thinking_start", index: this.thinkingIndex })
        }
        events.push({ type: "thinking_delta", index: this.thinkingIndex, text: ev.text })
      } else if (ev.kind === "turn_ended") {
        events.push(...this.finish(this.sawToolUse ? "tool_use" : "end_turn"))
        return { events, turnEnded: true, pauseForToolUse: this.sawToolUse }
      } else {
        cursorBidiLog("translate.skip", { kind: ev.kind, rawField: ev.rawField })
      }
    }
    return { events, turnEnded: false, pauseForToolUse }
  }
}

/**
 * Translate bidi Connect envelopes into canonical events (one-shot async iterable).
 * Prefer {@link CursorBidiEnvelopeTranslator} when resuming the same wire across runs.
 */
export async function* translateCursorBidiEnvelopes(
  envelopes: AsyncIterable<ConnectEnvelope>,
  opts: TranslateCursorBidiOpts,
): AsyncGenerator<CanonicalEvent> {
  const translator = new CursorBidiEnvelopeTranslator(opts)
  for await (const frame of envelopes) {
    const { events, streamEnded, pauseForToolUse } = translator.push(frame)
    for (const event of events) yield event
    if (pauseForToolUse || streamEnded) return
  }
  for (const event of translator.finishOnClose()) yield event
}
