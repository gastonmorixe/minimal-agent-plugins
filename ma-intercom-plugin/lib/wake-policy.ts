/**
 * When the heartbeat wakes the session, and with what text.
 *
 * Each wake that waits in the queue of a busy session can start one model
 * call. So while the session consumes no mail, the wakes get further apart.
 * Mail that comes in a wait stays pending, and one later wake covers it.
 *
 * Only mail with no wake yet can start one. But a host can replace a queued
 * wake with a later one, so each text covers all mail that nothing showed yet.
 *
 * The facts about that mail (sender, interrupt, preview) are in memory. The
 * cursor file shows only that mail after `woken` has no wake yet. After a
 * restart the facts are absent, and the wake then gives the count alone.
 *
 * Mail in flight (`lib/inbox-offers.ts`) starts no wake and is in no wake text.
 * Its facts stay here. When its block is discarded, it gets one wake, but only
 * if no wake announced it before. So a turn that always fails makes no loop.
 *
 * @module lib/wake-policy
 */

import { type Cursor, ZERO_CURSOR } from "./cursors.ts"
import type { Coverage } from "./inbox-offers.ts"
import type { OversizedLine, PositionedEnvelope } from "./inbox-reader.ts"
import type { InboxScan, ScanRange } from "./inbox-scan.ts"
import { cutUnits, INBOX_FIELD_MAX, inboxField } from "./render.ts"
import { sanitizePeerLine, sanitizeTerminalLine } from "./sanitize.ts"

/** The wait after each wake in a row with no consumption. The last one repeats. */
export const WAKE_WAITS_MS: readonly number[] = [5_000, 10_000, 20_000, 40_000, 60_000]

/** A wake or a notice names this number of senders or fewer. */
export const MAX_SENDERS = 5

/** Above this number, only the count of the older messages is known. */
export const MAX_PENDING_FACTS = 5_000

/** Maximum length of the preview in the wake text, in UTF-16 units. */
const MAX_HINT = 140

/** The facts of one message that nothing showed yet. */
interface MailFacts {
  /** Its number in the file, from 1. */
  readonly index: number
  readonly end: number
  readonly sender: string
  readonly interrupt: boolean
  /** Sanitized preview. */
  readonly hint: string
  /** A sent wake covered it. */
  readonly announced: boolean
}

/** Older mail of which only the number is known: after `from`, up to `to`. */
interface MissingFacts {
  readonly from: number
  readonly to: number
  /** The end position of the message `to`. */
  readonly end: number
  /** The number of the last message that a sent wake covered. */
  readonly announced: number
}

interface ConsumedMarks {
  readonly seen: number
  readonly read: number
  readonly seenEnd: number
  readonly readEnd: number
}

/** What one session keeps in memory between beats. Only this module changes it. */
export interface WakeState {
  /** The inode of the inbox file. The device number can change for the same file. */
  ino: string | undefined
  /** The stored cursor that the last beat had to reset. Null for no reset. */
  resetFrom: string | null
  /** All mail before this byte was handled, also when the cursor was not written. */
  handledEnd: number
  /** Mail that nothing showed yet, oldest first. */
  mail: readonly MailFacts[]
  /** Mail before `mail` that nothing showed yet and that has no facts. */
  missing: MissingFacts | null
  /** The marks of the other writers after the last beat. */
  consumed: ConsumedMarks | null
  /** Wakes in a row with no consumption. */
  wakes: number
  lastWakeMs: number
  /** The last wake failed, so the next beat tries again with no wait. */
  retry: boolean
}

/** The state of a session with no beat yet. */
export function createWakeState(): WakeState {
  return {
    ino: undefined,
    resetFrom: null,
    handledEnd: 0,
    mail: [],
    missing: null,
    consumed: null,
    wakes: 0,
    lastWakeMs: 0,
    retry: false,
  }
}

/** What this beat must do about wakes and notices. */
export interface WakePlan {
  /** Messages that have no wake, that nothing showed yet and that are not in flight. */
  readonly count: number
  /** True when mail with no wake is in flight. Then `woken` must not pass it. */
  readonly held: boolean
  /** The end positions of the messages that the text covers. */
  readonly covers: ReadonlySet<number>
  /** The text also covers the mail with no facts. */
  readonly coversMissing: boolean
  /** The text of the wake to send now. Null for no wake in this beat. */
  readonly text: string | null
  /** Mail that no earlier beat handled, for the user notice. */
  readonly arrived: readonly PositionedEnvelope[]
  /** Skipped long lines that no earlier beat handled. */
  readonly oversized: readonly OversizedLine[]
}

/** The first senders, and the number of the others. */
export function listSenders(senders: readonly string[]): string {
  const named = senders.slice(0, MAX_SENDERS).join(", ")
  const others = senders.length - MAX_SENDERS
  return others > 0 ? `${named} and ${others} more` : named
}

