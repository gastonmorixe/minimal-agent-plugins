/**
 * Bidirectional AgentService/Run orchestration (tool loop on one h2 stream).
 *
 * Uses the host NetworkClient with `keepRequestOpen` so net-dbg, activity
 * observers, and Http2Transport session pooling all apply.
 *
 * @module llm/providers/cursor/bidi-run
 */

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import type { SidebandApi } from "@minimal-agent/core/plugin-api/types/sideband"

import { cursorBidiLog } from "./bidi-debug.ts"
import {
  extractTrailingFollowUpUserText,
  extractTrailingToolResults,
  requestHasToolResultContinuation,
  toolResultToWireText,
  trailingToolTurnWasAborted,
} from "./bidi-tool-results.ts"
import {
  type CursorTurn,
  cursorTurnFor,
  type ExecResult,
  endCursorTurn,
  newCursorTurn,
  watchCursorTurn,
} from "./bidi-turn.ts"
import { openCursorBidiWire } from "./connect/bidi-wire.ts"
import {
  clearCursorCarryState,
  fingerprintMessages,
  setCursorCarryState,
} from "./conversation-carry.ts"
import {
  type CursorBidiSession,
  clearCursorBidiSession,
  closeCursorBidiTurn,
  getCursorBidiSession,
  setCursorBidiSession,
  turnAbortError,
} from "./cursor-bidi-session.ts"
import { buildCursorToolWirePolicy, cursorToolsEnabledOnWire } from "./cursor-tool-policy.ts"
import type { ModelView } from "./lib/host-types.ts"
import type { NetworkClient } from "./lib/net-types.ts"
import { resolveCursorMcpExec } from "./mcp-exec-guard.ts"
import {
  encodeAgentClientMessageConversationAction,
  extractCheckpointBytes,
  extractServerTextEvents,
} from "./proto/agent-run.ts"
import {
  encodeAgentClientMessageExecResult,
  encodeAgentClientMessageExecStreamClose,
  encodeAgentClientMessageExecThrow,
  encodeShellStreamExecFrames,
} from "./proto/client-message.ts"
import {
  decodeAgentServerMcpState,
  encodeAgentClientMcpStateResult,
} from "./proto/exec-mcp-state.ts"
import {
  type DecodedExecMcpArgs,
  decodeAgentServerExec,
  decodeAgentServerExecId,
  decodeAgentServerMessage,
  findUnsupportedExec,
} from "./proto/exec-server-decode.ts"
import { decodeInteractionQuery, encodeInteractionRejection } from "./proto/interaction-query.ts"
import {
  type CursorBlobStore,
  decodeKvServerMessage,
  encodeAgentClientMessageKvReply,
} from "./proto/kv.ts"
import { hasCutRequest, hasDamagedRequestId } from "./proto/request-id.ts"
import { resolveCursorWireAgentMode } from "./request-body.ts"
import { CursorBidiEnvelopeTranslator, damagedRequestError } from "./response-stream-bidi.ts"

export type CursorBidiRunOpts = {
  url: string
  headers: Record<string, string>
  initialRunBody: Uint8Array
  signal?: AbortSignal
  /**
   * The signal of the whole turn (`RunContext.turnSignal`). `signal` is for one
   * attempt and does not abort while a tool runs. Absent with an older core.
   */
  turnSignal?: AbortSignal
  sessionId: string
  modelId: string
  networkClient: NetworkClient
  /**
   * Blobs from the carried conversation (conversation-carry.ts). The server
   * fetches earlier turn data with get_blob, so the store starts with them.
   */
  carryBlobs?: CursorBlobStore
  /**
   * The session sideband API (`RunContext.sideband`). The tool result text
   * loses its harness tags with it. Absent: the text goes unchanged.
   */
  sideband?: SidebandApi
}

/**
 * Save the server conversation state after a clean turn end, so the next fresh
 * Run can send it back instead of folding the transcript into text.
 */
function saveCarry(session: CursorBidiSession): void {
  const carry = session.carry
  if (!carry?.checkpoint) return
  setCursorCarryState(carry.hostSessionId, {
    checkpoint: carry.checkpoint,
    blobs: session.blobStore,
    coveredCount: carry.messages.length,
    fingerprint: fingerprintMessages(carry.messages),
  })
  cursorBidiLog("carry.saved", {
    coveredCount: carry.messages.length,
    checkpointBytes: carry.checkpoint.byteLength,
    blobCount: session.blobStore.size,
  })
}

