/**
 * The fleet supervisor — a live-area slot that ticks ≥1s. Thin shell: builds
 * real deps from `ctx` and runs the pure {@link runSupervisor} pass (probe →
 * tick → persist → effects → widget). Disabled by `MINIMAL_AGENT_DISABLE_SUBAGENTS=1`.
 *
 * @module sub-agents/handlers/heartbeat
 */

import { reportBackgroundCount } from "../lib/background-count.ts"
import { supervisorDepsFromCtx } from "../lib/handler-deps.ts"
import { noteHeartbeatTick } from "../lib/headless-supervisor.ts"
import type { LiveAreaHandlerContext } from "../lib/host-types.ts"
import { runSupervisor } from "../lib/supervisor-shell.ts"

/**
 * Live-area heartbeat: advances the sub-agent supervisor state machine
 * between turns and returns the fleet widget line (or null when no workers).
 */
export default async function heartbeat(ctx: LiveAreaHandlerContext): Promise<string | null> {
  if (ctx.env.MINIMAL_AGENT_DISABLE_SUBAGENTS === "1") return null
  const deps = supervisorDepsFromCtx(ctx)
  if (!deps) return null
  noteHeartbeatTick(deps.leadSid)
  // The TUI has a prompt.inject listener: deliver the full text by inject.
  const widget = runSupervisor({ ...deps, deliverByInject: true })
  // After the pass: the prompt of a sub-agent goes out before the lower count.
  reportBackgroundCount(deps.leadSid, deps.store.all(), ctx.emit)
  return widget
}
