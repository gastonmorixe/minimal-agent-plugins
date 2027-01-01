/**
 * The background-jobs supervisor: a live-area slot that ticks every second.
 *
 * Thin shell: build real deps from `ctx`, run one reconcile pass, execute the
 * resulting effects (emit a bus event, inject a completion digest between turns
 * via `prompt.inject`), probe the log of each shown job, and return the live
 * panel. The slot also fires on `bgjob.didExit` (`refreshOn` in the
 * manifest), so a finish shows at once. Disabled by
 * `MINIMAL_AGENT_DISABLE_BGJOBS=1`.
 *
 * @module handlers/heartbeat
 */

import { ActivityTracker } from "../lib/activity.ts"
import { reportBackgroundCount } from "../lib/background-count.ts"
import { loadBgConfig } from "../lib/config.ts"
import { frameNow } from "../lib/frame-now.ts"
import { realReconcileIO, serviceDepsFromCtx } from "../lib/handler-deps.ts"
import type { LiveAreaHandlerContext } from "../lib/host-types.ts"
import { renderWidget, visibleJobs } from "../lib/panel.ts"
import type { Effect } from "../lib/reconcile.ts"
import { runReconcile } from "../lib/service.ts"
import type { JobRecord } from "../lib/types.ts"

/**
 * The activity of each job, kept across ticks. The module loads once for each
 * process, so this state lives as long as the session. After a restart, the
 * first probe of a job starts from the file change time of its log.
 */
const tracker = new ActivityTracker()

const handler = async (ctx: LiveAreaHandlerContext): Promise<string | null> => {
  if (ctx.env.MINIMAL_AGENT_DISABLE_BGJOBS === "1") return null

  const config = loadBgConfig(ctx.env as NodeJS.ProcessEnv)
  const deps = serviceDepsFromCtx(
    {
      packageDir: ctx.packageDir,
      cwd: ctx.cwd,
      env: ctx.env,
      ...(ctx.agent ? { agent: ctx.agent } : {}),
    },
    config,
  )
  if (!deps) return null

  const { records, effects } = runReconcile(deps, realReconcileIO())
  // This slot listens to `bgjob.didExit` (`refreshOn`), and the reconcile
  // here can also emit `bgjob.didExit`. That event causes one more repaint
  // only. It does not cause a loop: the reconcile emits the event once, when
  // a record changes to a final state. On the next pass the record is final
  // already, so no new event comes.
  for (const e of effects) runEffect(e, ctx)
  // After the effects: the prompt of a job goes out before the lower count.
  reportBackgroundCount(deps.store.sid, records, ctx.emit)

  // Two clocks. `realMs` is the real time: the activity probe records when a
  // log really grew. `nowMs` is the frame time of the host: the clocks, the
  // blink, the quiet and stalled states, and the hold time of a finished row
  // use it. Thus the state of a row and its m:ss text agree in one frame. The
  // frame time can be up to about 400 ms in the future. The hold rule has one
  // frame of slack for this (`isShown`), so a finished row stays for at least
  // its full hold time and at most 1 s more.
  const realMs = Date.now()
  const nowMs = frameNow(ctx, realMs)
  // Probe only the jobs that have a row. Each probe is one stat, and a
  // bounded read only when the log size changed.
  const visible = visibleJobs(records, nowMs)
  const activity = new Map(visible.map((r) => [r.id, tracker.probe(r, realMs)]))
  tracker.retain(new Set(activity.keys()))

  const cols = ctx.tui?.columns
  return renderWidget(visible, {
    nowMs,
    ...(cols !== undefined ? { cols } : {}),
    ...(ctx.footerReservedWidth !== undefined ? { reserved: ctx.footerReservedWidth } : {}),
    live: config.live,
    activity: (r: JobRecord) => activity.get(r.id),
  })
}

/** Execute one reconcile effect via the slot's bus. */
function runEffect(e: Effect, ctx: LiveAreaHandlerContext): void {
  switch (e.type) {
    case "emit":
      ctx.emit?.(e.channel, e.payload)
      break
    case "inject":
      // The completion digest rides the existing `prompt.inject` channel: it
      // lands BETWEEN turns and survives resume, like the sub-agents plugin.
      ctx.emit?.("prompt.inject", { text: e.text, source: e.source })
      break
    default: {
      const _exhaustive: never = e
      throw new Error(`unhandled effect: ${String(_exhaustive)}`)
    }
  }
}

export default handler