/**
 * Peer text as one inert line: no control codes and no framing. The codes go
 * first, because removing one later could join the parts of a tag.
 */
function inertLine(text: string, max: number): string {
  return inboxField(sanitizeTerminalLine(text), max)
}

function toFacts({ env, end }: PositionedEnvelope, index: number): MailFacts {
  return {
    index,
    end,
    sender: inertLine(env.from.short, INBOX_FIELD_MAX.short) || "?",
    interrupt: env.kind === "interrupt",
    hint: cutUnits(sanitizePeerLine(sanitizeTerminalLine(env.body)), MAX_HINT),
    announced: false,
  }
}

/**
 * The text of a wake for all mail that nothing showed yet. It can arrive in a
 * running turn, which has no attachment.
 */
function wakeMessage(mail: readonly MailFacts[], missing: number): string {
  const interrupts = mail.filter((m) => m.interrupt)
  const parts = [`${mail.length + missing} message(s)`]
  if (interrupts.length > 0) parts.push(`${interrupts.length} interrupt(s)`)
  const senders = [...new Set(mail.map((m) => m.sender))]
  const from = senders.length > 0 ? ` from ${listSenders(senders)}` : ""
  const sentences = [`intercom: ${parts.join(", ")}${from}.`]
  const preview = interrupts.at(-1) ?? mail.at(-1)
  if (preview?.hint) {
    sentences.push(`Latest${preview.interrupt ? " interrupt" : ""}: "${preview.hint}"`)
  }
  if (missing > 0) {
    sentences.push(
      "Details of some messages are not known here: there can be more interrupts and senders.",
    )
  }
  sentences.push(
    "Check the intercom-inbox attachment, if present, for messages or a summary.",
    "For missing text use IntercomInbox.",
    "Reply with IntercomSend if you need to.",
  )
  return sentences.join(" ")
}

/** Did another writer move a mark since the last beat? */
function wasConsumed(now: ConsumedMarks, last: ConsumedMarks): boolean {
  return (
    now.seen > last.seen ||
    now.read > last.read ||
    now.seenEnd > last.seenEnd ||
    now.readEnd > last.readEnd
  )
}

function isWaiting(state: WakeState, nowMs: number): boolean {
  if (state.wakes === 0) return false
  const wait = WAKE_WAITS_MS[Math.min(state.wakes, WAKE_WAITS_MS.length) - 1] ?? 0
  const elapsed = nowMs - state.lastWakeMs
  // A clock that went back must not make the wait longer.
  return elapsed >= 0 && elapsed < wait
}

/** The number of messages with no facts after the message `index`. */
function missingAfter(state: WakeState, index: number): number {
  const { missing } = state
  return missing ? Math.max(0, missing.to - Math.max(missing.from, index)) : 0
}

/** Keep at most {@link MAX_PENDING_FACTS} facts. Of the older mail, keep the number. */
function limitFacts(state: WakeState): void {
  const first = state.mail[0]
  const lastDropped = state.mail.at(-MAX_PENDING_FACTS - 1)
  if (!first || !lastDropped) return
  const from = state.missing?.from ?? first.index - 1
  // One number for all of them. It stops at the first message with no wake, so
  // that no wake is lost. The count can then be too high.
  let announced = state.missing?.announced ?? from
  if (announced >= first.index - 1) {
    for (const fact of state.mail.slice(0, -MAX_PENDING_FACTS)) {
      if (!fact.announced) break
      announced = fact.index
    }
  }
  state.missing = { from, to: lastDropped.index, end: lastDropped.end, announced }
  state.mail = state.mail.slice(-MAX_PENDING_FACTS)
}

/** Add the facts of the arrived mail, and remove the mail that was shown. */
function updateFacts(
  state: WakeState,
  arrived: readonly MailFacts[],
  before: { range: ScanRange; end: number; woken: number },
  shown: ConsumedMarks,
): void {
  const { range, end, woken } = before
  if (range.start > state.handledEnd) {
    // Another process read the mail before this step, so its facts are absent.
    state.mail = []
    state.missing =
      range.startCount > woken ? { from: woken, to: range.startCount, end, announced: woken } : null
  }
  const shownCount = Math.max(shown.seen, shown.read)
  const shownEnd = Math.max(shown.seenEnd, shown.readEnd)
  const isUnshown = (at: number, index: number): boolean => index > shownCount && at > shownEnd
  const { missing } = state
  if (missing && !isUnshown(missing.end, missing.to)) state.missing = null
  state.mail = [...state.mail, ...arrived].filter((m) => isUnshown(m.end, m.index))
  limitFacts(state)
}

