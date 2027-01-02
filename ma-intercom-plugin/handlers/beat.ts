/**
 * The intercom heartbeat — a live-area footer slot that ticks every few
 * seconds. It publishes this session's presence, wakes the REPL when a
 * ping/interrupt arrives (via `prompt.inject`), and paints the ambient
 * `⇆ intercom · N online` footer.
 *
 * Thin imperative shell: supplies real fs/clock/emit to the pure `runBeat`
 * core. The slot lifecycle (in-flight guard, timeout, abort on REPL close) is
 * owned by the host's live-area scheduler.
 *
 * @module handlers/beat
 */

import { statSync } from "node:fs"

import { toBeatNotice } from "../lib/arrival-notice.ts"
import { type BeatDeps, runBeat } from "../lib/beat.ts"
import { presenceDisabled, resolveThresholds } from "../lib/config.ts"
import { advanceCursor, type Cursor, readCursor, resetCursor } from "../lib/cursors.ts"
import { runGc } from "../lib/gc.ts"
import type { LiveAreaHandlerContext } from "../lib/host-types.ts"
import { selfIdentity, thisHost } from "../lib/identity.ts"
import { sessionOffers } from "../lib/inbox-offers.ts"
import { nodeInboxIo, READ_WINDOW_BYTES } from "../lib/inbox-reader.ts"
import { type InboxScan, scanInbox } from "../lib/inbox-scan.ts"
import { cursorPath, inboxPath, sessionLogPath } from "../lib/paths.ts"
import { phaseFromMtime } from "../lib/presence.ts"
import { readSelfState, selfStatePath } from "../lib/selfstate.ts"
import { makeLocalFsTransport, realPidAlive } from "../lib/service.ts"
import { createWakeState, type WakeState } from "../lib/wake-policy.ts"

/** Read a file's mtime in ms, or null when it doesn't exist / can't stat. */
function mtimeMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs
  } catch {
    return null
  }
}

/**
 * The wake state of each session, by cursor file. The host imports this module
 * once and calls the same function on each beat, so the state stays until the
 * process ends. A process can change its session, so there can be more than one.
 */
const wakeStates = new Map<string, WakeState>()

function wakeStateFor(key: string): WakeState {
  const known = wakeStates.get(key)
  if (known) return known
  const state = createWakeState()
  wakeStates.set(key, state)
  return state
}

/** One scan step. It also keeps the offers of the attachment valid and their counts exact. */
function scanWithOffers(path: string, cursorFile: string, cursor: Cursor): InboxScan {
  const offers = sessionOffers.find(cursorFile)
  offers?.check(path, nodeInboxIo.stat(path))
  // The check of the offers can read one byte, which is part of the window.
  const scan = scanInbox(path, cursor, { maxBytes: READ_WINDOW_BYTES - 1 })
  // The same file was truncated, so the positions of the offers are wrong too.
  if (scan.reset && scan.reset.ino === cursor.pos?.ino) offers?.clear()
  if (scan.marks?.countAt) offers?.learnCounts(scan.marks.countAt)
  return scan
}

/** Live-area heartbeat slot handler. */
export default async function beat(ctx: LiveAreaHandlerContext): Promise<string | null> {
  if (presenceDisabled(ctx.env)) return null
  const self = selfIdentity(ctx.agent, ctx.env)
  if (!self) return null

  const env = ctx.env
  // Real time, not the host frame time `ctx.nowMs`. This slot uses the time
  // for logic only: the presence write, the GC, the liveness probe and the
  // busy phase. The footer shows counts and a title, with no time text. If a
  // later change adds time text to the footer, use `ctx.nowMs` for that text.
  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const state = readSelfState(selfStatePath(self.sid, env), nowIso)
  const thresholds = resolveThresholds(env)
  const host = thisHost()

  // Garbage-collect the store on startup (tick 0) and roughly once a minute
  // after, so the presence dir doesn't accumulate dead sessions (the graveyard
  // that otherwise inflates the roster, e.g. "606 peers"). Best-effort; runGc
  // never throws. GC_EVERY_TICKS * heartbeatMs ≈ 60s at the default 5s cadence.
  const GC_EVERY_TICKS = 12
  if (ctx.tick === 0 || ctx.tick % GC_EVERY_TICKS === 0) {
    runGc({ env, now: nowMs, thresholds, pidAlive: realPidAlive, host })
  }

  // Derive busy/idle from how recently OUR OWN transcript was written. A turn
  // streams into the JSONL, so a fresh mtime ⇒ busy. Window = a few heartbeats
  // so a lull between tool calls doesn't flip us to idle. This is robust across
  // resume and needs no turn-lifecycle events (which the host doesn't emit yet).
  const phase = phaseFromMtime(
    mtimeMs(sessionLogPath(self.sid, env)),
    nowMs,
    thresholds.heartbeatMs * 2,
  )

  // Presence and roster use the local transport. The inbox owner is always
  // local, so the heartbeat reads its file directly, in bounded steps. The saved
  // title is read separately through the host and never included in presence.
  const transport = makeLocalFsTransport(env, self.sid)
  const cursorFile = cursorPath(self.sid, env)
  const deps: BeatDeps = {
    self,
    sessionTitle: ctx.host?.sessions?.title?.(self.sid),
    state: {
      phase,
      activity: state.activity,
      cwd: ctx.cwd,
      projectRoot: ctx.cwd,
    },
    startedAt: state.startedAt,
    nowMs,
    thresholds,
    probe: { now: nowMs, pidAlive: realPidAlive, host },
    publish: (rec) => transport.publishPresence(rec),
    // Footer counts intercom peers only (own feed), not the sub-agents graveyard.
    readAllPresence: () => transport.readPresence(),
    readMyCursor: () => readCursor(cursorFile),
    scanMyInbox: (cursor) => scanWithOffers(inboxPath(self.sid, env), cursorFile, cursor),
    mailInFlight: () => sessionOffers.find(cursorFile)?.coverage(),
    resetMyCursor: (identity) => resetCursor(cursorFile, identity),
    // Merge-on-write (Math.max per field) so the heartbeat's `woken` advance
    // never clobbers a concurrent `seen`/`read` advance from the attachment or
    // the Inbox tool in this same process.
    writeMyCursor: (c) => advanceCursor(cursorFile, c),
    wakeState: wakeStateFor(cursorFile),
    emit: (channel, payload) => {
      // With no emitter the wake is not sent, so it must stay pending.
      if (!ctx.emit) throw new Error("the host gave no emitter")
      ctx.emit(channel, payload)
    },
  }

  const result = runBeat(deps)

  // TUI notification: surface newly arrived messages so the user sees them even
  // when the agent is mid-turn or idle. We no longer hand-draw a box to stderr
  // (that bypassed the host's framing, html-escaped the body, and was never
  // persisted). Instead we emit a structured notice on the shared bus and let
  // the HOST own framing, escaping, routing, and persistence to the session log.
  // This shell decides WHEN to notify; `toBeatNotice` owns WHAT the notice
  // looks like (icon/title/color/rows/text), so presentation stays out of here.
  // One notice per beat, so that a flood of messages cannot flood the screen.
  const notice = toBeatNotice(result.fresh, result.oversized)
  if (notice) {
    try {
      ctx.emit?.("notification.emit", notice)
    } catch {
      // best-effort
    }
  }

  return result.footer
}
