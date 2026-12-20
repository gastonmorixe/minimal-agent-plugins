/**
 * Strategy A (`inline-turn`) of the background summary job: the pending
 * state of one inline request per session, its deadline and its settle
 * (SPEC 5.2, plan 6b sections 2 and 6).
 *
 * Flow:
 *   1. The job arms a request ({@link armInline}) and emits `prompt.inject`
 *      with source {@link INLINE_INJECT_SOURCE} and `ownTurn: true`.
 *   2. The `turn.willStart` hook sees that source ({@link noteInjectTurnStart}).
 *   3. The `memory_summarize` turn attachment sends the instruction one time.
 *   4. The `memory-summary` inline tag handler writes the file.
 *   5. The turn end with that source settles the request ({@link settleInline}):
 *      a done row, or a failed row and a failed mark for the slug.
 *
 * Rules:
 *   1. One request per session. A request blocks a new regen of its scope.
 *   2. One deadline and one unref'd timer per request. The job sets the
 *      deadline to the queue time plus {@link INLINE_DEADLINE_MS}. A turn end
 *      with no matching source before the inject turn starts cuts it to
 *      {@link INLINE_SHORT_DEADLINE_MS} from now. A matching turn start sets
 *      the full deadline again. A matching turn end clears the timer.
 *   3. On expiry: a failed row, the slug is marked failed, the state drops.
 *      A failure after the inject turn started also sets the failed-send
 *      backoff of the job (the turn is paid).
 *   4. A new session id drops every request, with no row. A restart clears
 *      the plugin memory too.
 *   5. Only an exact source match settles. There is no turn id: core runs one
 *      turn at a time per session.
 *
 * @module memory/lib/inline-turn
 */

import type { TargetSnapshot, TurnEndPayload } from "./host-types.ts"
import type { SummaryStrategySlug } from "./memory-config.ts"
import type { RenderFn } from "./summarize.ts"
import {
  inlineDoneRow,
  inlineFailedRow,
  ROW_CHANNEL,
  type SummaryRowPayload,
} from "./summary-rows.ts"

/** `source` of the inject, of its turn start and of its turn end. */
export const INLINE_INJECT_SOURCE = "memory-summary"

/** Text of the injected prompt (SPEC 5.2 step 3). The user sees it. */
export const INLINE_INJECT_TEXT = "Write the memory summary (harness request)."

/** Wall time from the inject to a failed request, in ms (5 min). */
export const INLINE_DEADLINE_MS = 5 * 60 * 1000

/** Deadline after a turn end with no matching source before the inject turn, in ms. */
export const INLINE_SHORT_DEADLINE_MS = 30 * 1000

/**
 * Max length of `memory.md` for this strategy, in characters. A longer file
 * skips the slug (reason `too-large`). The instruction template uses the
 * same value as the max length of the summary.
 */
export const INLINE_MAX_CHARS = 60_000

/** Capture state of a request. */
export type InlineCaptured = "none" | "writing" | "written"

/** Clock of the deadline timers. For tests. */
export interface InlineClock {
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
}

/** One pending inline request. */
export interface PendingInline {
  sid: string
  scope: "global" | "project"
  memoryPath: string
  cwd: string
  /** sha256 of {@link sourceText}: the `source-sha256` of the header. */
  sourceSha256: string
  /** Exact `memory.md` text that the attachment sends. */
  sourceText: string
  /** Time of the inject, in ms. */
  queuedAt: number
  /** Deadline, in ms. */
  deadlineAt: number
  /** True after the turn start with the inject source. */
  injectTurnSeen: boolean
  /** Time of that turn start, in ms. */
  injectTurnStartAt?: number
  /** True after the attachment went out. */
  delivered: boolean
  captured: InlineCaptured
  /** Turn end that came while the write task ran. The task emits its row. */
  endStats?: TurnEndPayload
  /** Live target at arm time: the model of the header. */
  target?: TargetSnapshot
  providerId?: string
  /** `ctx.emit` at arm time, for the rows. */
  emit?: (channel: string, payload?: unknown) => void
  /** Slug after `inline-turn` in the chain, for the failed row. */
  nextSlug?: SummaryStrategySlug
  showRows: boolean
  /** Prompt renderer of the plugin, for the attachment. */
  render: RenderFn
  /**
   * Runs one time when a request fails after the inject turn started (a
   * paid turn). The job sets its failed-send backoff here.
   */
  onPaidFail?: () => void
  timer?: unknown
}

