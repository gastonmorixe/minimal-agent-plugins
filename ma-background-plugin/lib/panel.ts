/**
 * The live jobs panel (the footer widget): one layout for 1 job and for N jobs.
 *
 * ```
 * ● Jobs · 1 running · 1 failed · 1 done
 * ├ ✔ j1  2:14 brew update+upgrade › Pruned 3 symbolic links from /opt…
 * ├ ✘ j2  0:52 bun test            › exit 1 · ✗ compositor > drops foo…
 * ╰ ● j3  4:41 docker build        › #9 61.30 Installing collected pac…
 * ```
 *
 * The header row is always the summary. Each job is one row below it, in
 * job-id order, so rows never jump. The activity column shows the last clean
 * output line of the job, with a state prefix when the state matters
 * (`quiet m:ss`, `stalled m:ss`, `exit N`, `timed out`, `stopped`).
 *
 * A finished row stays for a hold time (8 s for success, 60 s for the other
 * ends, plus at most 1 s of frame slack), then it goes. The widget is `null` when no row is left.
 *
 * Every state has a glyph and a word, so the panel is clear without color
 * (`NO_COLOR` gives the plain style slots). The functions here are pure: the
 * activity of each job comes from the caller.
 *
 * @module lib/panel
 */

import { displayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"

import type { Activity } from "./activity.ts"
import { blinkDot, blinkPhase, cut, HEADER_PHASE } from "./blink.ts"
import { type BgLiveConfig, defaultLiveConfig } from "./config.ts"
import { clock } from "./duration.ts"
import { slots } from "./style.ts"
import type { JobRecord, JobStatus } from "./types.ts"

/** The state of one panel row. */
export type RowState =
  | "run"
  | "quiet"
  | "stall"
  | "ok"
  | "fail"
  | "timeout"
  | "stopped"
  | "orphaned"

/** A success row stays this long after the job ends. */
export const SUCCESS_HOLD_MS = 8_000
/** A failure, timeout, stopped or orphaned row stays this long after the job ends. */
export const FAILURE_HOLD_MS = 60_000
/** The max rows below the header (job rows plus the `+N more` row). */
export const MAX_ROWS = 6
/** The max width of the label column, in cells. */
export const MAX_LABEL = 20
/** The min width of the label column on a narrow terminal. */
export const MIN_LABEL = 8
/** The min width of the activity column on a narrow terminal. */
export const MIN_ACTIVITY = 16

/** Options for {@link renderWidget}. */
export interface WidgetOptions {
  /**
   * The frame time (epoch ms, the host `ctx.nowMs`). The clocks, the blink,
   * the quiet and stalled states and the hold times use it, so all the text
   * of one frame agrees.
   */
  readonly nowMs: number
  /** Width in cells. Without a host width, do not clip the panel. */
  readonly cols?: number
  /**
   * Cells that the host keeps on the footer line (`ctx.footerReservedWidth`).
   * It includes the wrap-safety cell, so the budget is `cols - max(1, reserved)`.
   */
  readonly reserved?: number
  /** Max rows below the header. Default {@link MAX_ROWS}. */
  readonly maxRows?: number
  /** Quiet and stalled thresholds, and the activity switch. */
  readonly live?: BgLiveConfig
  /** The activity of a job, or undefined when it is not known. */
  readonly activity?: (r: JobRecord) => Activity | undefined
}

/** The plain parts of one job row, before color. */
export interface RowView {
  readonly state: RowState
  /** The state prefix with its ` · ` (for example `quiet 0:42 · `), or `""`. */
  readonly prefix: string
  /** The activity text after the prefix. */
  readonly text: string
}

// ---------------------------------------------------------------------------
// The state machine
// ---------------------------------------------------------------------------

/** Epoch ms of the end of a job, or undefined while it runs or when not valid. */
export function endedMs(s: JobStatus): number | undefined {
  if (s.kind === "running") return undefined
  const ms = Date.parse(s.endedAt)
  return Number.isFinite(ms) ? ms : undefined
}

/** How long the row of a finished job stays. Success is short, the rest is long. */
export function holdMs(s: JobStatus): number {
  return s.kind === "exited" && s.exitCode === 0 ? SUCCESS_HOLD_MS : FAILURE_HOLD_MS
}

/**
 * The slack of the hold time: one frame. See {@link isShown}.
 */
export const HOLD_SLACK_MS = 1000

/**
 * True when the job has a row at `nowMs`: it runs, or it ended less than its
 * hold time plus {@link HOLD_SLACK_MS} ago. A finished job with no valid end
 * time has no row.
 *
 * Why the slack: `nowMs` is the frame time `T`, a whole second. The host
 * runs this code for frame `T` up to 400 ms before `T` (the prefetch lead)
 * and paints the frame at `T`. The job ends at a random ms `E`. The first
 * frame that shows the end is `ceil(E + lead)`, that is `ceil(E)` or
 * `ceil(E) + 1`. With the plain rule `T - E < hold`, the first frame with no
 * row is `ceil(E) + hold`, so the row was on screen for `hold - 1 s` or
 * `hold` (live test: ✔ 6.86 s, ✘ 58.95 s). With one frame of slack, the
 * first frame with no row is `ceil(E) + hold + 1 s`. Thus the row is on
 * screen for `hold` or `hold + 1 s`: never less than the hold, and at most
 * 1 s more.
 */
export function isShown(r: JobRecord, nowMs: number): boolean {
  if (r.status.kind === "running") return true
  const end = endedMs(r.status)
  return end !== undefined && nowMs - end < holdMs(r.status) + HOLD_SLACK_MS
}

/** The number in a job id (`j10` is 10), for the row order. */
function idNumber(id: string): number {
  const m = /\d+/.exec(id)
  return m ? Number(m[0]) : Number.POSITIVE_INFINITY
}

/** Order by the number in the job id (`j9` before `j10`), then by the id text. */
export function compareIds(a: string, b: string): number {
  const d = idNumber(a) - idNumber(b)
  if (d !== 0 && Number.isFinite(d)) return d
  return a < b ? -1 : a > b ? 1 : 0
}

/** The jobs that have a row at `nowMs`, in job-id order. */
export function visibleJobs(records: readonly JobRecord[], nowMs: number): JobRecord[] {
  return records.filter((r) => isShown(r, nowMs)).sort((a, b) => compareIds(a.id, b.id))
}

/** The state of a running job from the time since its log last grew. */
function liveState(act: Activity | undefined, nowMs: number, live: BgLiveConfig): RowState {
  if (!act) return "run"
  const silent = nowMs - act.lastGrowthAt
  if (silent >= live.stalledMs) return "stall"
  if (silent >= live.quietMs) return "quiet"
  return "run"
}

/** The state of a row, from the job status and its activity. */
export function rowState(
  r: JobRecord,
  act: Activity | undefined,
  nowMs: number,
  live: BgLiveConfig,
): RowState {
  const s = r.status
  switch (s.kind) {
    case "running":
      return liveState(act, nowMs, live)
    case "exited":
      return s.exitCode === 0 ? "ok" : "fail"
    case "timedout":
      return "timeout"
    case "stopped":
      return "stopped"
    case "orphaned":
      return "orphaned"
    default: {
      const _exhaustive: never = s
      throw new Error(`unhandled status kind: ${String(_exhaustive)}`)
    }
  }
}

/** The end word of a failed exit: `exit N`, or `signal X` when no code is known. */
function exitWord(s: JobStatus): string {
  if (s.kind !== "exited") return ""
  if (s.exitCode !== undefined) return `exit ${s.exitCode}`
  return s.signal ? `signal ${s.signal}` : "exit ?"
}

/** Join a prefix word and the text: `word · text`, or the word alone. */
function withWord(word: string, text: string | undefined): Pick<RowView, "prefix" | "text"> {
  return text ? { prefix: `${word} · `, text } : { prefix: word, text: "" }
}

/**
 * The plain activity of one row: the state prefix and the text. When
 * `live.activity` is off, the text is empty and only the state word stays.
 */
export function rowView(
  r: JobRecord,
  act: Activity | undefined,
  nowMs: number,
  live: BgLiveConfig,
): RowView {
  const state = rowState(r, act, nowMs, live)
  const show = live.activity
  const last = show ? act?.tail.last : undefined
  const silent = act ? clock(nowMs - act.lastGrowthAt) : ""
  switch (state) {
    case "run":
      return { state, prefix: "", text: last ?? (show ? "waiting for output" : "running") }
    case "quiet":
      return { state, ...withWord(`quiet ${silent}`, last ?? (show ? "no output yet" : "")) }
    case "stall":
      return { state, ...withWord(`stalled ${silent}`, last ?? (show ? "no output yet" : "")) }
    case "ok":
      return { state, prefix: "", text: last ?? "done" }
    case "fail":
      return { state, ...withWord(exitWord(r.status), show ? (act?.tail.failure ?? last) : "") }
    case "timeout":
      return { state, ...withWord("timed out", last) }
    case "stopped":
      return { state, ...withWord("stopped", last) }
    case "orphaned":
      return { state, ...withWord("orphaned", last) }
    default: {
      const _exhaustive: never = state
      throw new Error(`unhandled row state: ${String(_exhaustive)}`)
    }
  }
}

/**
 * The maximum time in ms that the host computes a frame before its frame time
 * (the prefetch lead). See `LiveAreaHandlerContext.nowMs` in core: a call can
 * start up to 400 ms before its frame.
 */
export const LEAD_MS = 400

/**
 * The clock of a row: time since the start, frozen at the end of the job.
 *
 * Let `S` be the start, `E` the end and `T` the frame time (`nowMs`, a whole
 * second). A running clock is `floor(T - S)`. The frozen clock is
 * `floor(E - S + LEAD_MS)`. All values are in seconds here.
 *
 * Proof that the clock never goes back when the job ends. Let `T` be the
 * frame of the last call that shows the running clock. That call started at a
 * real time `r < E`, because the record still ran.
 * - A periodic call, or an event in the last `LEAD_MS` before `T`, starts at
 *   `r >= T - LEAD_MS`. Thus `T - LEAD_MS < E`.
 * - An event outside that window gets `T = floor(r) <= r < E`.
 * In both cases `T < E + LEAD_MS`, thus `floor(T - S) <= floor(E - S + LEAD_MS)`.
 * The frozen clock is never less than the last running clock.
 *
 * The final step is +0 or +1. The periodic call for the last whole second
 * `T' < E + LEAD_MS` starts before `E` and shows `floor(T' - S)`. As
 * `T' > E + LEAD_MS - 1`, that clock is at least the frozen clock minus 1.
 *
 * The frozen clock shows at most `LEAD_MS` more than the real run time (the
 * old rule rounded up, thus up to 1 s more, and stepped +2). The rule needs
 * no state.
 */
export function rowClock(r: JobRecord, nowMs: number): string {
  const start = Date.parse(r.spawnedAt)
  if (!Number.isFinite(start)) return clock(0)
  const end = endedMs(r.status)
  if (end === undefined) return clock(nowMs - start)
  return clock(Math.floor((end - start + LEAD_MS) / 1000) * 1000)
}

// ---------------------------------------------------------------------------
// Paint
// ---------------------------------------------------------------------------

/** Paint `text` with a palette or code color. Plain until the UI setup runs. */
function paint(open: string, text: string): string {
  return slots.color(true, open, text)
}

/** The dark gray of the panel chrome (tree glyphs, separators). */
function chrome(text: string): string {
  return paint(slots.codes.DARK_GRAY, text)
}

/** The dim style of the activity text. */
function dimText(text: string): string {
  return text.length > 0 ? `${slots.codes.DIM}${text}${slots.codes.BOLD_CLOSE}` : ""
}

/** The color of a row state. The stalled gold is the "attention" color. */
function stateColor(state: RowState): string {
  switch (state) {
    case "run":
    case "quiet":
      return slots.palette.sky
    case "stall":
      return slots.palette.gold
    case "ok":
      return slots.palette.green
    case "fail":
    case "timeout":
    case "orphaned":
      return slots.palette.red
    case "stopped":
      return slots.codes.DIM
    default: {
      const _exhaustive: never = state
      throw new Error(`unhandled row state: ${String(_exhaustive)}`)
    }
  }
}

/** The glyph of a row. Running and quiet blink. Stalled is a steady gold `○`. */
function rowGlyph(id: string, state: RowState, nowMs: number): string {
  switch (state) {
    case "run":
    case "quiet":
      return blinkDot(blinkPhase(id), nowMs)
    case "stall":
      return paint(stateColor(state), "○")
    case "ok":
      return paint(stateColor(state), "✔")
    case "fail":
    case "orphaned":
      return paint(stateColor(state), "✘")
    case "timeout":
      return paint(stateColor(state), "⧗")
    case "stopped":
      return paint(stateColor(state), "■")
    default: {
      const _exhaustive: never = state
      throw new Error(`unhandled row state: ${String(_exhaustive)}`)
    }
  }
}

/** The counts of the header, in the fixed order of the header. */
interface Counts {
  readonly running: number
  readonly failed: number
  readonly timedOut: number
  readonly stopped: number
  readonly done: number
}

function countStates(states: readonly RowState[]): Counts {
  const n = (...of: RowState[]): number => states.filter((s) => of.includes(s)).length
  return {
    running: n("run", "quiet", "stall"),
    // An orphaned job ended with no exit code: it counts as failed.
    failed: n("fail", "orphaned"),
    timedOut: n("timeout"),
    stopped: n("stopped"),
    done: n("ok"),
  }
}

/** The header glyph: `●` (blink) if a job runs, else `✘`, else `■`, else `✔`. */
function headerGlyph(c: Counts, nowMs: number): string {
  if (c.running > 0) return blinkDot(HEADER_PHASE, nowMs)
  if (c.failed + c.timedOut > 0) return paint(slots.palette.red, "✘")
  if (c.stopped > 0) return paint(slots.codes.DIM, "■")
  return paint(slots.palette.green, "✔")
}

/** The header row: glyph, bold `Jobs`, then the non-zero counts. */
function headerRow(c: Counts, nowMs: number, budget: number): string {
  const parts: string[] = []
  if (c.running > 0) parts.push(paint(slots.palette.sky, `${c.running} running`))
  if (c.failed > 0) parts.push(paint(slots.palette.red, `${c.failed} failed`))
  if (c.timedOut > 0) parts.push(paint(slots.palette.red, `${c.timedOut} timed out`))
  if (c.stopped > 0) parts.push(paint(slots.codes.DIM, `${c.stopped} stopped`))
  if (c.done > 0) parts.push(paint(slots.palette.green, `${c.done} done`))
  const sep = ` ${chrome("·")} `
  const title = `${slots.codes.BOLD}Jobs${slots.codes.BOLD_CLOSE}`
  return cut(`${headerGlyph(c, nowMs)} ${title}${sep}${parts.join(sep)}`, budget)
}

/** Pad `text` on the right to `n` cells. */
function padEnd(text: string, n: number): string {
  return text + " ".repeat(Math.max(0, n - displayWidth(text)))
}

/** Pad `text` on the left to `n` cells. */
function padStart(text: string, n: number): string {
  return " ".repeat(Math.max(0, n - displayWidth(text))) + text
}

/** One prepared row: the record, its plain label and its view. */
interface Row {
  readonly r: JobRecord
  readonly label: string
  readonly view: RowView
}

/** The column widths of the job rows. A `labelW` of 0 means no label column. */
interface Columns {
  readonly idW: number
  readonly clockW: number
  readonly labelW: number
}

/** The min width of the clock column: `m:ss` and `30:00` fit. */
const MIN_CLOCK_W = 5

/**
 * Fit the columns to the budget. The clock column is as wide as the widest
 * clock (`120h00` is 6 cells). The label is at most {@link MAX_LABEL} cells.
 * On a narrow terminal the label shrinks (to {@link MIN_LABEL}) to keep
 * {@link MIN_ACTIVITY} cells for the activity. When the budget cannot hold
 * the min label and the min activity, the label column goes, and the row
 * keeps `›` and the activity (the state prefix first).
 */
function fitColumns(rows: readonly Row[], budget: number, nowMs: number): Columns {
  const idW = Math.max(...rows.map((x) => displayWidth(x.r.id))) + 1
  const clockW = Math.max(MIN_CLOCK_W, ...rows.map((x) => displayWidth(rowClock(x.r, nowMs))))
  let labelW = Math.min(MAX_LABEL, Math.max(...rows.map((x) => displayWidth(x.label))))
  // tree + space, glyph + space, id column, clock, space.
  const fixed = 2 + 2 + idW + clockW + 1
  const arrow = 3 // " › "
  if (budget < fixed + MIN_LABEL + arrow + MIN_ACTIVITY) return { idW, clockW, labelW: 0 }
  if (budget - fixed - labelW - arrow < MIN_ACTIVITY) {
    labelW = Math.min(labelW, budget - fixed - arrow - MIN_ACTIVITY)
  }
  return { idW, clockW, labelW }
}

/** One job row, at most `budget` cells. */
function jobRow(row: Row, tree: string, cols: Columns, nowMs: number, budget: number): string {
  const { r, view } = row
  const label = cols.labelW > 0 ? `${padEnd(cut(row.label, cols.labelW), cols.labelW)} ` : ""
  const head =
    `${chrome(tree)} ${rowGlyph(r.id, view.state, nowMs)} ${padEnd(r.id, cols.idW)}` +
    `${padStart(rowClock(r, nowMs), cols.clockW)} ${label}${chrome("›")} `
  // displayWidth does not count the color codes.
  const room = budget - displayWidth(head)
  const prefix = cut(view.prefix, room)
  const text = cut(view.text, room - displayWidth(prefix))
  const styledPrefix = prefix.length > 0 ? paint(stateColor(view.state), prefix) : ""
  // The last cut is a guard for a very narrow terminal.
  return cut(`${head}${styledPrefix}${dimText(text)}`, budget)
}

/** The `+N more` row, with the count of stalled jobs in it. */
function moreRow(hidden: readonly Row[], budget: number): string {
  const stalled = hidden.filter((x) => x.view.state === "stall").length
  const more = slots.color(true, slots.codes.LIGHT_GRAY, `+${hidden.length} more`)
  const tail =
    stalled > 0 ? ` ${chrome("·")} ${paint(slots.palette.gold, `${stalled} stalled`)}` : ""
  return cut(`${chrome("╰")} ${more}${tail}`, budget)
}

/** The plain label of a job: its description, else its command, on one line. */
function labelOf(r: JobRecord): string {
  return (r.description ? r.description : r.command).replace(/\s+/g, " ").trim()
}

/**
 * Render the live panel, or `null` when no job has a row. No row is wider
 * than the budget (`cols - max(1, reserved)`, at least 1 cell). The host
 * splits the value on `\n`. Pure.
 */
export function renderWidget(records: readonly JobRecord[], opts: WidgetOptions): string | null {
  const { nowMs } = opts
  const jobs = visibleJobs(records, nowMs)
  if (jobs.length === 0) return null

  const live = opts.live ?? defaultLiveConfig()
  const budget = Math.max(1, (opts.cols ?? Infinity) - Math.max(1, opts.reserved ?? 1))
  const maxRows = Math.max(2, opts.maxRows ?? MAX_ROWS)
  const rows: Row[] = jobs.map((r) => ({
    r,
    label: labelOf(r),
    view: rowView(r, opts.activity?.(r), nowMs, live),
  }))

  const shown = rows.length > maxRows ? rows.slice(0, maxRows - 1) : rows
  const hidden = rows.slice(shown.length)
  const cols = fitColumns(shown, budget, nowMs)

  const lines = [headerRow(countStates(rows.map((x) => x.view.state)), nowMs, budget)]
  shown.forEach((row, i) => {
    const last = hidden.length === 0 && i === shown.length - 1
    lines.push(jobRow(row, last ? "╰" : "├", cols, nowMs, budget))
  })
  if (hidden.length > 0) lines.push(moreRow(hidden, budget))
  return lines.join("\n")
}
