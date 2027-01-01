/**
 * `tool.willInvoke` hook: no tool of a worker starts after its recorded result.
 * It stops the calls that follow the report in the same batch.
 *
 * @module sub-agents/handlers/deny_after_report
 */

import type { HookHandlerContext } from "../lib/host-types.ts"
import { hasReported } from "../lib/reported.ts"

const REASON =
  "This tool did not run. Your result is already recorded, and the lead has it. Do no more work."

/** HookBus `tool.willInvoke` handler. */
export default function denyAfterReport(
  _payload: unknown,
  ctx: Pick<HookHandlerContext, "env">,
): { halt: true; reason: string } | undefined {
  return hasReported(ctx.env) ? { halt: true, reason: REASON } : undefined
}
