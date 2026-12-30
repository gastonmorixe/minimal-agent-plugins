/**
 * `editor.key` hook handler — at-mention peer autocomplete input intercept.
 *
 * Broadcast-sync. Runs in the editor's keystroke pump, BEFORE default key
 * handling. Priority ~65 (below slash-menu 70 so `/` wins at col 0; `@`
 * mid-line is free).
 *
 * Responsibilities:
 *   1. Map the editor's canonical key name to the FSM's `KeyName`.
 *   2. Run one FSM transition.
 *   3. Apply effects (halt / set-buffer / footer / styles).
 *
 * The menu opens via `editor.buffer.changed`, never via `editor.key` — so
 * the user sees the `@` sigil as visual feedback.
 *
 */

import { emitFooter } from "../../ma-autocomplete-kit/src/completion.ts"
import type { HookHandlerContext } from "../lib/host-types.ts"
import {
  CLOSED,
  type Effect,
  findActiveToken,
  type KeyName,
  offsetToRowCol,
  transition,
} from "../lib/mention/overlay.ts"
import { getFsmState, getPeers, setFsmState } from "../lib/mention/state.ts"
import { terminalCols } from "../lib/style-slots.ts"

// ---------------------------------------------------------------------------
// Payload guard
// ---------------------------------------------------------------------------

interface EditorKeyPayload {
  suppressCompletions?: boolean
  key: string
  buffer: string
  cursor: {
    row: number
    col: number
    visualRow?: number
    rowsInLogicalLine?: number
    totalLines?: number
  }
  result: {
    halt?: boolean
    buffer?: string
    cursor?: { row: number; col: number }
  }
}

function isPayload(v: unknown): v is EditorKeyPayload {
  if (!v || typeof v !== "object") return false
  const o = v as Record<string, unknown>
  return (
    typeof o.key === "string" &&
    typeof o.buffer === "string" &&
    typeof o.result === "object" &&
    o.result !== null
  )
}

function toFsmKey(key: string): KeyName | null {
  switch (key) {
    case "Tab":
    case "Enter":
    case "Escape":
    case "ArrowUp":
    case "ArrowDown":
      return key
    default:
      return null
  }
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

const handler = (payload: unknown, ctx: HookHandlerContext): void => {
  if (!isPayload(payload)) return
  const state = getFsmState()
  if (state.kind === "closed") return
  if (payload.suppressCompletions) {
    setFsmState(CLOSED)
    emitFooter(ctx, "intercom", { kind: "clear-footer" })
    ctx.emit("editor.buffer.styles", { source: "intercom", spans: [] })
    return
  }
  if (payload.result.halt === true) return
  const key = toFsmKey(payload.key)
  if (key === null) return

  // A cursor move can precede the next buffer event. Never replace a stale token.
  if (key !== "Escape") {
    const token = findActiveToken(payload.buffer, state.tokenEnd)
    const { row, col } = offsetToRowCol(payload.buffer, state.tokenEnd)
    const moved = payload.cursor && (payload.cursor.row !== row || payload.cursor.col !== col)
    if (moved || token?.at !== state.tokenStart || token.query !== state.query) {
      setFsmState(CLOSED)
      emitFooter(ctx, "intercom", { kind: "clear-footer" })
      return
    }
  }

  const result = transition(
    state,
    { kind: "key", name: key },
    {
      peers: getPeers(),
      cols: terminalCols(),
      bufferText: payload.buffer,
    },
  )
  setFsmState(result.state)
  applyEffects(result.effects, payload, ctx)
}

// ---------------------------------------------------------------------------
// Effect applier
// ---------------------------------------------------------------------------

function applyEffects(effects: Effect[], payload: EditorKeyPayload, ctx: HookHandlerContext): void {
  for (const eff of effects) {
    switch (eff.kind) {
      case "halt-key":
        payload.result.halt = true
        break
      case "set-buffer":
        // Same-tick: editor reads result.buffer right after the hook returns.
        payload.result.buffer = eff.text
        if (typeof eff.cursor === "number") {
          // FSM cursor is a flat offset (newlines count as 1). Map to the
          // editor's logical {row, col} so multiline Tab-complete keeps the
          // caret after the inserted handle (BUG #29501).
          payload.result.cursor = offsetToRowCol(eff.text, eff.cursor)
        }
        break
      case "paint-footer":
      case "clear-footer":
        emitFooter(ctx, "intercom", eff)
        break
      case "set-styles":
        ctx.emit?.("editor.buffer.styles", { source: "intercom", spans: eff.spans })
        break
    }
  }
}

export default handler
