/**
 * Connect frames → AsyncIterable of CanonicalEvent.
 *
 * Maps text_delta → text_start/delta/stop, thinking_delta → thinking_*,
 * tool_call_* → tool_use_* + stopReason tool_use (MA executes tools).
 *
 * @module llm/providers/cursor/response-stream
 */

import { isDeepStrictEqual } from "node:util"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import { tagUpstreamError } from "@minimal-agent/core/plugin-api/llm/errors"

import { moreSpecificCallId, sameCallId } from "./call-id.ts"
import type { ConnectEnvelope } from "./connect/stream.ts"
import { ConnectFrameReader, parseConnectFrames } from "./connect/stream.ts"
import {
  applyCursorUsageEvent,
  type CursorUsageState,
  cursorUsageReceipts,
  cursorUsageToCanonical,
  hasTokenCount,
} from "./cursor-usage.ts"
import {
  classifyConnectCode,
  connectEndStreamCause,
  cutStreamError,
  emptyStreamError,
} from "./error-class.ts"
import {
  type CursorServerEvent,
  extractServerTextEvents,
  parseConnectEndStreamError,
} from "./proto/agent-run.ts"

/**
 * Longest wait for the arguments of a tool call that started without them.
 * Provisional: set the final value from recorded times of the unary path.
 */
export const CURSOR_TOOL_CALL_TIMEOUT_MS = 30_000

/**
 * Longest silence after an exec request that names no open tool call, for example
 * `mcp_state_exec_args`. Only text and thinking start it again. The unary wire cannot answer it, so the server can
 * wait forever and send heartbeats. Provisional, as the limit above.
 */
export const CURSOR_EXEC_TIMEOUT_MS = 30_000

/** The time source of the deadlines. `now` must never go back. */
export type StreamClock = {
  now: () => number
  setTimeout: (run: () => void, ms: number) => unknown
  clearTimeout: (id: unknown) => void
}

const SYSTEM_CLOCK: StreamClock = {
  now: () => performance.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
}

export type TranslateCursorStreamOpts = {
  modelId: string
  messageId?: string
  /** Close the connection. Called when a deadline ends the reply, also during a read. */
  cancel?: () => void
  /** The abort signal of the request. An abort can show as a clean end of the body. */
  signal?: AbortSignal
  /** Test seam. Default: the system clock. */
  clock?: StreamClock
}

/**
 * What the server says about a call. A field that is absent is `undefined`.
 * `id` is the raw wire id: compare it only with `sameCallId`.
 */
type CallIdentity = { id?: string; name?: string; provider?: string }

type ToolInput = Record<string, unknown>

/** One tool call of the reply. It is open until its arguments came. */
type ToolCall = CallIdentity & {
  index: number
  hostId: string
  open: boolean
  deadline: number
  input?: ToolInput
  /** Its first event was its completion, so the server goes on after its exec request. */
  completedFirst?: boolean
}

/**
 * A call that did not start for the host: its kind is unknown, or its exec
 * request came first. It is open until its completion. `input` is present only
 * for an MCP exec request, and it can be empty.
 */
type OtherCall = CallIdentity & { open: boolean; input?: ToolInput }

/**
 * An exec request with no reply. The completion of each call in `calls` ends it.
 * The server can complete an MCP call later (`isMcp`). It never gets the answer
 * to a request of a different kind on this path.
 */
type WaitingExec = {
  name: string
  calls: OtherCall[]
  deadline: number
  isMcp: boolean
}

const hasInput = (input: ToolInput | undefined): input is ToolInput =>
  input !== undefined && Object.keys(input).length > 0

/** A wire id, or `undefined` when it has no text. */
function wireId(raw: string | undefined): string | undefined {
  return raw?.trim() ? raw : undefined
}

/**
 * The id for the host, from the first segment of the wire id, as on the bidi
 * path. The host permits only `[a-zA-Z0-9_-]{1,64}`, so two wire ids can give
 * the same host id. Never use it to find a call.
 */