/** Input of {@link armInline}. */
export type ArmInlineInput = Omit<
  PendingInline,
  "queuedAt" | "deadlineAt" | "injectTurnSeen" | "delivered" | "captured" | "timer"
>

const defaultClock: InlineClock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => {
    const t = setTimeout(fn, ms)
    ;(t as { unref?: () => void }).unref?.()
    return t
  },
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

let clock: InlineClock = defaultClock
let currentSid: string | null = null
const pending = new Map<string, PendingInline>()
/** Slugs that failed in the last run, per `memory.md` path. */
const failedSlugs = new Map<string, Set<SummaryStrategySlug>>()

/** Set the clock of the deadline timers. For tests. */
export function setInlineClock(c: InlineClock): void {
  clock = c
}

/** Time of the inline clock, in ms. */
export function inlineNow(): number {
  return clock.now()
}

/** Drop every request and timer, the failed marks and the session. Set the default clock. */
export function resetInlineState(): void {
  for (const p of pending.values()) clearDeadline(p)
  pending.clear()
  failedSlugs.clear()
  currentSid = null
  clock = defaultClock
}

/**
 * Note the session id of an entry point. The first call with a new id
 * drops every request and timer, with no row.
 */
export function noteSession(sid: string | null | undefined): void {
  if (!sid) return
  if (currentSid === sid) return
  if (currentSid !== null) {
    for (const p of pending.values()) clearDeadline(p)
    pending.clear()
  }
  currentSid = sid
}

/** The pending request of a session. */
export function getPendingInline(sid: string): PendingInline | undefined {
  return pending.get(sid)
}

/** Mark a slug failed for the scope of `memoryPath`. The next regen tries the next slug. */
export function markSlugFailed(memoryPath: string, slug: SummaryStrategySlug): void {
  let set = failedSlugs.get(memoryPath)
  if (!set) {
    set = new Set()
    failedSlugs.set(memoryPath, set)
  }
  set.add(slug)
}

/** True when the slug failed in the last run of the scope. Clears the mark. */
export function takeSlugFailed(memoryPath: string, slug: SummaryStrategySlug): boolean {
  const set = failedSlugs.get(memoryPath)
  if (!set?.has(slug)) return false
  set.delete(slug)
  if (set.size === 0) failedSlugs.delete(memoryPath)
  return true
}

function clearDeadline(p: PendingInline): void {
  if (p.timer === undefined) return
  try {
    clock.clearTimer(p.timer)
  } catch {
    // A timer failure must not stop the plugin.
  }
  p.timer = undefined
}

function setDeadline(p: PendingInline, at: number): void {
  clearDeadline(p)
  p.deadlineAt = at
  const ms = Math.max(0, at - clock.now())
  p.timer = clock.setTimer(() => expire(p), ms)
}

/** Send a row through the emit of the arm. Never throws. */
export function emitInlineRow(p: PendingInline, row: SummaryRowPayload): void {
  if (!p.showRows || !p.emit) return
  try {
    p.emit(ROW_CHANNEL, row)
  } catch {
    // A row failure must not stop the plugin.
  }
}

/** Drop `p` when it is still the request of its session. */
export function dropInline(p: PendingInline): void {
  clearDeadline(p)
  if (pending.get(p.sid) === p) pending.delete(p.sid)
}