/** Turn ended in error or was abandoned: the stored state no longer matches. */
function dropCarry(session: CursorBidiSession): void {
  if (session.carry) clearCursorCarryState(session.carry.hostSessionId)
}

/**
 * Whether this request should use the bidi wire (vs unary NetworkClient).
 *
 * Tool-less requests (context compaction, titles, summaries) need bidi too: the
 * server sends KvServerMessage set_blob and waits for the ack before
 * turn_ended, and only the bidi wire can answer. On the unary path those turns
 * hung until the host watchdog (live, 2026-09-28).
 */
export function shouldUseCursorBidi(_req: CanonicalRequest, networkClient?: unknown): boolean {
  if (process.env.MA_CURSOR_BIDI === "0") return false
  return Boolean(networkClient)
}

/**
 * Write a read-loop ack (KV, interaction, mcp_state, exec throw). When the server
 * already closed its side, nothing waits for the ack, so skip it instead of
 * failing the turn on the envelopes still queued.
 */
function writeAck(session: CursorBidiSession, payload: Uint8Array): void {
  if (session.wire.isClosed()) {
    cursorBidiLog("read.ack-skipped-closed", { protoBytes: payload.length })
    return
  }
  session.wire.writeProto(payload)
}

/** The frames that answer an exec: its result, then `stream_close`. */
function execResultFrames(
  exec: Pick<DecodedExecMcpArgs, "id" | "nativeExecFieldNo">,
  result: ExecResult,
): Uint8Array[] {
  const resultOpts = {
    id: exec.id,
    // Cursor's own client only sets ExecClientMessage.id + result oneof
    // (not exec_id field 15). Sending exec_id can break correlation.
    execId: "",
    resultText: result.text,
    isError: result.isError,
    nativeExecFieldNo: exec.nativeExecFieldNo,
  }
  // shell_stream_args → multiple ShellStream events; everything else → one result.
  const payloads =
    exec.nativeExecFieldNo === 14
      ? encodeShellStreamExecFrames(resultOpts)
      : [encodeAgentClientMessageExecResult(resultOpts)]
  return [...payloads, encodeAgentClientMessageExecStreamClose(exec.id)]
}

/**
 * Why the open wire cannot take the tool results of `req`, or `undefined` when
 * it can. A new Run then gets the full history, and calls that still wait on
 * the old wire do not run.
 */
function staleSessionReason(session: CursorBidiSession, hasResult: boolean): string | undefined {
  if (!session.pendingExec) return "no-pending-exec"
  if (session.wire.isClosed()) return "wire-closed"
  if (!hasResult) return "result-of-other-call"
  return undefined
}

/** The result that the host gave for the pending exec, or `undefined`. */
function pendingResult(
  req: CanonicalRequest,
  session: CursorBidiSession,
  sideband: SidebandApi | undefined,
): ExecResult | undefined {
  const pending = session.pendingExec
  const match =
    pending &&
    extractTrailingToolResults(req.messages).find((r) => r.toolUseId === pending.toolCallId)
  if (!match) return undefined
  return { text: toolResultToWireText(match, sideband), isError: Boolean(match.isError) }
}

/**
 * Session key for a Run. Tool-less side calls (compaction, titles, summaries)
 * never pend an exec or continue, so each one gets a unique key: it never
 * closes an open tool session, or another tool-less run, on the same host id.
 */
function bidiSessionKeyFor(req: CanonicalRequest, sessionId: string): string {
  const base = sessionId || "default"
  return cursorToolsEnabledOnWire(req) ? base : `${base}:notools:${crypto.randomUUID()}`
}

/** The class that an adapter put on an error, if it did. */
const errorClassOf = (error: unknown): unknown =>
  (error as { errorClass?: unknown } | null | undefined)?.errorClass

/** True for an error whose retries core limits. */
const hasProviderCode = (error: unknown): boolean =>
  (error as { unknownProviderCode?: unknown } | null | undefined)?.unknownProviderCode !== undefined

/** True when the user stopped the turn, or the host stopped this attempt. */
const isAborted = (opts: CursorBidiRunOpts, turn: CursorTurn): boolean =>
  Boolean(opts.signal?.aborted || turn.signal?.aborted)

