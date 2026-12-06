/**
 * Blink and width helpers for the live jobs panel.
 *
 * These helpers are a copy of the helpers in the sub-agents fleet widget
 * (`ma-sub-agents-plugin/lib/widget.ts`). A plugin must not import another
 * plugin, so this plugin keeps its own copy. Keep the two copies the same.
 * The fade of the fleet dot is not copied: the jobs dot changes only its glyph.
 *
 * @module lib/blink
 */

import { truncateDisplayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"

import { slots } from "./style.ts"

/** One blink frame lasts this long. A full cycle is two frames. */
export const BLINK_FRAME_MS = 1000

/**
 * The blink phase of a dot, `0` or `1`. A dot of phase `p` shows `●` in the
 * seconds where `(second + p) % 2 === 0`, and `○` in the other seconds. This
 * is the rule of the CLI tool tree (`blinkDot` in `src/ui/status/tool-tree.ts`).
 */
export type BlinkPhase = 0 | 1

/** The phase of the header dot. */
export const HEADER_PHASE: BlinkPhase = 0

/** FNV-1a hash of a string (32 bit). Ids that are different by one char get far values. */
function fnv1a(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/**
 * The blink phase of a row, fixed for each id. All rows blink at 1 Hz (1 s
 * `●`, 1 s `○`). The CLI tool tree gives its first row the phase opposite to
 * the header and flips the phase on each next row. The ids here are numbered
 * (`j1`, `j2`, `A7`) and the rows come in id order, so the parity of the id
 * number gives the same alternation: `j1` is phase 1 (opposite to the header),
 * `j2` is phase 0. An id with no number uses one bit of a stable hash. The
 * phase does not change when a different row goes, so no dot jumps.
 */
export function blinkPhase(id: string): BlinkPhase {
  const digits = /\d+/.exec(id)?.[0]
  if (digits !== undefined) return (Number(digits.at(-1)) % 2) as BlinkPhase
  return (fnv1a(id) & 1) as BlinkPhase
}

/**
 * The blink dot at `nowMs`, in the sky color: `●` when
 * `(frame + phase) % 2 === 0`, else `○`. The glyph changes only at a whole
 * second.
 */
export function blinkDot(phase: BlinkPhase, nowMs: number): string {
  const frame = Math.floor(nowMs / BLINK_FRAME_MS)
  const on = (((frame + phase) % 2) + 2) % 2 === 0
  return slots.color(true, slots.palette.sky, on ? "●" : "○")
}

/** Cut `text` to `budget` cells, with `…` at the end. */
export function cut(text: string, budget: number): string {
  if (budget <= 0) return ""
  return truncateDisplayWidth(text, budget, "…")
}