/**
 * Fail `p`: a failed row, a failed mark for the slug, and the state drops.
 * After the inject turn started, the turn is paid: {@link PendingInline.onPaidFail}
 * runs too. Before that, no backoff.
 */
export function failInline(p: PendingInline, label: string): void {
  if (pending.get(p.sid) !== p) return
  emitInlineRow(p, inlineFailedRow(label, p.nextSlug))
  markSlugFailed(p.memoryPath, "inline-turn")
  if (p.injectTurnSeen) {
    try {
      p.onPaidFail?.()
    } catch {
      // A backoff failure must not stop the plugin.
    }
  }
  dropInline(p)
}

function fallbackMs(p: PendingInline): number {
  return clock.now() - (p.injectTurnStartAt ?? p.queuedAt)
}

function expire(p: PendingInline): void {
  p.timer = undefined
  if (pending.get(p.sid) !== p) return
  if (p.captured === "written") {
    emitInlineRow(p, inlineDoneRow({ ok: true }, fallbackMs(p)))
    dropInline(p)
    return
  }
  if (p.captured === "writing") {
    // The write task emits the row when it ends.
    p.endStats = { ok: true, durationMs: fallbackMs(p) }
    return
  }
  failInline(p, "no turn end")
}

/** Arm a request for `input.sid`. Sets the full deadline. */
export function armInline(input: ArmInlineInput): PendingInline {
  noteSession(input.sid)
  const old = pending.get(input.sid)
  if (old) dropInline(old)
  const now = clock.now()
  const p: PendingInline = {
    ...input,
    queuedAt: now,
    deadlineAt: now + INLINE_DEADLINE_MS,
    injectTurnSeen: false,
    delivered: false,
    captured: "none",
  }
  pending.set(input.sid, p)
  setDeadline(p, p.deadlineAt)
  return p
}

/** A turn starts. The inject source marks the inject turn and sets the full deadline again. */
export function noteInjectTurnStart(sid: string, source: unknown): void {
  const p = pending.get(sid)
  if (!p || source !== INLINE_INJECT_SOURCE) return
  p.injectTurnSeen = true
  p.injectTurnStartAt = clock.now()
  setDeadline(p, p.queuedAt + INLINE_DEADLINE_MS)
}

/** Body of the `memory-summarize` attachment, or null. Marks the request delivered. */
export function takeInlineDelivery(sid: string): PendingInline | null {
  const p = pending.get(sid)
  if (!p || !p.injectTurnSeen || p.delivered) return null
  p.delivered = true
  return p
}

/**
 * A turn ends (`turn.didEnd` or `turn.aborted`). Only the source
 * {@link INLINE_INJECT_SOURCE} settles. Another end before the inject turn
 * starts cuts the deadline. `onNoSlug` runs when a failed request has no
 * next slug.
 */
export function settleInline(sid: string, end: TurnEndPayload, onNoSlug: () => void): void {
  const p = pending.get(sid)
  if (!p) return
  if (end.source !== INLINE_INJECT_SOURCE) {
    if (!p.injectTurnSeen) {
      const cut = clock.now() + INLINE_SHORT_DEADLINE_MS
      if (cut < p.deadlineAt) setDeadline(p, cut)
    }
    return
  }
  clearDeadline(p)
  if (p.captured === "written") {
    emitInlineRow(p, inlineDoneRow(end, fallbackMs(p)))
    dropInline(p)
    return
  }
  if (p.captured === "writing") {
    p.endStats = end
    return
  }
  const next = p.nextSlug
  failInline(p, "no capture")
  if (!next) onNoSlug()
}

/** The write task ended. Emit the done row when the turn already ended. */
export function noteInlineWritten(p: PendingInline): void {
  p.captured = "written"
  if (p.endStats === undefined) return
  emitInlineRow(p, inlineDoneRow(p.endStats, fallbackMs(p)))
  dropInline(p)
}
