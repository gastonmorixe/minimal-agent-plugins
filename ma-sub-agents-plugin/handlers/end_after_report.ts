/**
 * `tool.didBatch` hook: the run of a worker ends with the batch that recorded
 * its result. Not a `halt`: that ends the run as failed.
 *
 * @module sub-agents/handlers/end_after_report
 */

import type { HookHandlerContext } from "../lib/host-types.ts"
import { hasReported } from "../lib/reported.ts"

/** HookBus `tool.didBatch` handler. */
export default function endAfterReport<T extends object>(
  payload: T,
  ctx: Pick<HookHandlerContext, "env">,
): { payload: T & { endRun: true } } | undefined {
  return hasReported(ctx.env) ? { payload: { ...payload, endRun: true } } : undefined
}
