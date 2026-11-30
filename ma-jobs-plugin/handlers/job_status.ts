/**
 * Tool handler for `JobStatus`: the status of one job, or the list of jobs.
 *
 * With an id, it gives one job from the active set or the archive. With no
 * id, it lists the open jobs first (numeric order), then the last finished
 * jobs (the undelivered ones from the active set and the newest from the
 * archive, also numeric order). It reads only. It never changes a record.
 *
 * @module handlers/job_status
 */

import { readRecentArchived } from "../lib/archive.ts"
import { byteLen } from "../lib/format.ts"
import type { ToolContext, ToolOutput } from "../lib/host-types.ts"
import { readLogText, readSelected, safeText } from "../lib/log-select.ts"
import { compareJobIds, isTerminal, type JobRecord } from "../lib/model.ts"
import { type JobsRuntime, runtimeFromCtx } from "../lib/runtime.ts"
import { parseStatusInput } from "../lib/tool-input.ts"
import { countsText, rowText, stateLine } from "../lib/view.ts"

/** The most log lines in the status of one running job. */
const TAIL_LINES = 6
/** The most log bytes in the status of one running job. */
const TAIL_BYTES = 2_048

function error(text: string): ToolOutput {
  return { kind: "tool_result", content: `JobStatus: ${text}`, is_error: true }
}

/** The last lines of the log of a running job, or `undefined`. */
function recentOutput(rt: JobsRuntime, r: JobRecord): string | undefined {
  if (r.state.status !== "running") return undefined
  const text = readLogText(r.logPath ?? rt.service.store.paths.log(r.id))
  if (text === undefined || text.length === 0) return undefined
  return readSelected(text, { tail: TAIL_LINES, maxBytes: TAIL_BYTES })
}

/** The text of one job. */
function oneJobText(rt: JobsRuntime, r: JobRecord, now: number): string {
  const lines = [
    `Job ${r.id}: ${r.tool}${r.title ? `, ${r.title}` : ""}`,
    `Status: ${stateLine(r, now)}`,
    `Input: ${r.inputSummary || "(none)"}`,
    `Directory: ${r.cwd}`,
  ]
  if (isTerminal(r.state)) {
    lines.push(`The result is stored. Read it with JobOutput ${r.id} and result true.`)
  } else {
    lines.push(
      `Read the output with JobOutput ${r.id}. Stop it with JobStop ${r.id}.`,
      "The final result arrives by itself. Do not poll.",
    )
  }
  const recent = recentOutput(rt, r)
  return recent ? `${lines.join("\n")}\nRecent output:\n${recent}` : lines.join("\n")
}

/** The finished jobs to list: the active ones and the newest archived ones. */
function finishedJobs(rt: JobsRuntime, active: readonly JobRecord[], limit: number): JobRecord[] {
  const byId = new Map<string, JobRecord>()
  for (const r of readRecentArchived(rt.service.store.paths, limit)) byId.set(r.id, r)
  for (const r of active) if (isTerminal(r.state)) byId.set(r.id, r)
  return [...byId.values()].sort((a, b) => compareJobIds(a.id, b.id))
}

/** The text of the job list. Rows stop at the byte budget. */
function listText(rt: JobsRuntime, limit: number, now: number): string {
  const active = rt.service.store.listActive()
  const open = active.filter((r) => !isTerminal(r.state))
  const finishedAll = finishedJobs(rt, active, limit + 1)
  const finished = finishedAll.slice(-limit)
  if (open.length === 0 && finished.length === 0) return "No jobs in this session."

  const rows = [...open, ...finished].map((r) => rowText(r, now))
  const shown: string[] = []
  let bytes = 0
  for (const row of rows) {
    if (bytes + byteLen(row) + 1 > rt.maxReadBytes) break
    shown.push(row)
    bytes += byteLen(row) + 1
  }
  const lines = [`Jobs: ${countsText([...open, ...finished])}.`, ...shown]
  if (shown.length < rows.length) {
    lines.push(
      `+${rows.length - shown.length} more rows are not shown. Give an id to read one job.`,
    )
  }
  if (finishedAll.length > finished.length) {
    lines.push(`Only the last ${limit} finished jobs are listed. Give an id to read an older job.`)
  }
  lines.push("Read one job with JobStatus and an id. Read output with JobOutput.")
  return lines.join("\n")
}

const handler = async (ctx: ToolContext): Promise<ToolOutput> => {
  if (ctx.trigger.type !== "tool") return error("wrong trigger type.")
  const parsed = parseStatusInput(ctx.trigger.input)
  if (!parsed.ok) return error(parsed.error)
  const rt = runtimeFromCtx(ctx)
  if (!rt) return error("no session id is available.")
  rt.refresh?.()
  const now = rt.now()
  const { id, limit } = parsed.value
  if (id === undefined) {
    return { kind: "tool_result", content: safeText(listText(rt, limit, now), ctx.sideband) }
  }
  const r = rt.service.store.get(id)
  if (!r) return error(`no job ${id} in this session.`)
  return {
    kind: "tool_result",
    content: safeText(oneJobText(rt, r, now), ctx.sideband),
    displayHeader: r.id,
  }
}

export default handler
