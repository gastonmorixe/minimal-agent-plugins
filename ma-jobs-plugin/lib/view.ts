/**
 * Plain text views of job records for the job tools and the attachment
 * (PROPOSAL 8, 10.3 and 12). Pure. No IO and no clock: the caller gives
 * `now`.
 *
 * Words stay short and fixed: `queued`, `running`, `done`, `failed`,
 * `timed out`, `stopped`, `lost`. A job that ended with a non-zero exit code
 * is `failed`, the same rule as `toEndStatus`.
 *
 * @module lib/view
 */

import { formatElapsed, oneLine } from "./format.ts"
import { isTerminal, type JobRecord, type JobState, toEndStatus } from "./model.ts"

/** The longest title in a row of a list. */
export const ROW_TITLE_CHARS = 48

/** The status word of a state, for example `failed` or `timed out`. */
export function statusWord(s: JobState): string {
  if (!isTerminal(s)) return s.status
  const end = toEndStatus(s)
  return end === "timedout" ? "timed out" : end
}

/** The time that a job has run, or ran. `queued` jobs have not run. */
export function elapsedMs(r: JobRecord, now: number): number {
  const start = r.jobStartedAt ?? r.spawnedAt
  const end = isTerminal(r.state) ? r.state.endedAt : now
  return Math.max(0, end - start)
}

/** A short note on how a job ended, for example `exit 1` or `signal SIGTERM`. */
export function endNote(s: JobState): string | undefined {
  switch (s.status) {
    case "exited":
      if (s.exitCode === null) return `signal ${s.signal ?? "unknown"}`
      return s.exitCode === 0 ? undefined : `exit ${s.exitCode}`
    case "failed":
      return oneLine(s.error, 80)
    case "timedout":
      return `limit ${formatElapsed(s.timeoutMs)}`
    case "stopped":
      return oneLine(s.reason, 80)
    case "lost":
      return oneLine(s.note, 80)
    case "queued":
      return `${s.errno}, ${s.attempts} ${s.attempts === 1 ? "try" : "tries"}`
    case "running":
      return undefined
    default: {
      const exhaustive: never = s
      throw new Error(`unknown job status: ${String(exhaustive)}`)
    }
  }
}

/** The time that is left before the deadline of a running job, or `undefined`. */
export function deadlineLeftMs(r: JobRecord, now: number): number | undefined {
  if (r.timeoutMs === null || isTerminal(r.state) || r.state.status === "queued") return undefined
  return Math.max(0, (r.jobStartedAt ?? r.spawnedAt) + r.timeoutMs - now)
}

/** The short name of a job: `Bash: npm test`, or the tool alone with no title. */
export function jobLabel(r: JobRecord, titleChars: number = ROW_TITLE_CHARS): string {
  const title = oneLine(r.title, titleChars)
  return title.length > 0 ? `${r.tool}: ${title}` : r.tool
}

/**
 * The state part of a row: `running 1m12s`, `failed (exit 1) 1m33s`,
 * `queued 12s (EAGAIN, 3 tries)`.
 */
export function stateLine(r: JobRecord, now: number): string {
  const s = r.state
  const word = statusWord(s)
  if (s.status === "queued") return `${word} ${formatElapsed(now - s.since)} (${endNote(s)})`
  const note = endNote(s)
  const time = formatElapsed(elapsedMs(r, now))
  const deadline = deadlineLeftMs(r, now)
  return [
    note && isTerminal(s) ? `${word} (${note})` : word,
    time,
    ...(deadline !== undefined ? [`deadline in ${formatElapsed(deadline)}`] : []),
  ].join(" ")
}

/** One row of a job list: `j8  Bash: npm test  running 1m12s`. */
export function rowText(r: JobRecord, now: number): string {
  return `${r.id}  ${jobLabel(r)}  ${stateLine(r, now)}`
}

/** A count line for a header: `2 running, 1 queued, 3 done, 1 not done`. */
export function countsText(records: readonly JobRecord[]): string {
  let queued = 0
  let running = 0
  let done = 0
  let bad = 0
  for (const r of records) {
    const s = r.state
    if (s.status === "queued") queued++
    else if (s.status === "running") running++
    else if (toEndStatus(s) === "done") done++
    else bad++
  }
  const parts: string[] = []
  if (running > 0) parts.push(`${running} running`)
  if (queued > 0) parts.push(`${queued} queued`)
  if (done > 0) parts.push(`${done} done`)
  if (bad > 0) parts.push(`${bad} not done`)
  return parts.length > 0 ? parts.join(", ") : "none"
}
