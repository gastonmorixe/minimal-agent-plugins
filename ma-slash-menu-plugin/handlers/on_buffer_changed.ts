/**
 * `editor.buffer.changed` event handler — slash-menu's activation +
 * filter trigger.
 *
 * Broadcast-async. Fires after every successful buffer mutation
 * (microtask-deferred from the keystroke pump, so it's safe to be
 * slower than the key path).
 *
 * Responsibilities:
 *
 *   1. Feed the FSM a `{kind: "buffer-changed", text}` event.
 *   2. Apply effects via `ctx.emit("editor.footer.set", ...)`.
 *
 * The FSM decides whether to open / re-filter / close the menu based
 * on whether `text` matches the trigger regex (`^[/$][a-zA-Z0-9_-]*$`).
 *
 * @module ma-slash-menu/handlers/on_buffer_changed
 */

import { emitFooter } from "../../ma-autocomplete-kit/src/completion.ts"
import type { EventHandlerContext } from "../lib/host-types.ts"
import { type Effect, transition } from "../lib/overlay.ts"
import { getFsmState, getItems, refreshItems, setFsmState } from "../lib/state.ts"
import { menuColumns } from "../lib/style-slots.ts"
import { slashStyleSpans } from "../lib/styles.ts"

interface BufferChangedPayload {
  suppressCompletions?: boolean
  text: string
  cursor: { row: number; col: number }
}

function isPayload(v: unknown): v is BufferChangedPayload {
  if (!v || typeof v !== "object") return false
  const o = v as Record<string, unknown>
  return typeof o.text === "string"
}

const handler = async (ctx: EventHandlerContext): Promise<void> => {
  if (!isPayload(ctx.payload)) return
  if (ctx.payload.suppressCompletions) {
    if (getFsmState().kind !== "closed") {
      setFsmState({ kind: "closed" })
      emitFooter(ctx, "slash-menu", { kind: "clear-footer" })
    }
    return
  }

  // Refresh the action rows from the host's live command registry so the
  // menu lists exactly the commands that actually dispatch (+ skills).
  refreshItems(ctx.listCommands?.())

  const state = getFsmState()
  const result = transition(
    state,
    {
      kind: "buffer-changed",
      text: ctx.payload.text,
      cursor: absoluteCursor(ctx.payload.text, ctx.payload.cursor),
    },
    {
      allItems: getItems(),
      cols: terminalCols(),
      contextWindow: resolveContextWindow(),
    },
  )
  setFsmState(result.state)
  applyEffects(result.effects, ctx)
  ctx.emit("editor.buffer.styles", {
    source: "slash-menu",
    spans: slashStyleSpans(ctx.payload.text, getItems()),
  })
}

function applyEffects(effects: Effect[], ctx: EventHandlerContext): void {
  for (const eff of effects) {
    switch (eff.kind) {
      case "paint-footer":
      case "clear-footer":
        emitFooter(ctx, "slash-menu", eff)
        break
      case "set-buffer":
      case "halt-key":
      case "run-command":
        // These shouldn't surface on the buffer-changed path; the FSM
        // only emits them in response to key events. Silently ignore
        // so the contract is one-directional: keys cause buffer/halt/
        // run-command effects, buffer-changes cause footer effects.
        break
    }
  }
}

function absoluteCursor(text: string, cursor: { row: number; col: number }): number {
  if (cursor.row <= 0) return Math.max(0, Math.min(cursor.col, text.length))
  const lines = text.split("\n")
  let offset = 0
  for (let row = 0; row < cursor.row && row < lines.length; row++) {
    offset += (lines[row]?.length ?? 0) + 1
  }
  return Math.max(0, Math.min(offset + cursor.col, text.length))
}

const terminalCols = menuColumns.current

function resolveContextWindow(): number | undefined {
  const model = process.env.MINIMAL_AGENT_MODEL ?? ""
  if (!model) return undefined
  if (model.includes("[1m]")) return 1_000_000
  return 200_000
}

export default handler
