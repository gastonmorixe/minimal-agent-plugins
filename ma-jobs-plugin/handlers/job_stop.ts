/**
 * Tool handler for `JobStop`: stop one job, or all running jobs.
 *
 * - A running job: call the stop function of its live handle (the registry of
 *   live handles). The job then settles through its own path, `stopped`.
 * - A queued job: take it out of the spawn queue with `stopQueued`. It never
 *   starts, and it settles `stopped` at once.
 * - A finished job: the tool says so and changes nothing.
 * - A running job with no live handle in this process: the tool says so. A job
 *   of a dead harness is already `lost` after reconcile, so this is rare.
 *
 * @module handlers/job_stop
 */

import type { ToolContext, ToolOutput } from "../lib/host-types.ts"
import { safeText } from "../lib/log-select.ts"
import { isTerminal, type JobRecord } from "../lib/model.ts"
import { type JobsRuntime, runtimeFromCtx } from "../lib/runtime.ts"
import { parseStopInput } from "../lib/tool-input.ts"
import { jobLabel, statusWord } from "../lib/view.ts"
import { waitForEnd } from "../lib/wait.ts"

/** What happened to one job. */
type StopResult =
  | { readonly id: string; readonly kind: "stopped" }
  | { readonly id: string; readonly kind: "cancelled" }
  | { readonly id: string; readonly kind: "requested" }
  | { readonly id: string; readonly kind: "ended"; readonly word: string }
  | { readonly id: string; readonly kind: "no-handle" }
  | { readonly id: string; readonly kind: "not-queued" }

function error(text: string): ToolOutput {
  return { kind: "tool_result", content: `JobStop: ${text}`, is_error: true }
}

/** Take a queued job out of the spawn queue. */
function cancelQueued(rt: JobsRuntime, r: JobRecord, reason: string): StopResult {
  if (!rt.queue) return { id: r.id, kind: "not-queued" }
  const c = rt.service.stopQueued(rt.queue, r.id, reason)
  if (!c) return { id: r.id, kind: "not-queued" }
  rt.onCompletion?.(c)
  return { id: r.id, kind: "cancelled" }
}

/** Stop one running job through its live handle, then wait a short time for the end. */
async function stopRunning(
  rt: JobsRuntime,
  r: JobRecord,
  reason: string,
  signal: AbortSignal,
): Promise<StopResult> {
  if (!rt.registry.stop(r.id, reason)) return { id: r.id, kind: "no-handle" }
  const w = await waitForEnd(rt, r.id, { timeoutMs: rt.stopWaitMs, signal })
  if (w.kind !== "ended") return { id: r.id, kind: "requested" }
  return w.record.state.status === "stopped"
    ? { id: r.id, kind: "stopped" }
    : { id: r.id, kind: "ended", word: statusWord(w.record.state) }
}

/** Stop one job, whatever its state. */
async function stopJob(
  rt: JobsRuntime,
  r: JobRecord,
  reason: string,
  signal: AbortSignal,
): Promise<StopResult> {
  if (isTerminal(r.state)) return { id: r.id, kind: "ended", word: statusWord(r.state) }
  if (r.state.status === "queued") return cancelQueued(rt, r, reason)
  return stopRunning(rt, r, reason, signal)
}

/** The sentence for one result. */
function sentence(res: StopResult, rt: JobsRuntime): string {
  const r = rt.service.store.get(res.id)
  const label = r ? ` (${jobLabel(r)})` : ""
  switch (res.kind) {
    case "stopped":
      return `Stopped job ${res.id}${label}.`
    case "cancelled":
      return `Job ${res.id}${label} was queued. It is stopped and never started.`
    case "requested":
      return `The stop of job ${res.id}${label} was sent. The job has not ended yet. The final result arrives by itself.`
    case "ended":
      return `Job ${res.id}${label} already ended: ${res.word}. Nothing to stop.`
    case "no-handle":
      return `Job ${res.id}${label} runs, but this process holds no handle for it, so it cannot stop it here.`
    case "not-queued":
      return `Job ${res.id}${label} is queued, but this process does not hold its queue, so it cannot cancel it here.`
    default: {
      const exhaustive: never = res
      throw new Error(`unknown stop result: ${String(exhaustive)}`)
    }
  }
}

/** True for a result that is a fault for the caller. */
function isFault(res: StopResult): boolean {
  return res.kind === "no-handle" || res.kind === "not-queued"
}

const handler = async (ctx: ToolContext): Promise<ToolOutput> => {
  if (ctx.trigger.type !== "tool") return error("wrong trigger type.")
  const parsed = parseStopInput(ctx.trigger.input)
  if (!parsed.ok) return error(parsed.error)
  const rt = runtimeFromCtx(ctx)
  if (!rt) return error("no session id is available.")
  rt.refresh?.()
  const { id, reason } = parsed.value

  if (id === "all") {
    const open = rt.service.store.listActive().filter((r) => !isTerminal(r.state))
    if (open.length === 0) {
      return { kind: "tool_result", content: "No job is running or queued. Nothing to stop." }
    }
    const results = await Promise.all(open.map((r) => stopJob(rt, r, reason, ctx.abort)))
    return {
      kind: "tool_result",
      content: safeText(results.map((x) => sentence(x, rt)).join("\n"), ctx.sideband),
      is_error: results.every(isFault),
      displayHeader: `stop ${open.length}`,
    }
  }

  const r = rt.service.store.get(id)
  if (!r) return error(`no job ${id} in this session.`)
  const res = await stopJob(rt, r, reason, ctx.abort)
  return {
    kind: "tool_result",
    content: safeText(sentence(res, rt), ctx.sideband),
    ...(isFault(res) ? { is_error: true } : {}),
    displayHeader: `stop ${id}`,
  }
}

export default handler
