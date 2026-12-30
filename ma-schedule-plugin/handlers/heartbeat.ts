/**
 * The scheduler heartbeat — a live-area slot that ticks ≥1s.
 *
 * Thin imperative shell: it supplies the wall clock + `ctx.emit` (the
 * prompt-inject port) to the pure {@link runTick} core, which loads the
 * cron store, fires due tasks between turns, persists the mutated set, and
 * returns the footer status row. The slot lifecycle (in-flight guard,
 * timeout, abort on REPL close) is owned by the host's `LiveAreaScheduler`.
 *
 * @module schedule/handlers/heartbeat
 */

import { frameNow } from "../lib/frame-now.ts"
import type { LiveAreaHandlerContext } from "../lib/host-types.ts"
import { cronStoreForSession } from "../lib/store.ts"
import { runTick } from "../lib/tick.ts"

/**
 * Live-area heartbeat: ticks the cron store between turns, fires due tasks
 * as injected prompts, and returns the widget line (or null when idle).
 */
export default async function heartbeat(ctx: LiveAreaHandlerContext): Promise<string | null> {
  if (ctx.env.MINIMAL_AGENT_DISABLE_CRON === "1") return null
  const sid = ctx.agent?.sessionId
  if (!sid) return null

  // Real time for the due checks. The frame time for the status row text.
  const now = Date.now()
  const columns = ctx.tui?.columns
  return runTick({
    ...(columns !== undefined ? { columns } : {}),
    store: cronStoreForSession(sid, ctx.env),
    emit: (channel, payload) => ctx.emit?.(channel, payload),
    now,
    displayNow: frameNow(ctx, now),
    firstTick: ctx.tick === 0,
  })
}