/**
 * Run Cursor AgentService/Run with bidi tool-result write when tools are enabled.
 *
 * This function owns the state of the turn. The state stays while core can send
 * the request again, and goes when the turn ends.
 */
export async function* runCursorBidi(
  req: CanonicalRequest,
  _model: ModelView,
  runOpts: CursorBidiRunOpts,
): AsyncGenerator<CanonicalEvent> {
  // Every later use (continue, read loop, clear) keys on opts.sessionId.
  const opts = { ...runOpts, sessionId: bidiSessionKeyFor(req, runOpts.sessionId) }
  const sessionKey = opts.sessionId
  const { turnSignal } = opts
  if (turnSignal?.aborted) throw turnAbortError()
  const continues = requestHasToolResultContinuation(req)
  const stopTurn = (stopped: CursorTurn) => {
    endCursorTurn(sessionKey, stopped)
    closeCursorBidiTurn(sessionKey, stopped)
  }
  let open = getCursorBidiSession(sessionKey)?.turn
  // The turn signal closed the session already. Only a core with no signal
  // needs the text mark.
  if (open && !turnSignal && continues && trailingToolTurnWasAborted(req.messages)) {
    cursorBidiLog("run.previous-turn-aborted", { sessionKey })
    stopTurn(open)
    open = undefined
  }
  const withTools = cursorToolsEnabledOnWire(req)
  const turn = withTools
    ? cursorTurnFor(sessionKey, turnSignal, continues, open)
    : newCursorTurn(turnSignal)
  if (open && open !== turn) endCursorTurn(sessionKey, open)
  if (withTools) watchCursorTurn(turn, () => stopTurn(turn))
  const attempt = ++turn.attempt

  let next: "ended" | "retry" | "unknown" = "unknown"
  /** What core does after a fault: `errorClass` is the class on the error. */
  const afterFault = (errorClass: unknown, retryable: boolean) => {
    // Core recovers first, and can then retry or stop. It does not tell which.
    if (errorClass === "recoverable") return "unknown"
    return retryable ? "retry" : "ended"
  }
  try {
    for await (const event of attemptCursorBidi(req, opts, turn, continues)) {
      if (event.type === "stream_error" && !isAborted(opts, turn)) {
        next = afterFault(errorClassOf(event.cause), event.retryable)
        // A cut reply with output: core keeps its text, or limits the retries.
        // It does not tell when it stops.
        if (hasProviderCode(event.cause)) next = "unknown"
        yield event
        return
      }
      yield event
    }
    if (!isAborted(opts, turn) && !getCursorBidiSession(sessionKey)) next = "ended"
  } catch (err) {
    const errorClass = errorClassOf(err)
    if (!isAborted(opts, turn)) next = afterFault(errorClass, errorClass !== "permanent")
    throw err
  } finally {
    // The host stopped the attempt, not the turn (its watchdog): it retries.
    if (opts.signal?.aborted) next = "retry"
    // The tool allowlist self-heal starts a new attempt before this one closes.
    if (turn.attempt === attempt) {
      if (next === "ended") endCursorTurn(sessionKey, turn)
      // The listener stays while a tool runs, and while core waits for a retry.
      else if (next === "unknown" && !getCursorBidiSession(sessionKey)) turn.unwatch?.()
    }
  }
}

