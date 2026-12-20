/**
 * `turn.willStart` hook of the memory plugin (`summary_turn_start`, SPEC 5.1
 * item 4.1).
 *
 * A new turn cancels the pending idle summary timer of its session and cwd.
 * So the background job runs only when no new turn starts in the idle time.
 * The handler only observes: it makes no LLM call and changes no payload.
 *
 * Strategy A (`inline-turn`): a turn start with the source `memory-summary`
 * is the inject turn. It lets the `memory-summarize` attachment go out, and
 * sets the full deadline of the request again. The cli fills the source with
 * the raw plugin source. A turn start with no source marks nothing.
 *
 * The same export is also the `message.willSend` hook (`summary_send_cancel`).
 * Web emits no `turn.willStart`, but every host fires `message.willSend` on
 * each live model request. A fork send or a compaction send also cancels.
 * The handler is sync and never arms a timer. On `message.willSend` it reads
 * no payload field.
 *
 * @module memory/handlers/summary_turn_start
 */

import type { HookHandlerContext } from "../lib/host-types.ts"
import { noteInjectTurnStart, noteSession } from "../lib/inline-turn.ts"
import { cancelSummaryJob } from "../lib/summary-job.ts"

import { idleTimerKey } from "./summary_trigger.ts"

/** Cancel the pending idle timer of this session and cwd. */
export default function summaryTurnStart(
  payload: unknown,
  ctx: Pick<HookHandlerContext, "agent" | "cwd"> & { channel?: string },
): void {
  cancelSummaryJob(idleTimerKey(ctx))
  const sid = ctx.agent?.sessionId
  if (!sid) return
  noteSession(sid)
  if (ctx.channel === "message.willSend") return
  const source = (payload as { source?: unknown } | null | undefined)?.source
  noteInjectTurnStart(sid, source)
}
