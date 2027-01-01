/**
 * `tool.didBatch` listener: run the user's stop hooks when a listener ends the
 * run with `endRun` (a worker that reported its result). Core sends no
 * `turn.willStop` for such a run, so `Stop` and `SubagentStop` would not run.
 *
 * The run is final: the hook decision is ignored.
 *
 * Order: `end_after_report` of ma-sub-agents has priority 1, this listener has
 * 0. The bus runs the high priority first, so `endRun` is set when this
 * listener reads it. Equal priorities run in load order, and this plugin loads
 * first: it would never see `endRun`.
 *
 * @module handlers/stop-after-end-run
 */

import type { HookHandlerContext } from "@minimal-agent/core/plugin-api/types/plugin"

import dispatch from "./dispatch.ts"

/**
 * Time limit for the stop hooks after `endRun`. The lead kills a finished
 * worker after 30 s, and the CLI can use 25 s of that to save a login.
 */
export const END_RUN_STOP_LIMIT_MS = 3000

/** HookBus listener. It returns nothing, so `endRun` stays in the payload. */
export default async function stopAfterEndRun(
  payload: { endRun?: boolean },
  ctx: HookHandlerContext,
): Promise<void> {
  if (payload.endRun !== true) return
  const sub = ctx.run?.subagent
  const sid = ctx.agent?.sessionId
  const limit = new AbortController()
  const timer = setTimeout(() => {
    limit.abort()
    ctx.log.warn("hooks", `stop hooks stopped after ${END_RUN_STOP_LIMIT_MS} ms: the run ended`)
  }, END_RUN_STOP_LIMIT_MS)
  try {
    await dispatch(
      {
        // The batch payload has no assistant text.
        lastAssistantText: "",
        stopHookActive: false,
        ...(sid ? { sid } : {}),
        ...(sub ? { agentId: sub.id } : {}),
        ...(sub?.leadSid ? { leadSid: sub.leadSid } : {}),
      },
      { ...ctx, channel: "turn.willStop", abort: AbortSignal.any([ctx.abort, limit.signal]) },
    )
  } finally {
    clearTimeout(timer)
  }
}