function hostCallId(id: string): string {
  const first = id.split(/[\r\n\0]+/).find((segment) => segment.trim()) ?? id
  return first
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .slice(0, 64)
}

const TIMED_OUT = Symbol("cursor-stream-timeout")

/** True when no field that both sides have is different. */
function sameTool(a: CallIdentity, b: CallIdentity): boolean {
  const agrees = (x: string | undefined, y: string | undefined) => !x || !y || x === y
  return agrees(a.name, b.name) && agrees(a.provider, b.provider)
}

/** True when the two can be one call: the same tool, and no different wire id. */
function canBeSameCall(a: CallIdentity, b: CallIdentity): boolean {
  return sameTool(a, b) && (!a.id || !b.id || sameCallId(a.id, b.id))
}

/**
 * Translate a Connect response byte stream into canonical events.
 *
 * The unary wire cannot answer the server. So after a request that the server
 * waits on, the step must end: with the call that it names, or with an error.
 * A call that started with no arguments waits for them for a fixed time only,
 * and so does a request that names no call.
 */
export async function* translateCursorStream(
  chunks: AsyncIterable<Uint8Array>,
  opts: TranslateCursorStreamOpts,
): AsyncGenerator<CanonicalEvent> {
  const clock = opts.clock ?? SYSTEM_CLOCK
  const reader = new ConnectFrameReader()
  const messageId = opts.messageId ?? crypto.randomUUID()
  let started = false
  let textOpen = false
  let thinkingOpen = false
  let textIndex = 0
  let thinkingIndex = 0
  let blockIndex = 0
  let sawTurnEnded = false
  /** The calls of this reply. An index in this list is not a block index. */
  const calls: ToolCall[] = []
  const otherCalls: OtherCall[] = []
  let waitingExecs: WaitingExec[] = []
  let sawToolUse = false
  /** A started call got its arguments. The step ends when no other call is open. */
  let toolStepReady = false
  /** The server waits for the result of a call, so no more input can come. */
  let serverWaits = false
  /** The reply ended with an error event. */
  let failed = false
  let sawUsage = false
  const usageState: CursorUsageState = {}

  const openMessage = function* (): Generator<CanonicalEvent> {
    if (started) return
    started = true
    yield {
      type: "message_start",
      messageId,
      modelId: opts.modelId,
      initialUsage: cursorUsageToCanonical(usageState),
    }
  }

  const closeText = function* (): Generator<CanonicalEvent> {
    if (!textOpen) return
    yield { type: "text_stop", index: textIndex }
    textOpen = false
  }

  const closeThinking = function* (): Generator<CanonicalEvent> {
    if (!thinkingOpen) return
    yield { type: "thinking_stop", index: thinkingIndex }
    thinkingOpen = false
  }

  const hasOpenCall = () => calls.some((c) => c.open)

  const startCall = function* (
    identity: CallIdentity & { name: string },
  ): Generator<CanonicalEvent, ToolCall> {
    yield* openMessage()
    const deadline = clock.now() + CURSOR_TOOL_CALL_TIMEOUT_MS
    const hostId = identity.id ? hostCallId(identity.id) : crypto.randomUUID()
    const call: ToolCall = { ...identity, index: blockIndex++, hostId, open: true, deadline }
    calls.push(call)
    sawToolUse = true
    yield { type: "tool_use_start", index: call.index, id: hostId, name: identity.name }
    return call
  }

  const stopCall = function* (call: ToolCall, input: ToolInput = {}): Generator<CanonicalEvent> {
    call.open = false
    call.input = input
    yield {
      type: "tool_use_input_delta",
      index: call.index,
      partialJson: JSON.stringify(input),
    }
    yield { type: "tool_use_stop", index: call.index, input }
  }

  /**
   * End the reply with an error, so that no call of it runs. A retry sends the
   * same request, so the error is permanent, except when only time went by
   * (`retryable`).
   */
  const failStep = function* (
    problem: string,
    code = "cursor_tool_call_mismatch",
    retryable = false,
  ): Generator<CanonicalEvent> {
    failed = true
    yield {
      type: "stream_error",
      retryable,
      category: retryable ? "timeout" : "api",
      upstreamType: code,
      cause: tagUpstreamError(
        new Error(
          `Cursor ${problem}. No tool call of this reply was run. ` +
            "Remove MA_CURSOR_BIDI=0 to use the default bidi connection.",
        ),
        { errorClass: retryable ? "transient" : "permanent" },
      ),
    }
  }

  /**
   * The call that an event names. A wire id matches only the same wire id.
   * When one side has no id, only one call can match, by tool. A closed call
   * counts too: the event can be a late one for it. Two or more matches, or an
   * id with a different tool, are a `conflict`. So is a new wire id with the
   * host id of a different call: the host could not tell the two calls and
   * their results apart.
   */
  const findCall = (
    event: CallIdentity,
    phase?: "started" | "completed",
  ): ToolCall | "conflict" | undefined => {
    const { id } = event
    if (id) {
      const known = calls.filter((c) => c.id && sameCallId(c.id, id))
      if (known.length > 1) return "conflict"
      if (known[0]) return sameTool(known[0], event) ? known[0] : "conflict"
      if (calls.some((c) => c.hostId === hostCallId(id))) return "conflict"
      // A start with an id is not the call that started with none.
      if (phase === "started") return undefined
    }
    const matches = calls.filter((c) => !(id && c.id) && sameTool(c, event))
    return matches.length > 1 ? "conflict" : matches[0]
  }

  const finishMessage = function* (stopReason: "end_turn" | "tool_use"): Generator<CanonicalEvent> {
    yield* closeText()
    yield* closeThinking()
    // An open call gets no stop here: its arguments never came, so the host
    // must not run it.
    yield* openMessage()
    const receipts = cursorUsageReceipts(usageState)
    yield {
      type: "message_delta",
      stopReason,
      usage: cursorUsageToCanonical(usageState),
      ...(receipts ? { receipts } : {}),
    }
    yield { type: "message_stop" }
  }

  const findOtherCalls = (id: string) => otherCalls.filter((c) => c.id && sameCallId(c.id, id))

  /**
   * Note an event of a call that did not start for the host. Its completion
   * ends the requests for it. A short id can match two calls: then nothing
   * changes, and the deadlines stay.
   */
  const noteOtherCall = (id: string | undefined, phase: "started" | "completed") => {
    if (!id) return
    const [known, ...more] = findOtherCalls(id)
    if (more.length > 0) return
    if (known?.id) known.id = moreSpecificCallId(known.id, id)
    if (phase === "started") {
      if (!known) otherCalls.push({ id, open: true })
      return
    }
    if (!known) return
    known.open = false
    waitingExecs = waitingExecs.filter((e) => e.calls.length === 0 || e.calls.some((c) => c.open))
  }

  /** True when an earlier event of the call has a different tool or input. */
  const contradicts = (c: OtherCall, event: CallIdentity, input: ToolInput | undefined) =>
    !sameTool(c, event) ||
    (hasInput(c.input) && hasInput(input) && !isDeepStrictEqual(c.input, input))

  /**
   * The MCP exec requests that came before this event and can be for its call.
   * When one side has no id, the tool decides, but not for a start: that can
   * be a new call.
   */
  const findRequests = (event: CallIdentity, phase: "started" | "completed") => {
    const requests = otherCalls.filter((c) => c.input)
    const { id } = event
    const named = id ? requests.filter((c) => c.id && sameCallId(c.id, id)) : []
    if (named.length > 0 || phase === "started") return named
    return requests.filter((c) => !(id && c.id) && sameTool(c, event))
  }

  /** True when a call that has its input gets a different one. An event with no input is not. */
  const contradictsInput = (call: ToolCall, input: ToolInput | undefined) =>
    !call.open && hasInput(input) && !isDeepStrictEqual(call.input, input)

  /**
   * True when an empty input would hide the input of an exec request that can
   * be for this call. Then nothing can tell if the call really has none.
   */
  const hidesInput = (call: CallIdentity, input: ToolInput | undefined) =>
    !hasInput(input) && otherCalls.some((c) => hasInput(c.input) && canBeSameCall(c, call))

  /**
   * True when `request` is not clearly the request for `call`. An event with a
   * short id or with none can match the two, and they can still be different
   * calls. The request can also be for a different call of the reply.
   */
  const isUnclearRequest = (request: OtherCall, call: ToolCall | undefined, copiesInput: boolean) =>
    (call !== undefined && !canBeSameCall(request, call)) ||
    (copiesInput && calls.some((c) => c !== call && canBeSameCall(request, c)))

  const TWO_INPUTS = "gave one tool call two different tools or inputs"

  const handleToolCall = function* (
    ev: CursorServerEvent,
    phase: "started" | "completed",
  ): Generator<CanonicalEvent> {
    const call = ev.toolCall
    const id = wireId(ev.callId)
    // A native built-in is not for the host. The tool filter headers should prevent it.
    const isMcp = !call?.builtinOneof || call.builtinOneof === "mcpToolCall"
    const name = isMcp ? (call?.maToolName ?? call?.toolName) : undefined
    if (!call || !name) {
      noteOtherCall(id, phase)
      return
    }
    const identity = { id, name, provider: call.providerIdentifier }
    const requests = findRequests(identity, phase)
    const request = requests[0]
    const found = findCall(identity, phase)
    // A start with no id can be a repeat or a new call. Nothing can tell.
    const unclear = phase === "started" && !identity.id && found !== undefined
    const copiesInput = !hasInput(call.input) && hasInput(request?.input)
    if (
      found === "conflict" ||
      unclear ||
      requests.length > 1 ||
      (request && isUnclearRequest(request, found, copiesInput))
    ) {
      yield* failStep(`sent a tool call (${name}) that does not match one open call`)
      return
    }
    // An event with no arguments does not replace those of the exec request.
    const input = copiesInput ? request?.input : call.input
    if (
      (id && findOtherCalls(id).some((c) => contradicts(c, identity, input))) ||
      (request && contradicts(request, identity, input)) ||
      (found && contradictsInput(found, input))
    ) {
      yield* failStep(TWO_INPUTS)
      return
    }
    // A start with no arguments and no request only opens the call.
    const isComplete = phase === "completed" || request !== undefined
    const fullId = found?.id && id ? moreSpecificCallId(found.id, id) : (id ?? found?.id)
    if (isComplete && !(found && !found.open) && hidesInput({ ...identity, id: fullId }, input)) {
      yield* failStep(
        `sent the tool call (${name}) and a request with arguments that can be for it`,
      )
      return
    }
    // From here the request belongs to this call only.
    if (request) {
      request.id ??= id
      identity.id ??= request.id
    }
    if (phase === "completed") noteOtherCall(identity.id, phase)
    // A short id can match two calls, so keep the more specific one.
    if (found && id) found.id = found.id ? moreSpecificCallId(found.id, id) : id
    // A late event for a call that has its arguments is a duplicate.
    if (found && !found.open) return

    if (phase === "started") {
      // After its exec request, a start with no arguments is complete too.
      const given = hasInput(input) || request !== undefined
      if (found && !given) return
      if (!found) {
        yield* openMessage()
        yield* closeText()
        yield* closeThinking()
      }
      const target = found ?? (yield* startCall(identity))
      if (given) {
        yield* stopCall(target, input)
        toolStepReady = true
      }
      return
    }

    // A completion has the full call. With no start, it is a call of its own.
    if (found) toolStepReady = true
    const target = found ?? (yield* startCall(identity))
    if (!found) target.completedFirst = true
    yield* stopCall(target, input)
  }

  /**
   * The server asks the client to run a call, and then waits for the result.
   * No start or completion can come after it. The call that it names gets its
   * arguments, and the step ends. The other open calls get no stop.
   * A request with no arguments is a call with an empty input.
   *
   * The reply goes on after a request for a call that is already complete, or
   * that did not start. It can be of an unknown kind, as `mcp_state_exec_args`
   * is. Then the server has a limited time for more text.
   */
  const handleServerRequest = function* (ev: CursorServerEvent): Generator<CanonicalEvent> {
    const exec = ev.execMcp
    const identity: CallIdentity = {
      id: wireId(exec?.toolCallId ?? ev.exec?.toolCallId),
      name: exec?.toolName || undefined,
      provider: exec?.providerIdentifier || undefined,
    }
    const waitForExec = () => {
      const { id } = identity
      // With no id and no tool, it is for one of the unknown calls that are open now.
      let named = otherCalls.filter((c) => c.open && !c.input)
      if (id || exec) {
        const known = id ? findOtherCalls(id) : []
        const call: OtherCall = known.length === 1 && known[0] ? known[0] : { open: true }
        if (known.length !== 1) otherCalls.push(call)
        call.open = true
        call.id = call.id && id ? moreSpecificCallId(call.id, id) : id
        call.name ??= identity.name
        call.provider ??= identity.provider
        if (exec && !hasInput(call.input)) call.input = exec.args
        named = [call]
      }
      waitingExecs.push({
        name: ev.exec?.name ?? "unknown",
        calls: named,
        deadline: clock.now() + CURSOR_EXEC_TIMEOUT_MS,
        isMcp: exec !== undefined,
      })
    }
    if (ev.kind === "exec_server_message" && !exec) {
      waitForExec()
      return
    }
    const found = exec ? findCall(identity) : undefined
    const open = found && found !== "conflict" && found.open ? found : undefined
    // An earlier request can be for this event too, and not for the open call.
    const isUnclear =
      exec &&
      open &&
      (hidesInput(open, exec.args) ||
        otherCalls.some(
          (c) =>
            c.input &&
            canBeSameCall(c, identity) &&
            !contradicts(c, identity, exec.args) &&
            !canBeSameCall(c, open),
        ))
    if (
      exec &&
      ((identity.id &&
        findOtherCalls(identity.id).some((c) => contradicts(c, identity, exec.args))) ||
        (found && found !== "conflict" && contradictsInput(found, exec.args)))
    ) {
      yield* failStep(TWO_INPUTS)
    } else if (isUnclear) {
      yield* failStep("waits for a reply to a request that can be for two tool calls")
    } else if (exec && found && found !== "conflict" && found.completedFirst) {
      const { id } = identity
      identity.id = found.id && id ? moreSpecificCallId(found.id, id) : (id ?? found.id)
      waitForExec()
    } else if (exec && found && found !== "conflict") {
      if (found.open) yield* stopCall(found, exec.args)
      serverWaits = true
    } else if (hasOpenCall() || found) {
      yield* failStep("waits for a reply to a request that matches no single open tool call")
    } else if (exec) {
      waitForExec()
    }
  }

  /** Text or thinking shows that the server does not wait for the answer to its requests. */
  const noteProgress = () => {
    for (const exec of waitingExecs) exec.deadline = clock.now() + CURSOR_EXEC_TIMEOUT_MS
  }

  const handleEvents = function* (events: CursorServerEvent[]): Generator<CanonicalEvent, boolean> {
    // Before all other events of the frame: the damaged call must not get lost.
    const fault = events.find((ev) => ev.fault)?.fault
    if (fault) yield* failStep(`sent a tool call that cannot be decoded (${fault})`)
    for (const ev of events) {
      if (failed) break
      applyCursorUsageEvent(usageState, ev)
      sawUsage ||= hasTokenCount(ev)
      const isToolEvent =
        ev.kind === "tool_call_started" ||
        ev.kind === "tool_call_completed" ||
        ev.kind === "exec_server_message" ||
        ev.kind === "interaction_query"
      // The rest of the frame is already here, but no other call can run.
      if (serverWaits && isToolEvent) continue
      if (
        ev.kind === "heartbeat" ||
        ev.kind === "token_delta" ||
        ev.kind === "conversation_checkpoint_update" ||
        ev.kind === "model_call_completed" ||
        ev.kind === "summary" ||
        ev.kind === "summary_started" ||
        ev.kind === "summary_completed"
      ) {
        continue
      }
      if (ev.kind === "tool_call_started") {
        yield* handleToolCall(ev, "started")
        continue
      }
      if (ev.kind === "tool_call_completed") {
        yield* handleToolCall(ev, "completed")
        continue
      }
      if (ev.kind === "exec_server_message" || ev.kind === "interaction_query") {
        yield* handleServerRequest(ev)
        continue
      }
      if (ev.kind === "text_delta" && ev.text) {
        noteProgress()
        yield* openMessage()
        yield* closeThinking()
        if (!textOpen) {
          textIndex = blockIndex++
          textOpen = true
          yield { type: "text_start", index: textIndex }
        }
        yield { type: "text_delta", index: textIndex, text: ev.text }
      } else if (ev.kind === "thinking_delta" && ev.text) {
        noteProgress()
        yield* openMessage()
        yield* closeText()
        if (!thinkingOpen) {
          thinkingIndex = blockIndex++
          thinkingOpen = true
          yield { type: "thinking_start", index: thinkingIndex }
        }
        yield { type: "thinking_delta", index: thinkingIndex, text: ev.text }
      } else if (ev.kind === "turn_ended") {
        sawTurnEnded = true
        yield* finishMessage(sawToolUse ? "tool_use" : "end_turn")
      }
    }
    return serverWaits || (toolStepReady && !hasOpenCall())
  }

  /** Each open call and each exec request that waits, the first deadline first. */
  const waiting = () =>
    [
      ...calls
        .filter((c) => c.open)
        .map((c) => ({
          deadline: c.deadline,
          problem: `started the tool call ${c.name} but sent no arguments for it in ${CURSOR_TOOL_CALL_TIMEOUT_MS / 1000} s`,
          code: "cursor_tool_call_timeout",
          retryable: true,
        })),
      ...waitingExecs.map((exec) => ({
        deadline: exec.deadline,
        problem: `sent the request ${exec.name}, which this connection cannot answer, and then no text for ${CURSOR_EXEC_TIMEOUT_MS / 1000} s`,
        code: "cursor_exec_timeout",
        retryable: exec.isMcp,
      })),
    ].sort((a, b) => a.deadline - b.deadline)

  /**
   * The error for the items that expired. One that did not expire has no part
   * in it. A retry cannot help a permanent one, so that one wins.
   */
  const failExpired = function* (): Generator<CanonicalEvent> {
    const [first, ...rest] = waiting()
    if (!first) return
    // A timer can come a little early.
    const now = Math.max(clock.now(), first.deadline)
    const expired = [first, ...rest.filter((item) => item.deadline <= now)]
    const { problem, code, retryable } = expired.find((item) => !item.retryable) ?? first
    yield* failStep(problem, code, retryable)
  }

  const iterator = chunks[Symbol.asyncIterator]()
  /** True while a read has no result, or after a read failed. */
  let reading = false
  /** True after the end frame. */
  let ended = false

  /** Read one chunk, or give up at `deadline`. No timer stays after it. */
  const readUntil = async (deadline: number | undefined) => {
    const wait = deadline === undefined ? undefined : deadline - clock.now()
    if (wait !== undefined && wait <= 0) return TIMED_OUT
    reading = true
    const read = iterator.next()
    let timer: unknown
    try {
      const next =
        wait === undefined
          ? await read
          : await Promise.race([
              read,
              new Promise<typeof TIMED_OUT>((resolve) => {
                timer = clock.setTimeout(() => resolve(TIMED_OUT), wait)
              }),
            ])
      if (next === TIMED_OUT) read.catch(() => {})
      else reading = false
      return next
    } finally {
      if (wait !== undefined) clock.clearTimeout(timer)
    }
  }

  try {
    while (true) {
      const next = await readUntil(waiting()[0]?.deadline)
      if (next === TIMED_OUT) {
        opts.cancel?.()
        yield* failExpired()
        return
      }
      if (next.done) break
      for (const frame of reader.push(next.value)) {
        const endAfterTool = yield* handleFrame(frame, handleEvents)
        if (failed) return
        if (endAfterTool || sawTurnEnded) {
          if (endAfterTool && !sawTurnEnded) {
            yield* finishMessage("tool_use")
          }
          return
        }
        // Nothing comes after the last frame. Do not wait for the server to close.
        ended ||= frame.endStream
        // `handleFrame` already gave the error of the server.
        if (ended && parseConnectEndStreamError(frame.payload)) return
      }
      if (ended) break
    }
  } finally {
    // A generator queues `return` behind a read that is pending. Do not wait
    // for that read: `cancel` closes the connection and settles it.
    const closed = Promise.resolve(iterator.return?.())
    if (reading) closed.catch(() => {})
    else await closed
  }

  // Only `turn_ended` and a complete tool step end a reply, and they return above.
  if (opts.signal?.aborted) throw opts.signal.reason
  yield* closeText()
  yield* closeThinking()
  if (!started) {
    yield emptyStreamError()
    return
  }
  // The tokens are billed. A null reason and no `message_stop`: not complete.
  const usage = cursorUsageToCanonical(usageState)
  if (sawUsage) yield { type: "message_delta", stopReason: null, usage }
  yield cutStreamError(true, ended)
}

