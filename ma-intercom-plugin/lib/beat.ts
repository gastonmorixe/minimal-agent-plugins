/**
 * One heartbeat tick, parameterized over its IO so it's directly testable with
 * a fake clock, an in-memory presence store, and a capturing emit.
 *
 * A tick does three things:
 *   1. Publishes THIS session's presence record (the liveness signal peers
 *      derive aliveness from).
 *   2. Drains the wake channel: messages past the `woken` and `seen` marks
 *      trigger at most ONE `prompt.inject` nudge, so an idle REPL wakes between
 *      turns and renders the inbox attachment. `lib/wake-policy.ts` limits how
 *      often that occurs.
 *   3. Returns the ambient footer line (counts), or null when alone.
 *
 * The heartbeat handler is a thin wrapper that supplies real fs/clock/emit.
 *
 * @module lib/beat
 */

import type { Thresholds } from "./config.ts"
import type { Cursor, CursorMarks } from "./cursors.ts"
import type { Envelope } from "./envelope.ts"
import type { SelfIdentity } from "./identity.ts"
import type { Coverage } from "./inbox-offers.ts"
import type { FileIdentity, OversizedLine } from "./inbox-reader.ts"
import { type InboxScan, settledMarks } from "./inbox-scan.ts"
import type { Liveness, LivenessProbe } from "./liveness.ts"
import { classifyLiveness } from "./liveness.ts"
import type { PresenceRecord, SelfPhase } from "./presence.ts"
import { renderFooter } from "./render.ts"
import { buildRoster, mergePresence, type RosterCounts, rosterCounts } from "./roster.ts"
import { finishWake, planWake, type WakeState } from "./wake-policy.ts"

/** The mutable bits a session reports about itself each beat. */
export interface SelfState {
  readonly phase: SelfPhase
  readonly activity: string | null
  readonly cwd: string
  readonly projectRoot: string
  /** Set true on the final (shutdown) beat. */
  readonly gone?: boolean
  /**
   * Team ids this session currently belongs to. Optional + absent-means-none:
   * omit (or pass `[]`) and the presence record carries no `teams` key, staying
   * byte-identical to pre-Teams Intercom.
   */
  readonly teams?: readonly string[]
}

/** Build this session's presence record from identity + current self-state. */
export function buildSelfPresenceRecord(
  self: SelfIdentity,
  state: SelfState,
  startedAt: string,
  nowIso: string,
): PresenceRecord {
  return {
    v: 1,
    sid: self.sid,
    short: self.short,
    pid: self.pid,
    host: self.host,
    ts: nowIso,
    startedAt,
    agentVersion: self.agentVersion,
    model: self.model,
    cwd: state.cwd,
    projectRoot: state.projectRoot,
    phase: state.phase,
    activity: state.activity,
    // The opt-in name rides every beat when set; absent ⇒ omitted (unnamed).
    ...(self.name ? { name: self.name } : {}),
    ...(state.gone ? { gone: true as const } : {}),
    // computerId is always known for a live self-record (identity mints it); a
    // teamless session omits `teams` so its on-disk shape is unchanged.
    ...(self.computerId ? { computerId: self.computerId } : {}),
    ...(state.teams && state.teams.length > 0 ? { teams: [...state.teams] } : {}),
  }
}

/** Inputs to {@link runBeat}. */
export interface BeatDeps {
  readonly self: SelfIdentity
  readonly state: SelfState
  readonly startedAt: string
  readonly nowMs: number
  readonly thresholds: Thresholds
  readonly probe: LivenessProbe
  /** Saved title of this session, displayed locally only. */
  readonly sessionTitle?: string | null
  /** Publish this session's presence record (atomic write). */
  readonly publish: (rec: PresenceRecord) => void
  /** Read all presence records (own feed + adapted sub-agents feed, merged by caller). */
  readonly readAllPresence: () => PresenceRecord[]
  /** Read my cursor. */
  readonly readMyCursor: () => Cursor
  /** Read the next bounded part of my inbox, from the position in my cursor. */
  readonly scanMyInbox: (cursor: Cursor) => InboxScan
  /** Set my cursor back to zero, because the inbox file is a different one. */
  readonly resetMyCursor: (identity: FileIdentity) => void
  /** Persist my cursor after advancing `woken` and the scan position. */
  readonly writeMyCursor: (marks: CursorMarks) => void
  /** Pending mail and the wait, kept in memory from beat to beat. A beat changes it. */
  readonly wakeState: WakeState
  /** The mail that waits for an answer of the model. Called after the scan. Absent: none. */
  readonly mailInFlight?: () => Coverage | undefined
  /** Prompt injection (the wake channel). It must throw when nothing can receive it. */
  readonly emit: (channel: string, payload: unknown) => void
}

/** Result of a beat: the footer line (or null) plus a debug summary. */
export interface BeatResult {
  readonly footer: string | null
  readonly counts: RosterCounts
  /** Messages that this beat announced for the first time. 0 when it sent no wake. */
  readonly woke: number
  /** New messages of this beat, for the user notice, also when their wake must wait. */
  readonly fresh: readonly Envelope[]
  /** Malformed long lines that this beat finished skipping. Each one is reported once. */
  readonly oversized: readonly OversizedLine[]
}

/**
 * Run one heartbeat tick. Publishes presence, drains the wake channel, returns
 * the footer. Pure given the injected IO.
 */
export function runBeat(deps: BeatDeps): BeatResult {
  const nowIso = new Date(deps.nowMs).toISOString()

  // 1. Publish my presence (best-effort; never throw out of a beat).
  const rec = buildSelfPresenceRecord(deps.self, deps.state, deps.startedAt, nowIso)
  try {
    deps.publish(rec)
  } catch {
    // ignore — a failed presence write must not break the REPL
  }

  // 2. Drain the wake channel (all message kinds wake the peer).
  let woke = 0
  let fresh: readonly Envelope[] = []
  let oversized: readonly OversizedLine[] = []
  try {
    const stored = deps.readMyCursor()
    const scan = deps.scanMyInbox(stored)
    if (scan.reset) deps.resetMyCursor(scan.reset)
    const plan = planWake(deps.wakeState, stored, scan, deps.nowMs, deps.mailInFlight?.())
    fresh = plan.arrived.map((item) => item.env)
    oversized = plan.oversized
    if (plan.text !== null) {
      // If `emit` throws, `woken` does not advance, so the next beat retries.
      let sent = false
      try {
        deps.emit("prompt.inject", {
          text: plan.text,
          source: "intercom",
          coalesceKey: "intercom-wake",
        })
        sent = true
        woke = plan.count
      } catch {
        // The wake stays pending.
      }
      finishWake(deps.wakeState, plan, sent, deps.nowMs)
    }
    // The scan position always moves. `woken` moves only when no scanned mail
    // still needs a wake, so that a restart can find the mail that does. Mail in
    // flight with no wake can still need one.
    const settled = woke === plan.count && !plan.held
    const marks = settled ? settledMarks(scan, scan.reset ? 0 : stored.woken) : scan.marks
    if (marks) deps.writeMyCursor(marks)
  } catch {
    // ignore — wake is best-effort
  }

  // 3. Footer.
  const records = deps.readAllPresence()
  const rows = buildRoster(records, {
    thresholds: deps.thresholds,
    probe: deps.probe,
    selfSid: deps.self.sid,
  })
  const counts = rosterCounts(rows)
  return { footer: renderFooter(counts, deps.sessionTitle), counts, woke, fresh, oversized }
}

export type { Liveness }
/** Re-export so the handler can merge feeds without another import. */
export { classifyLiveness, mergePresence }