/** One attempt: continue on the open wire, or open a new Run. */
async function* attemptCursorBidi(
  req: CanonicalRequest,
  opts: CursorBidiRunOpts,
  turn: CursorTurn,
  continues: boolean,
): AsyncGenerator<CanonicalEvent> {
  const sessionKey = opts.sessionId
  const existing = getCursorBidiSession(sessionKey)

  if (existing && continues) {
    const result = pendingResult(req, existing, opts.sideband)
    // Also when the wire closed: the tool ran, so it must not run again.
    if (result) existing.translator.recordResult(result)
    const stale = staleSessionReason(existing, result !== undefined)
    if (!stale && result) {
      cursorBidiLog("run.continue", { sessionKey })
      try {
        existing.turn = turn
        yield* continueBidiSession(req, existing, opts, result)
        return
      } catch (err) {
        // A terminal event can race this check. Do not leave a dead session
        // with pendingExec in the map, where every later continuation retries
        // the same closed wire until the process is restarted.
        clearCursorBidiSession(sessionKey, existing)
        throw err
      } finally {
        // As below: the host can stop reading at an error event.
        if (!existing.pendingExec) clearCursorBidiSession(sessionKey, existing)
      }
    }
    cursorBidiLog("run.continue-fresh-wire", { sessionKey, reason: stale })
    clearCursorBidiSession(sessionKey, existing)
  } else if (existing) {
    clearCursorBidiSession(sessionKey)
  }

  cursorBidiLog("run.open", { sessionKey })
  const wire = await openCursorBidiWire({
    url: opts.url,
    headers: opts.headers,
    initialRunBody: opts.initialRunBody,
    signal: opts.signal,
    networkClient: opts.networkClient,
  })
  if (turn.signal?.aborted) {
    wire.close()
    throw turnAbortError()
  }

  const conversationId = crypto.randomUUID()
  const envelopeGen = wire.envelopes(opts.signal)
  const mcpTools = buildCursorToolWirePolicy(req).mcpTools
  const translator = new CursorBidiEnvelopeTranslator({
    modelId: opts.modelId,
    // Unwrap CallDynamicTool / validate schemas before host tool_use.
    // Discovery and rejected bridge calls are answered above the translator.
    resolveExecMcp: (payload) => {
      const resolved = resolveCursorMcpExec(payload, mcpTools)
      if (!resolved || resolved.reply) return undefined
      return resolved.exec
    },
    turnCalls: turn.calls,
  })
  const session: CursorBidiSession = {
    wire,
    envelopeGen,
    translator,
    conversationId,
    turn,
    pendingExec: null,
    blobStore: new Map(opts.carryBlobs ?? []),
    mcpTools,
    // Tool-less side calls (compaction, titles) never touch the carry state.
    carry: cursorToolsEnabledOnWire(req)
      ? { hostSessionId: sessionKey || "default", messages: req.messages }
      : undefined,
  }
  setCursorBidiSession(sessionKey, session)

  try {
    yield* readBidiUntilPauseOrEnd(session, opts)
  } finally {
    // Runs on normal end, throw, and early return (the caller stops iterating:
    // Esc, a watchdog, a host retry). Only a tool pause with a pending exec
    // keeps the session, for the continuation. Anything else would leak an
    // open wire: tool-less keys are unique and never overwritten.
    if (!session.pendingExec) clearCursorBidiSession(sessionKey, session)
  }
}

async function* continueBidiSession(
  req: CanonicalRequest,
  session: CursorBidiSession,
  opts: CursorBidiRunOpts,
  result: ExecResult,
): AsyncGenerator<CanonicalEvent> {
  const pending = session.pendingExec
  // `staleSessionReason` checked this. No `await` is between the two.
  if (!pending) throw new Error("cursor bidi: tool results received but no pending exec")
  cursorBidiLog("continue.pending", {
    execId: pending.execId,
    execNumericId: pending.id,
    toolCallId: pending.toolCallId,
    toolName: pending.toolName,
  })
  const frames = execResultFrames(pending, result)
  cursorBidiLog("continue.write-mcp-result", {
    frameCount: frames.length,
    nativeExecFieldNo: pending.nativeExecFieldNo ?? null,
    bytes: frames.reduce((n, p) => n + p.length, 0),
    resultPreview: result.text.slice(0, 120),
  })

  // Host drained a mid-turn user prompt into this continuation (tool_results +
  // text). Official CLI writes AgentClientMessage.conversation_action on the
  // live stream (`queued_action`) via conversationActionManager, independent of
  // exec stream_close. Write the follow-up BEFORE closing the exec so Cursor
  // can preempt the in-flight turn instead of hanging after mcp_result.
  const followUpText = extractTrailingFollowUpUserText(req.messages)
  if (followUpText) {
    const conversationAction = encodeAgentClientMessageConversationAction({
      text: followUpText,
      modelId: opts.modelId,
      conversationId: session.conversationId,
      mode: resolveCursorWireAgentMode(req),
    })
    cursorBidiLog("continue.write-conversation-action", {
      bytes: conversationAction.length,
      preview: followUpText.slice(0, 120),
    })
    session.wire.writeProto(conversationAction)
  }

  // The wire now answers this longer transcript (tool result + any follow-up).
  if (session.carry) session.carry.messages = req.messages
  for (const frame of frames) session.wire.writeProto(frame)
  session.pendingExec = null
  session.translator.clearAfterMcpReply()

  cursorBidiLog("continue.read-after-mcp")
  yield* readBidiUntilPauseOrEnd(session, opts, cursorBidiContinueIdleMs())
}

