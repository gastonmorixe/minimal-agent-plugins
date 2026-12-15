/**
 * The live fleet widget: a multi-line string that the supervisor heartbeat
 * gives to the sticky bottom live area. The look is the same as the live
 * tool tree of the CLI:
 *
 * ```
 * ● Fleet 3f2a · 2 running · 46 done · 6 incomplete · 2 failed · Σctx 1200k · out 80k
 * ├ ● A55 step14-wp opus-5.5:high 15m47 ✎ Now S5 (built-in tool text) 103 tools ✘3 · 146k
 * ├ ○ A57 step14-wp sonnet:max     6m20 Bash sleep 60; cat /tmp/v3.log 55 tools ✘1 · 109k
 * ╰ ✘ 2 failed · ⚠ 6 incomplete · ✔ 46 done · +51 more · SubAgentsListAgents
 * ```
 *
 * - Only active workers (running, then queued) get a row, at most `maxRows`.
 * - Terminal workers (done, incomplete, failed, stopped) do not get a row.
 *   Their counts go into one summary row at the bottom, together with
 *   `+N more` for the active workers that do not fit.
 * - The dot of a running row blinks `●` / `○` at 1 Hz (1 s on, 1 s off).
 *   The phase (0 or 1) of a row comes from its id (see `blinkPhase`), so
 *   rows next to each other do not all blink in step. The blink is a plain
 *   change of the glyph, the same as the Jobs widget and the CLI tool tree.
 *   It has no color fade.
 * - No row is wider than `columns - 1` cells.
 * - The widget is `null` (no lines) when no worker is active.
 *
 * Pure: records and options go in, a string or null comes out. The core
 * multi-row live-area seam (it splits a slot value on `"\n"`) paints it.
 *
 * @module sub-agents/lib/widget
 */