/** Is the inbox a different file than in the last beat, or absent? */
function isNewFile(
  state: WakeState,
  stored: Cursor,
  scan: InboxScan,
  ino: string | undefined,
): boolean {
  // When a reset was not written, the same old cursor asks for it again.
  const resetFrom = scan.reset ? JSON.stringify(stored) : null
  const isRepeat = resetFrom !== null && resetFrom === state.resetFrom
  state.resetFrom = resetFrom
  if (!scan.range || (scan.reset && !isRepeat)) return true
  // A truncation in place keeps the inode, and the attachment can reset the
  // cursor first. `range.end` is no proof: a rebuild is correctly below it.
  const { size } = scan.range
  if (size !== undefined && size < state.handledEnd) return true
  return state.ino !== undefined && ino !== undefined && state.ino !== ino
}

/** Decide about the wake of this beat. Call {@link finishWake} after the send. */
export function planWake(
  state: WakeState,
  stored: Cursor,
  scan: InboxScan,
  nowMs: number,
  isInFlight: Coverage = () => false,
): WakePlan {
  const cursor = scan.reset ? ZERO_CURSOR : stored
  const ino = scan.marks?.identity?.ino ?? cursor.pos?.ino
  // A different inbox is a new start, also for the waits.
  if (isNewFile(state, stored, scan, ino)) {
    Object.assign(state, createWakeState(), { resetFrom: state.resetFrom })
  }
  state.ino = ino ?? state.ino
  const { range } = scan
  const noWake = { text: null, covers: new Set<number>(), coversMissing: false }
  if (!range) return { ...noWake, count: 0, held: false, arrived: [], oversized: [] }

  const before: ConsumedMarks = {
    seen: cursor.seen,
    read: cursor.read,
    seenEnd: cursor.pos?.seenEnd ?? 0,
    readEnd: cursor.pos?.readEnd ?? 0,
  }
  if (state.consumed && wasConsumed(before, state.consumed)) state.wakes = 0
  // The scan itself sets a count to its position. That is no consumption.
  const shown: ConsumedMarks = {
    ...before,
    seen: scan.marks?.seen ?? before.seen,
    read: scan.marks?.read ?? before.read,
  }
  state.consumed = shown

  const { handledEnd } = state
  const firstIndex = range.count - scan.fresh.length + 1
  const arrived = scan.fresh.filter((item) => item.end > handledEnd)
  const firstArrived = firstIndex + scan.fresh.length - arrived.length
  const facts = arrived.map((item, i) => toFacts(item, firstArrived + i))
  const scanned = {
    range,
    // During a skip, the scan starts inside a line that is not counted.
    end: cursor.pos?.skipFrom ?? range.start,
    woken: cursor.woken,
  }
  updateFacts(state, facts, scanned, shown)
  state.handledEnd = Math.max(handledEnd, range.end)
  const news = {
    arrived,
    oversized: scan.oversized.filter((line) => line.start + line.bytes > handledEnd),
  }

  const shownCount = Math.max(shown.seen, shown.read)
  const covered = Math.max(shownCount, cursor.woken)
  const unannounced = state.mail.filter((m) => !m.announced && m.index > covered)
  const unannouncedMissing = missingAfter(state, Math.max(covered, state.missing?.announced ?? 0))
  const isFree = (m: MailFacts): boolean => !isInFlight(m.end - 1, m.end)
  // Mail with no facts has no positions of its own, so it is free or in flight as a whole.
  const shownEnd = Math.max(shown.seenEnd, shown.readEnd)
  const coversMissing = state.missing !== null && !isInFlight(shownEnd, state.missing.end)
  const waiting = unannounced.filter(isFree)
  const count = waiting.length + (coversMissing ? unannouncedMissing : 0)
  const held = unannounced.length + unannouncedMissing > count
  if (count === 0) {
    state.retry = false
    return { ...news, ...noWake, count, held }
  }
  const firstNew = facts[0]?.index ?? Number.POSITIVE_INFINITY
  const hasNewInterrupt = waiting.some((m) => m.interrupt && m.index >= firstNew)
  if (isWaiting(state, nowMs) && !hasNewInterrupt && !state.retry) {
    return { ...news, ...noWake, count, held }
  }
  const mail = state.mail.filter(isFree)
  const text = wakeMessage(mail, coversMissing ? missingAfter(state, shownCount) : 0)
  return { ...news, count, held, text, covers: new Set(mail.map((m) => m.end)), coversMissing }
}

/** Record the result of the wake that {@link planWake} asked for in `plan`. */
export function finishWake(state: WakeState, plan: WakePlan, sent: boolean, nowMs: number): void {
  state.retry = !sent
  if (!sent) return
  state.wakes += 1
  state.lastWakeMs = nowMs
  state.mail = state.mail.map((m) => (plan.covers.has(m.end) ? { ...m, announced: true } : m))
  const { missing } = state
  if (missing && plan.coversMissing) state.missing = { ...missing, announced: missing.to }
}
