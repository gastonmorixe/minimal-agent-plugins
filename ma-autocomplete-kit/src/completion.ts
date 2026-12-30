import { formatTokens } from "./tokens.ts"
import type { Item, OverlayState } from "./types.ts"

/** Display data only. The plugin keeps the provider payload and handles keys. */
export interface Completion {
  title: string
  rows: { id: string; label: string; hint?: string; disabled?: boolean }[]
  selected: number
  actions: { key: string; verb: string }[]
  empty?: string
  maxRows: number
}

type FooterEffect =
  | { kind: "paint-footer"; lines: string[]; completion: Completion }
  | { kind: "clear-footer" }

/** Keep legacy lines and identify the producer on both paint and clear. */
export function emitFooter(
  ctx: { emit: (channel: string, payload?: unknown) => void },
  source: string,
  effect: FooterEffect,
): void {
  const payload =
    effect.kind === "clear-footer"
      ? { source, lines: [] }
      : { source, lines: effect.lines, completion: effect.completion }
  ctx.emit("editor.footer.set", payload)
}

function row(trigger: string, item: Item): Completion["rows"][number] {
  const label = trigger + item.slug
  const id = `${item.category}:${item.slug}`
  if (item.disabled) return { id, label, disabled: true, hint: "Unavailable" }
  const cost = item.tokens === undefined ? "" : `~${formatTokens(item.tokens)}t`
  const hint = [item.description, cost].filter(Boolean).join(" · ")
  return { id, label, hint }
}

/** Keep the same order and focus as the legacy renderer, even for a disabled row. */
export function completionFor(state: OverlayState, title: string): Completion {
  const { items, selectedIndex: selected, trigger, maxRows } = state
  const rows = items.map((item) => row(trigger, item))
  const actions: Completion["actions"] = []
  const active = items[selected]
  if (items.length > 1) actions.push({ key: "↑↓", verb: "select" })
  if (active && !active.disabled) {
    actions.push({ key: "Enter", verb: state.enterVerb ?? "insert" })
    if (state.bodyVerb) actions.push({ key: "Alt+Enter", verb: state.bodyVerb })
    actions.push({ key: "Tab", verb: "complete" })
  }
  actions.push({ key: "Esc", verb: "close" })
  const empty = state.query ? "No matches" : "No items available"
  return { title, rows, selected, actions, maxRows, ...(rows.length ? {} : { empty }) }
}
