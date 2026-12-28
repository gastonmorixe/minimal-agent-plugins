/**
 * Per-session bidi stream handles for Cursor AgentService/Run.
 *
 * @module llm/providers/cursor/cursor-bidi-session
 */

import type { CanonicalMessage } from "@minimal-agent/core/plugin-api/llm/canonical-messages"

import { type CursorTurn, resetCursorTurnsForTests } from "./bidi-turn.ts"
import type { CursorBidiWire } from "./connect/bidi-wire.ts"
import type { ConnectEnvelope } from "./connect/stream.ts"
import type { DecodedExecMcpArgs } from "./proto/exec-server-decode.ts"
import type { CursorBlobStore } from "./proto/kv.ts"
import type { CursorMcpToolWire } from "./proto/mcp-tools.ts"
import type { CursorBidiEnvelopeTranslator } from "./response-stream-bidi.ts"

export type CursorBidiPendingExec = DecodedExecMcpArgs

export type CursorBidiSession = {
  wire: CursorBidiWire
  /** Single shared Connect envelope stream for the wire lifetime (gen1 + gen2). */
  envelopeGen: AsyncGenerator<ConnectEnvelope>
  /** Stateful decoder; survives tool_use pause between agent runs. */
  translator: CursorBidiEnvelopeTranslator
  conversationId: string
  /** The turn that uses the connection now. */
  turn: CursorTurn
  /** Set when we yielded tool_use and await MA tool_result on the next run(). */
  pendingExec: CursorBidiPendingExec | null
  /** Local answers for KvServerMessage get/set blob (required for turn_ended). */
  blobStore: CursorBlobStore
  /** MA tools as MCP rows, answered on the server's mcp_state exec request. */
  mcpTools?: CursorMcpToolWire[]
  /**
   * Conversation carry (conversation-carry.ts). Set only for tool-enabled runs.
   * `messages` is the transcript of the request that drives the wire now.
   */
  carry?: {
    hostSessionId: string
    messages: readonly CanonicalMessage[]
    /** Latest conversation_checkpoint_update body seen on this wire. */
    checkpoint?: Uint8Array
  }
}

const sessions = new Map<string, CursorBidiSession>()

function dispose(session: CursorBidiSession): void {
  try {
    session.wire.close()
  } catch {
    /* ignore */
  }
}

/** Read an open bidi session for a host session id. */
export function getCursorBidiSession(sessionId: string): CursorBidiSession | undefined {
  return sessions.get(sessionId)
}

/** Store or replace the bidi session for a host session id. */
export function setCursorBidiSession(sessionId: string, session: CursorBidiSession): void {
  const prev = sessions.get(sessionId)
  if (prev && prev.wire !== session.wire) dispose(prev)
  sessions.set(sessionId, session)
}

/** Close and remove a bidi session. */
export function clearCursorBidiSession(sessionId: string, expected?: CursorBidiSession): void {
  const prev = sessions.get(sessionId)
  if (!prev || (expected && prev !== expected)) return
  dispose(prev)
  sessions.delete(sessionId)
}

/** The error of an attempt in a turn that the user stopped. */
export function turnAbortError(): Error {
  return new DOMException("cursor bidi: the turn was aborted", "AbortError")
}

/** Close the session of a turn that the user stopped. */
export function closeCursorBidiTurn(sessionId: string, turn: CursorTurn): void {
  const session = sessions.get(sessionId)
  if (session?.turn === turn) clearCursorBidiSession(sessionId, session)
}

/** Test-only: ids of the open sessions. */
export function cursorBidiSessionKeysForTests(): string[] {
  return [...sessions.keys()]
}

/** Test-only: reset all sessions. */
export function resetCursorBidiSessionsForTests(): void {
  for (const id of [...sessions.keys()]) clearCursorBidiSession(id)
  resetCursorTurnsForTests()
}
