/**
 * The per-turn jobs attachment (PROPOSAL 8 and 12): a summary of the open
 * jobs that the model reads at the tail of the message, so it keeps track of
 * running work after a compaction.
 *
 * ```text
 * <ma::agent::jobs running="2" queued="1">
 * j9  Bash: npm test  running 1m12s
 * j8  Grep: TODO in .  running 41s
 * +1 more, see JobStatus
 * </ma::agent::jobs>
 * ```
 *
 * {@link renderJobsAttachment} is a pure function. It lists the newest open
 * job first, stops before the byte budget (default 2_048), and ends with a
 * "+N more" line when it dropped rows. Status is not a result, so the cut
 * loses nothing. The attachment is not a contributor yet: the wiring phase
 * calls this function from a turn attachment handler.
 *
 * @module lib/attachment
 */

import { byteLen, formatElapsed } from "./format.ts"
import type { ToolSideband } from "./host-types.ts"
import { resolveAttachmentBytes } from "./limits.ts"
import { compareJobIds, isTerminal, type JobRecord } from "./model.ts"
import { elapsedMs, jobLabel, statusWord } from "./view.ts"

/** The kind name of the attachment in the sideband registry. */
export const JOBS_ATTACHMENT_KIND = "jobs"

/** Options of {@link renderJobsAttachment}. */
export interface JobsAttachmentOptions {
  /** Epoch ms now. */
  readonly now: number
  /** The sideband API that renders the tag. */
  readonly sb: Pick<ToolSideband, "render" | "neutralize">
  /** The byte budget of the whole text. Default 2_048, floor 512, ceiling 16_384. */
  readonly maxBytes?: number
}

/** The line that tells about the rows that did not fit. */
export function moreLine(hidden: number): string {
  return `+${hidden} more, see JobStatus`
}

/** One row of the attachment, with the text of the job made safe. */
function rowOf(r: JobRecord, now: number, sb: Pick<ToolSideband, "neutralize">): string {
  const word = statusWord(r.state)
  const time = r.state.status === "queued" ? r.state.since : undefined
  const age = formatElapsed(time === undefined ? elapsedMs(r, now) : now - time)
  return sb.neutralize(`${r.id}  ${jobLabel(r, 40)}  ${word} ${age}`)
}

/**
 * Render the jobs attachment. Returns `undefined` when no job is open (the
 * model pays no tokens), when the codec gives no text, or when not even the
 * short form fits the budget.
 *
 * @param records - Every job record that the caller knows. Finished ones are ignored.
 * @param opts - The clock, the sideband API and the byte budget.
 */
export function renderJobsAttachment(
  records: readonly JobRecord[],
  opts: JobsAttachmentOptions,
): string | undefined {
  const open = records.filter((r) => !isTerminal(r.state)).sort((a, b) => compareJobIds(b.id, a.id))
  if (open.length === 0) return undefined
  const budget = resolveAttachmentBytes(opts.maxBytes)
  const queued = open.filter((r) => r.state.status === "queued").length
  const running = open.length - queued
  const attrs = { ...(running > 0 ? { running } : {}), ...(queued > 0 ? { queued } : {}) }
  const render = (body: string): string => opts.sb.render(JOBS_ATTACHMENT_KIND, { attrs, body })

  const empty = render("")
  if (empty === "") return undefined
  // Rows are added newest first. Each step keeps room for the "+N more" line.
  const rows: string[] = []
  let used = byteLen(empty)
  for (let i = 0; i < open.length; i++) {
    const row = rowOf(open[i] as JobRecord, opts.now, opts.sb)
    const hidden = open.length - i - 1
    const tail = hidden > 0 ? byteLen(moreLine(hidden)) + 1 : 0
    if (used + byteLen(row) + 1 + tail > budget) break
    rows.push(row)
    used += byteLen(row) + 1
  }
  const hidden = open.length - rows.length
  const body = [...rows, ...(hidden > 0 ? [moreLine(hidden)] : [])].join("\n")
  const text = render(body)
  return text !== "" && byteLen(text) <= budget ? text : undefined
}
