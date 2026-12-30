/**
 * `editor.buffer.changed` event handler — at-mention activation + filter +
 * buffer style spans.
 *
 * Broadcast-async. Fires after every successful buffer mutation.
 *
 * Responsibilities:
 *   1. Refresh the peer roster cache from disk (cheap directory scan).
 *   2. Feed the FSM a `{kind: "buffer-changed", text, cursor}` event.
 *   3. Apply footer effects via `editor.footer.set`.
 *   4. Emit `editor.buffer.styles` for matching at-tokens (core paints them).
 *
 */

import { emitFooter } from "../../ma-autocomplete-kit/src/completion.ts"
import type { EventHandlerContext } from "../lib/host-types.ts"
import { CLOSED, type Effect, transition } from "../lib/mention/overlay.ts"
import { getFsmState, getPeers, setFsmState, setPeersFromRoster } from "../lib/mention/state.ts"
import { mentionStyleSpans } from "../lib/mention/styles.ts"
import { loadRoster, serviceDepsFromAgent } from "../lib/service.ts"
import { terminalCols } from "../lib/style-slots.ts"

interface BufferChangedPayload {
  text: string
  cursor: { row: number; col: number }
  suppressCompletions?: boolean
}

function isPayload(v: unknown): v is BufferChangedPayload {
  if (!v || typeof v !== "object") return false
  const o = v as Record<string, unknown>
  return typeof o.text === "string"
}

const handler = async (ctx: EventHandlerContext): Promise<void> => {
  if (!isPayload(ctx.payload)) return
  if (ctx.payload.suppressCompletions) {
    if (getFsmState().kind === "open") {
      setFsmState(CLOSED)
      emitFooter(ctx, "intercom", { kind: "clear-footer" })
    }
    ctx.emit("editor.buffer.styles", { source: "intercom", spans: [] })
    return
  }

  // Refresh peer cache from the live roster (exclude self). Best-effort:
  // if no session identity is plumbed, keep the previous cache.
  refreshPeers(ctx)

  const text = ctx.payload.text
  // Mentions FSM uses a flat code-unit offset; editor sends {row, col}.
  const cursor = absoluteCursor(text, ctx.payload.cursor)

  const state = getFsmState()
  const result = transition(
    state,
    { kind: "buffer-changed", text, cursor },
    {
      peers: getPeers(),
      cols: terminalCols(),
      bufferText: text,
    },
  )
  setFsmState(result.state)
  applyEffects(result.effects, ctx)

  // Always recompute buffer styles for matching at-tokens (independent of
  // whether the autocomplete menu is open). Source-scoped so slash-menu
  // (and other producers) can compose without last-writer-wins stomping.
  const spans = mentionStyleSpans(text, getPeers())
  ctx.emit("editor.buffer.styles", { source: "intercom", spans })
}

function refreshPeers(ctx: EventHandlerContext): void {
  try {
    const deps = serviceDepsFromAgent(ctx.agent, process.env, ctx.host)
    if (!deps) return
    const rows = loadRoster(deps, { excludeSelf: true })
    setPeersFromRoster(rows)
  } catch {
    // Keep previous cache on any roster failure.
  }
}

function absoluteCursor(text: string, cursor: { row: number; col: number } | undefined): number {
  if (!cursor) return text.length
  const lines = text.split("\n")
  const row = Math.max(0, cursor.row)
  if (row >= lines.length) return text.length
  let offset = 0
  for (let i = 0; i < row; i++) offset += lines[i]!.length + 1
  // Editor columns count code points. String slices use UTF-16 offsets.
  let col = 0
  for (const point of lines[row]!) {
    if (col >= cursor.col) break
    offset += point.length
    col++
  }
  return offset
}

function applyEffects(effects: Effect[], ctx: EventHandlerContext): void {
  for (const eff of effects) {
    switch (eff.kind) {
      case "paint-footer":
      case "clear-footer":
        emitFooter(ctx, "intercom", eff)
        break
      case "set-styles":
        ctx.emit("editor.buffer.styles", { source: "intercom", spans: eff.spans })
        break
      case "set-buffer":
      case "halt-key":
        // Key-path only.
        break
    }
  }
}

export default handler