function* handleFrame(
  frame: ConnectEnvelope,
  handleEvents: (events: CursorServerEvent[]) => Generator<CanonicalEvent, boolean>,
): Generator<CanonicalEvent, boolean> {
  if (frame.endStream) {
    const parsed = parseConnectEndStreamError(frame.payload)
    if (parsed) {
      const cause = connectEndStreamCause(parsed.code, parsed.message)
      yield {
        type: "stream_error",
        retryable: classifyConnectCode(parsed.code).retryable,
        category: categoryFromConnectCode(parsed.code),
        upstreamType: (parsed.code ?? "connect_end_stream").slice(0, 200),
        cause,
      }
    }
    return false
  }
  if (frame.payload.length === 0) return false
  return yield* handleEvents(extractServerTextEvents(frame.payload))
}

/** Map Connect error codes onto canonical stream_error categories. */
function categoryFromConnectCode(
  code: string | undefined,
): NonNullable<Extract<CanonicalEvent, { type: "stream_error" }>["category"]> {
  if (!code) return "api"
  const c = code.toLowerCase()
  if (c.includes("unauth") || c.includes("permission") || c.includes("forbidden")) return "auth"
  if (c.includes("resource_exhausted") || c.includes("rate")) return "rate_limit"
  if (c.includes("unavailable") || c.includes("overloaded")) return "overloaded"
  if (c.includes("deadline") || c.includes("timeout") || c.includes("canceled")) return "timeout"
  return "api"
}

/**
 * Translate a complete offline Connect response buffer (fixture tests).
 */
export async function* translateCursorStreamBuffer(
  buf: Uint8Array,
  opts: TranslateCursorStreamOpts,
): AsyncGenerator<CanonicalEvent> {
  async function* frames(): AsyncGenerator<Uint8Array> {
    yield buf
  }
  void parseConnectFrames
  yield* translateCursorStream(frames(), opts)
}
