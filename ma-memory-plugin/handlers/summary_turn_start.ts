/**
 * `turn.willStart` hook of the memory plugin (`summary_turn_start`, SPEC 5.1
 * item 4.1).
 *
 * A new turn cancels the pending idle summary timer of its session and cwd.
 * So the background job runs only when no new turn starts in the idle time.
 * The handler only observes: it makes no LLM call and changes no payload.
 *
 * The same export is also the `message.willSend` hook (`summary_send_cancel`).
 * Web emits no `turn.willStart`, but every host fires `message.willSend` on
 * each live model request. A fork send or a compaction send also cancels.
 * The handler is sync, reads no payload field, and never arms a timer.
 *
 * @module memory/handlers/summary_turn_start
 */

import type { HookHandlerContext } from "../lib/host-types.ts"
import { cancelSummaryJob } from "../lib/summary-job.ts"

import { idleTimerKey } from "./summary_trigger.ts"

/** Cancel the pending idle timer of this session and cwd. */
export default function summaryTurnStart(
  _payload: unknown,
  ctx: Pick<HookHandlerContext, "agent" | "cwd">,
): void {
  cancelSummaryJob(idleTimerKey(ctx))
}
