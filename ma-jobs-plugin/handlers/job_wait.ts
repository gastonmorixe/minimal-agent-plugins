/**
 * Tool handler for `JobWait`: wait until a job ends, then give its result.
 *
 * The wait ends when the job is terminal, when `timeoutMs` is over (the job
 * goes on), or when the call is aborted (the job goes on). A job that already
 * ended gives its result at once. The text of a result is the stored final
 * result, cut to the read byte budget.
 *
 * `JobWait` blocks the tool round, so the model uses it only when it cannot
 * go on without the result. The tool text and the job handle say so.
 *
 * @module handlers/job_wait
 */

import { formatElapsed } from "../lib/format.ts"
import type { ToolContext, ToolOutput } from "../lib/host-types.ts"
import { safeText } from "../lib/log-select.ts"
import { endedText } from "../lib/result-text.ts"
import { runtimeFromCtx } from "../lib/runtime.ts"
import { parseWaitInput } from "../lib/tool-input.ts"
import { jobLabel, stateLine } from "../lib/view.ts"
import { waitForEnd } from "../lib/wait.ts"

function error(text: string): ToolOutput {
  return { kind: "tool_result", content: `JobWait: ${text}`, is_error: true }
}

const handler = async (ctx: ToolContext): Promise<ToolOutput> => {
  if (ctx.trigger.type !== "tool") return error("wrong trigger type.")
  const parsed = parseWaitInput(ctx.trigger.input)
  if (!parsed.ok) return error(parsed.error)
  const rt = runtimeFromCtx(ctx)
  if (!rt) return error("no session id is available.")
  const { id, timeoutMs } = parsed.value

  const w = await waitForEnd(rt, id, { timeoutMs, signal: ctx.abort })
  if (w.kind === "unknown") return error(`no job ${id} in this session.`)

  const r = w.record
  if (w.kind === "ended") {
    const stored = rt.service.store.readResult(r.id)
    return {
      kind: "tool_result",
      content: endedText(r, stored, rt.maxReadBytes, ctx.sideband),
      displayHeader: `${r.id} ${r.state.status}`,
    }
  }

  const where = safeText(`Job ${r.id} (${jobLabel(r)}): ${stateLine(r, rt.now())}.`, ctx.sideband)
  const text =
    w.kind === "timeout"
      ? `${where}\nThe job has not ended after ${formatElapsed(timeoutMs)}. It goes on. The final result arrives by itself.`
      : `${where}\nThe wait was aborted. The job goes on. The final result arrives by itself.`
  return { kind: "tool_result", content: text, displayHeader: `${r.id} ${r.state.status}` }
}

export default handler