import { displayWidth, truncateDisplayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"

import { progressWait } from "./stream.ts"
import { ANSI, color, fmtElapsed, fmtFleetSpend, fmtTokens, GLYPHS } from "./style.ts"
import { fleetStats, type Progress, type SubagentRecord } from "./types.ts"

/** Options for {@link renderWidget}. */
export interface WidgetOptions {
  readonly ansi: boolean
  /** Monotonic tick. Kept for compatibility: the blink uses `nowMs`. */
  readonly tick: number
  /**
   * The frame time (epoch ms, the host `ctx.nowMs`). The elapsed times and the
   * blink use it.
   */
  readonly nowMs: number
  /** The lead session id (its first 4 chars label the fleet). */
  readonly leadSid: string
  /** Max worker rows before the rest goes into the summary row. Default 6. */
  readonly maxRows?: number
  /** Token total above which the fleet total is painted GOLD (cost warning). */
  readonly tokenBudget?: number
  /** Terminal width. Rows are at most `columns - 1` cells. Default 120. */
  readonly columns?: number
}

/** One blink frame lasts this long. A full cycle is two frames. */
export const BLINK_FRAME_MS = 1000

/** The default terminal width when the host gives none. */
export const DEFAULT_COLUMNS = 120

/** The maximum width of the model column. */
const MODEL_COL_MAX = 18

/** Seconds without a stream event before a running row shows `idle`. */
export const IDLE_HINT_SEC = 60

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
 * The blink dot at `nowMs`, in the SKY color: `●` when
 * `(frame + phase) % 2 === 0`, else `○`. The glyph changes only at a whole
 * second, so the dot does not change inside one frame.
 */
export function blinkDot(phase: BlinkPhase, nowMs: number, ansi: boolean): string {
  const frame = Math.floor(nowMs / BLINK_FRAME_MS)
  const on = (((frame + phase) % 2) + 2) % 2 === 0
  return color(ansi, ANSI.SKY, on ? GLYPHS.dotOn : GLYPHS.dotOff)
}

function shortSid(sid: string): string {
  return sid.replace(/-/g, "").slice(0, 4)
}

const TIERS = ["opus", "sonnet", "haiku", "fable"] as const

/**
 * Short model + effort tag for a row: `opus-5.5:high`, `haiku-4.5`,
 * `sonnet:max`. The tier word and the version come from the model id; a
 * date suffix is removed. An unknown id is shown as it is, clipped to 16
 * chars. The effort is added when set. Empty when nothing is known.
 */
export function modelTag(model: string | undefined, effort: string | undefined): string {
  const raw = (model ?? "").trim()
  const m = raw.toLowerCase()
  const tier = TIERS.find((t) => m.includes(t))
  let base = ""
  if (tier) {
    // The version: the number parts after the tier word, without a date (8 digits).
    const after = m.slice(m.indexOf(tier) + tier.length)
    const parts = (after.match(/\d+/g) ?? []).filter((p) => p.length < 8).slice(0, 2)
    base = parts.length > 0 ? `${tier}-${parts.join(".")}` : tier
  } else if (raw) {
    base = raw.length <= 16 ? raw : `${raw.slice(0, 15)}…`
  }
  if (!base) return effort ?? ""
  return effort ? `${base}:${effort}` : base
}

/** The model tag of a record: the resolved values first, then the plan. */
function tagFor(r: SubagentRecord): string {
  const p = r.status.kind === "running" ? r.status.progress : undefined
  return modelTag(p?.model ?? r.model, p?.effort ?? r.effort)
}

/**
 * What a running worker is doing at this instant. With stream telemetry this
 * is exact: the tool in flight and for how long, `thinking…`, or the text
 * being written. Without it (an old worker) it falls back to the last
 * activity parsed from the transcript.
 */
function liveActivity(p: Progress, nowMs: number): string {
  // No event and no transcript activity yet: the worker is still booting.
  const fresh = p.tools === 0 && p.tokens === 0 && !p.lastActivity && !p.lastTool
  if (fresh && (p.phase === undefined || p.phase === "starting")) return "starting…"
  const base = (p.lastActivity ?? p.lastTool ?? "working").replace(/\s+/g, " ").trim()
  switch (p.phase) {
    case "starting":
      return "starting…"
    case "thinking":
      return "thinking…"
    case "writing":
      return `✎ ${base}`
    case "tool": {
      const took = p.toolSince !== undefined ? fmtElapsed(nowMs - p.toolSince) : ""
      return took ? `${base} (${took})` : base
    }
    default:
      return base
  }
}

/**
 * The hint of an open wait: `quota wait 1h59` (time left to the reset), or
 * `retry in 0m45`. With no end time: `quota wait` or `retrying`.
 */
export function waitText(
  w: { phase: "retrying" | "waiting_for_quota"; resetAt?: number; until?: number },
  nowMs: number,
): string {
  const end = w.phase === "waiting_for_quota" ? (w.resetAt ?? w.until) : w.until
  const left = end !== undefined ? fmtElapsed(end - nowMs) : ""
  if (w.phase === "waiting_for_quota") return left ? `quota wait ${left}` : "quota wait"
  return left ? `retry in ${left}` : "retrying"
}

/** `9 tools` or `9 tools ✘1`, the failed-call count in red. */
function toolCount(p: { tools: number; toolErrors?: number }, ansi: boolean): string {
  const tools = color(ansi, ANSI.DGRAY, `${p.tools} tools`)
  return p.toolErrors
    ? `${tools} ${color(ansi, ANSI.RED, `${GLYPHS.failed}${p.toolErrors}`)}`
    : tools
}

/** Cut `text` to `budget` cells, with `…` at the end. */
function cut(text: string, budget: number): string {
  if (budget <= 0) return ""
  return truncateDisplayWidth(text, budget, "…")
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim()
}

/** The fixed columns of one row, shared by all rows. */
interface Layout {
  readonly idW: number
  readonly tagW: number
  readonly budget: number
}

/** One active worker row (running or queued), at most `budget` cells. */
function agentRow(r: SubagentRecord, tree: string, layout: Layout, opts: WidgetOptions): string {
  const { ansi, nowMs } = opts
  const s = r.status
  const tag = tagFor(r)
  const tagText = tag ? cut(tag, layout.tagW) : GLYPHS.unknown
  const tagPad = " ".repeat(Math.max(0, layout.tagW - displayWidth(tagText)))
  const tagCol = tag
    ? color(ansi, ANSI.DIM, `${tagText}${tagPad}`)
    : `${color(ansi, ANSI.DIM, tagText)}${tagPad}`
  const id = color(ansi, ANSI.BOLD, r.id.padEnd(layout.idW))
  const label = color(ansi, ANSI.LGRAY, r.label.padEnd(9).slice(0, 9))
  const elapsed = s.kind === "running" ? fmtElapsed(nowMs - Date.parse(s.startedAt)) : ""
  const el = color(ansi, ANSI.DGRAY, elapsed.padStart(5))
  const lead = color(ansi, ANSI.DGRAY, tree)

  if (s.kind !== "running") {
    const dot = color(ansi, ANSI.DIM, GLYPHS.dotQueued)
    const row = `${lead} ${dot} ${id} ${label} ${tagCol} ${el} ${color(ansi, ANSI.DIM, "queued…")}`
    return cut(row, layout.budget)
  }

  const p = s.progress
  const dot = blinkDot(blinkPhase(r.id), nowMs, ansi)
  const head = `${lead} ${dot} ${id} ${label} ${tagCol} ${el} `
  const idleMs = p.lastEventAt !== undefined ? nowMs - p.lastEventAt : 0
  // A tool call can run long legitimately, so only flag a silent stream
  // when no tool is in flight. In the grace after SIGTERM, say "stopping".
  // A worker in a retry or quota wait is alive (SPEC-FLEET-8): show the wait.
  const wait = progressWait(p)
  const idle = s.grace
    ? ` ${color(ansi, ANSI.GOLD, "stopping")}`
    : wait
      ? ` ${color(ansi, ANSI.GOLD, waitText(wait, nowMs))}`
      : p.phase !== "tool" && idleMs >= IDLE_HINT_SEC * 1000
        ? ` ${color(ansi, ANSI.GOLD, `idle ${fmtElapsed(idleMs)}`)}`
        : ""
  const right = ` ${toolCount(p, ansi)} ${color(ansi, ANSI.DGRAY, `${GLYPHS.bullet} ${fmtTokens(p.tokens)}`)}`
  const room = layout.budget - displayWidth(head) - displayWidth(idle) - displayWidth(right)
  const act = cut(oneLine(liveActivity(p, nowMs)), room)
  // The last cut is a guard for a very narrow terminal.
  return cut(`${head}${act}${idle}${right}`, layout.budget)
}

/** The summary row: terminal counts, `+N more`, and the list hint. Or null. */
function summaryRow(
  stats: ReturnType<typeof fleetStats>,
  more: number,
  ansi: boolean,
  budget: number,
): string | null {
  const parts: string[] = []
  if (stats.failed > 0) parts.push(color(ansi, ANSI.RED, `${GLYPHS.failed} ${stats.failed} failed`))
  if (stats.incomplete > 0)
    parts.push(color(ansi, ANSI.GOLD, `${GLYPHS.incomplete} ${stats.incomplete} incomplete`))
  if (stats.done > 0) parts.push(color(ansi, ANSI.LIME, `${GLYPHS.done} ${stats.done} done`))
  if (stats.stopped > 0)
    parts.push(color(ansi, ANSI.RED, `${GLYPHS.failed} ${stats.stopped} stopped`))
  if (more > 0) parts.push(color(ansi, ANSI.LGRAY, `+${more} more`))
  if (parts.length === 0) return null
  parts.push(color(ansi, ANSI.DGRAY, "SubAgentsListAgents"))
  const sep = ` ${color(ansi, ANSI.DGRAY, GLYPHS.bullet)} `
  return cut(`${color(ansi, ANSI.DGRAY, GLYPHS.treeLast)} ${parts.join(sep)}`, budget)
}

/**
 * Render the fleet widget, or `null` when no worker is active (queued or
 * running): the fleet is done, so the sticky area collapses to nothing.
 */
export function renderWidget(
  records: readonly SubagentRecord[],
  opts: WidgetOptions,
): string | null {
  const stats = fleetStats(records)
  const active = stats.queued + stats.running
  if (active === 0) return null

  const ansi = opts.ansi
  const maxRows = Math.max(1, opts.maxRows ?? 6)
  const budget = Math.max(20, (opts.columns ?? DEFAULT_COLUMNS) - 1)
  const sep = ` ${color(ansi, ANSI.DGRAY, GLYPHS.bullet)} `

  // Header: ● Fleet 3f2a · 2 running · 1 queued · 46 done · ... · <spend>
  const dot = blinkDot(HEADER_PHASE, opts.nowMs, ansi)
  const counts = [color(ansi, ANSI.SKY, `${stats.running} running`)]
  if (stats.queued > 0) counts.push(color(ansi, ANSI.DIM, `${stats.queued} queued`))
  if (stats.done > 0) counts.push(color(ansi, ANSI.LIME, `${stats.done} done`))
  if (stats.incomplete > 0) counts.push(color(ansi, ANSI.GOLD, `${stats.incomplete} incomplete`))
  if (stats.failed > 0) counts.push(color(ansi, ANSI.RED, `${stats.failed} failed`))
  if (stats.stopped > 0) counts.push(color(ansi, ANSI.RED, `${stats.stopped} stopped`))
  const overBudget = opts.tokenBudget !== undefined && stats.tokens > opts.tokenBudget
  counts.push(color(ansi, overBudget ? ANSI.GOLD : ANSI.DGRAY, fmtFleetSpend(stats)))
  const fleet = color(ansi, ANSI.BOLD, `Fleet ${shortSid(opts.leadSid)}`)
  const header = cut(`${dot} ${fleet}${sep}${counts.join(sep)}`, budget)

  // Active rows only: running first, then queued (the order of the records stays).
  const activeRecs = [
    ...records.filter((r) => r.status.kind === "running"),
    ...records.filter((r) => r.status.kind === "queued"),
  ]
  const shown = activeRecs.slice(0, maxRows)
  const more = activeRecs.length - shown.length
  const tags = shown.map((r) => tagFor(r) || GLYPHS.unknown)
  const layout: Layout = {
    idW: Math.max(3, ...shown.map((r) => r.id.length)),
    tagW: Math.min(MODEL_COL_MAX, Math.max(1, ...tags.map((t) => displayWidth(t)))),
    budget,
  }
  const summary = summaryRow(stats, more, ansi, budget)
  const lines = [header]
  shown.forEach((r, i) => {
    const last = summary === null && i === shown.length - 1
    lines.push(agentRow(r, last ? GLYPHS.treeLast : GLYPHS.treeMid, layout, opts))
  })
  if (summary !== null) lines.push(summary)
  return lines.join("\n")
}