/** Server heartbeat frames are 4 bytes. Anything larger counts as progress. */
const CURSOR_BIDI_HEARTBEAT_MAX_BYTES = 4

/** Default no-progress limit after a tool result is written on the open stream. */
const CURSOR_BIDI_CONTINUE_IDLE_DEFAULT_MS = 30_000

/**
 * How long a continuation may see no real server frame before we give up.
 * `MA_CURSOR_BIDI_CONTINUE_IDLE_MS=0` disables the guard.
 */
export function cursorBidiContinueIdleMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MA_CURSOR_BIDI_CONTINUE_IDLE_MS?.trim()
  if (raw === undefined || raw === "") return CURSOR_BIDI_CONTINUE_IDLE_DEFAULT_MS
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return CURSOR_BIDI_CONTINUE_IDLE_DEFAULT_MS
  return n
}

/** End the reply with `error` and close the connection. */
function* stopReply(
  sessionKey: string,
  session: CursorBidiSession,
  error: CanonicalEvent,
): Generator<CanonicalEvent> {
  dropCarry(session)
  clearCursorBidiSession(sessionKey, session)
  yield error
}

const IDLE_TIMEOUT = Symbol("cursor-bidi-idle-timeout")

/**
 * Wait for `pending`, or give up once `remainingMs` passes.
 * The timer is cleared as soon as `pending` settles.
 */
async function raceIdle<T>(
  pending: Promise<T>,
  remainingMs: number,
): Promise<T | typeof IDLE_TIMEOUT> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const idle = new Promise<typeof IDLE_TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(IDLE_TIMEOUT), Math.max(0, remainingMs))
  })
  try {
    return await Promise.race([pending, idle])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Read server frames until the turn ends or pauses for a tool call.
 *
 * The optional third argument is the idle guard in ms. When above 0, give up
 * after that long without a real (non-heartbeat) frame. Continuations use it:
 * after a tool result is written on the open stream there is no new HTTP
 * request, so the host watchdog stays in "pre-headers" for its full 120 s.
 */
async function* readBidiUntilPauseOrEnd(
  session: CursorBidiSession,
  opts: CursorBidiRunOpts,
  initialIdleGuardMs = 0,
): AsyncGenerator<CanonicalEvent> {
  let idleGuardMs = initialIdleGuardMs
  let lastProgressAt = Date.now()
  const sessionKey = opts.sessionId || "default"

  // envelopeGen is created once at open with attempt-1's AbortSignal. Each
  // continue is a new host attempt (new withStreamWatchdog AbortController).
  // Re-bind the *current* signal so TTFB/idle abort can close the keep-open
  // wire; otherwise a silent post-mcp read hangs forever (Heather 85ec33a8).
  const onAbort = () => {
    try {
      session.wire.close()
    } catch {
      /* ignore */
    }
  }
  if (opts.signal?.aborted) {
    onAbort()
    throw opts.signal.reason instanceof Error
      ? opts.signal.reason
      : new Error("cursor bidi: aborted")
  }
  opts.signal?.addEventListener("abort", onAbort, { once: true })

  try {
    while (true) {
      const pending = session.envelopeGen.next()
      const raced =
        idleGuardMs > 0
          ? await raceIdle(pending, idleGuardMs - (Date.now() - lastProgressAt))
          : await pending
      if (raced === IDLE_TIMEOUT) {
        cursorBidiLog("continue.idle-timeout", {
          idleGuardMs,
          silentMs: Date.now() - lastProgressAt,
        })
        onAbort()
        dropCarry(session)
        clearCursorBidiSession(sessionKey, session)
        // The abandoned next() settles once the wire closes. Ignore its outcome.
        pending.catch(() => {})
        yield {
          type: "stream_error",
          retryable: true,
          category: "timeout",
          // Must be a tag core's retry classifier knows ("stream_idle"), or the
          // host would surface this error instead of retrying with a fresh Run.
          upstreamType: "stream_idle",
          cause: new Error(
            `cursor bidi: no progress for ${Math.round(idleGuardMs / 1000)}s after the tool result was sent.`,
          ),
        }
        return
      }
      const next = raced
      if (!next.done && next.value.payload.length > CURSOR_BIDI_HEARTBEAT_MAX_BYTES) {
        lastProgressAt = Date.now()
      }
      cursorBidiLog("read.envelope-next", {
        done: next.done,
        payloadBytes: next.done ? 0 : next.value.payload.length,
        endStream: next.done ? false : next.value.endStream,
      })
      // After an abort, frames can still be in the queue. Do not read them.
      const aborted = isAborted(opts, session.turn)
      if (next.done || aborted) {
        cursorBidiLog("read.envelope-done", { aborted })
        // finishOnClose: zero-content stream is an error (usage cap), not silence.
        // A close without turn_ended is not a clean end: do not trust the state.
        dropCarry(session)
        for (const event of session.translator.finishOnClose(aborted)) {
          cursorBidiLog("read.event", { type: event.type })
          yield event
        }
        if (!session.pendingExec) clearCursorBidiSession(sessionKey)
        return
      }

      if (session.carry) {
        const checkpoint = extractCheckpointBytes(next.value.payload)
        if (checkpoint) session.carry.checkpoint = checkpoint
      }

      // The strict decode comes first. A request with a fault skips each fast
      // path below, because those can read a wrong exec number from it. The
      // translator then answers it or stops the reply.
      const { payload } = next.value
      const isDamaged = decodeAgentServerExec(payload)?.fault !== undefined

      // A KV request and an interaction query are not execs: check their id here.
      if (!isDamaged && hasDamagedRequestId(payload)) {
        cursorBidiLog("read.damaged-request-id")
        yield* stopReply(sessionKey, session, damagedRequestError("a request with a damaged id"))
        return
      }

      const kv = isDamaged ? undefined : decodeKvServerMessage(payload)
      if (kv) {
        cursorBidiLog("read.kv", {
          kind: kv.kind,
          id: kv.id,
          blobBytes: kv.kind === "set" ? kv.blobData.byteLength : 0,
        })
        writeAck(session, encodeAgentClientMessageKvReply(kv, session.blobStore))
        continue
      }

      // interaction_query (#7): the server waits for interaction_response (#6).
      // MA has no approval UI for Cursor-native flows, so reject instead of hanging.
      const query = isDamaged ? undefined : decodeInteractionQuery(payload)
      if (query) {
        cursorBidiLog("read.interaction-query", { id: query.id, queryField: query.queryField })
        writeAck(session, encodeInteractionRejection(query))
        continue
      }

      // mcp_state_exec_args (exec #36): the server asks which MCP servers and
      // tools the client has before it exposes them to the model. Unanswered,
      // the turn hangs and the model never sees MA tools.
      const mcpState = isDamaged ? undefined : decodeAgentServerMcpState(payload)
      if (mcpState) {
        cursorBidiLog("read.mcp-state", {
          id: mcpState.id,
          servers: mcpState.serverIdentifiers.join(","),
          kickOnly: mcpState.kickOnly,
          toolCount: session.mcpTools?.length ?? 0,
        })
        const taken = session.translator.noteOtherExec(mcpState.id, payload)
        if (taken) {
          yield* stopReply(sessionKey, session, taken)
          return
        }
        writeAck(
          session,
          encodeAgentClientMcpStateResult(
            mcpState,
            session.mcpTools ?? [],
            mcpState.serverIdentifiers,
          ),
        )
        writeAck(session, encodeAgentClientMessageExecStreamClose(mcpState.id))
        continue
      }

      // Any other exec MA cannot answer: reply like the official CLI does with
      // no handler (throw, then stream_close). Unanswered, the server waits
      // forever and heartbeats keep the stream open.
      const unsupported = isDamaged ? undefined : findUnsupportedExec(payload)
      if (unsupported) {
        const execId = decodeAgentServerExecId(payload)
        cursorBidiLog("read.exec-unsupported", {
          id: execId,
          fieldNo: unsupported.fieldNo,
          name: unsupported.name,
        })
        const taken = session.translator.noteOtherExec(execId, payload)
        if (taken) {
          yield* stopReply(sessionKey, session, taken)
          return
        }
        writeAck(
          session,
          encodeAgentClientMessageExecThrow(
            execId,
            `minimal-agent has no handler for server exec ${unsupported.name}`,
          ),
        )
        writeAck(session, encodeAgentClientMessageExecStreamClose(execId))
        continue
      }

      // MCP bridge / schema gate. GetDynamicTools and invalid CallDynamicTool
      // get a wire reply here. Valid CallDynamicTool unwraps for the translator
      // via resolveExecMcp. Assistant prose is never executed.
      const mcpResolved = isDamaged
        ? undefined
        : resolveCursorMcpExec(payload, session.mcpTools ?? [])
      if (mcpResolved?.reply) {
        const { exec, replyText, ok } = mcpResolved.reply
        cursorBidiLog("read.exec-mcp-bridge", {
          id: exec.id,
          toolName: exec.maToolName ?? exec.toolName,
          ok,
        })
        const taken = session.translator.noteOtherExec(exec.id, payload)
        if (taken) {
          yield* stopReply(sessionKey, session, taken)
          return
        }
        writeAck(
          session,
          encodeAgentClientMessageExecResult({
            id: exec.id,
            execId: exec.execId,
            resultText: replyText,
            isError: !ok,
          }),
        )
        writeAck(session, encodeAgentClientMessageExecStreamClose(exec.id))
        continue
      }

      // Nobody answered this request, and it has lost bytes. The translator
      // reports only a damaged tool call.
      if (!isDamaged && hasCutRequest(payload)) {
        cursorBidiLog("read.cut-request")
        yield* stopReply(sessionKey, session, damagedRequestError("a request that is not complete"))
        return
      }

      const { events, streamEnded, pauseForToolUse, reply } = session.translator.push(next.value)
      if (reply) {
        for (const frame of execResultFrames(reply.exec, reply.result)) writeAck(session, frame)
        // The server must go on now, as after a result from the host.
        session.translator.noteResultSent()
        idleGuardMs = cursorBidiContinueIdleMs()
        lastProgressAt = Date.now()
        continue
      }
      cursorBidiLog("read.translated", {
        eventCount: events.length,
        streamEnded,
        pauseForToolUse,
        eventTypes: events.map((e) => e.type).join(","),
      })
      let sawStreamError = false
      let sawToolUseDelta = false
      for (const event of events) {
        // One frame can have the end of the text and a tool call, and the user
        // can stop between the two events.
        if (isAborted(opts, session.turn)) {
          dropCarry(session)
          clearCursorBidiSession(sessionKey, session)
          return
        }
        cursorBidiLog("read.event", { type: event.type })
        if (event.type === "stream_error") {
          sawStreamError = true
          yield event
          continue
        }
        yield event
        if (event.type === "message_delta" && event.stopReason === "tool_use") {
          sawToolUseDelta = true
          session.pendingExec = session.translator.getPendingExec() ?? null
          if (!session.pendingExec) {
            cursorBidiLog("read.skip-tool-pause-no-exec")
            sawToolUseDelta = false
            continue
          }
        }
        if (event.type === "message_stop") {
          if (sawToolUseDelta && session.pendingExec) {
            // Tool-use pause: keep session alive for continuation.
            cursorBidiLog("read.pause-tool-use", {
              hasPendingExec: true,
              toolName: session.pendingExec.toolName,
            })
            return
          }
          if (sawStreamError) dropCarry(session)
          else saveCarry(session)
          clearCursorBidiSession(sessionKey)
          return
        }
      }
      if (sawStreamError) {
        dropCarry(session)
        clearCursorBidiSession(sessionKey)
        return
      }

      if (pauseForToolUse) {
        session.pendingExec = session.translator.getPendingExec() ?? null
        if (!session.pendingExec) {
          cursorBidiLog("read.skip-tool-pause-no-exec")
          continue
        }
        cursorBidiLog("read.pause-tool-use", { hasPendingExec: true })
        return
      }

      if (streamEnded) {
        saveCarry(session)
        clearCursorBidiSession(sessionKey)
        return
      }
    }
  } finally {
    opts.signal?.removeEventListener("abort", onAbort)
  }
}

/** Decode one Connect payload into server events (shared with tests). */
export function decodeConnectPayloadEvents(payload: Uint8Array) {
  const msg = decodeAgentServerMessage(payload)
  if (msg.kind === "exec_server_mcp") {
    return { execMcp: msg.execMcp }
  }
  if (msg.kind === "interaction_update" && msg.interactionBody) {
    return { interaction: extractServerTextEvents(payload) }
  }
  return {}
}
