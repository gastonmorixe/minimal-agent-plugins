/**
 * The text of a finished job for the model (`JobOutput` with `result`, and
 * `JobWait`). Pure apart from the sideband API that the caller gives.
 *
 * @module lib/result-text
 */

import { formatElapsed } from "./format.ts"
import type { ToolSideband } from "./host-types.ts"
import { fitMiddle, safeText } from "./log-select.ts"
import { isTerminal, type JobRecord, type JobResultFile } from "./model.ts"
import { stateText } from "./service.ts"
import { endNote, jobLabel, statusWord } from "./view.ts"

/** The first line of a finished job: `Job j8 (Bash: npm test) failed (exit 1) after 1m33s.` */
export function endedLine(r: JobRecord): string {
  if (!isTerminal(r.state)) return `Job ${r.id} (${jobLabel(r)}) has not ended.`
  const note = endNote(r.state)
  const word = note ? `${statusWord(r.state)} (${note})` : statusWord(r.state)
  const ran = formatElapsed(r.state.endedAt - (r.jobStartedAt ?? r.spawnedAt))
  return `Job ${r.id} (${jobLabel(r)}) ${word} after ${ran}.`
}

/**
 * The body of a finished job: the stored final result, cut to the byte
 * budget with its middle clipped. A job with no stored result gives the
 * state text, because a lost job or a failed write has no body.
 */
export function resultBody(
  r: JobRecord,
  stored: JobResultFile | undefined,
  maxBytes: number,
  sb?: ToolSideband,
): string {
  if (stored) {
    const body = stored.content.trim().length > 0 ? stored.content : "(the result is empty)"
    return fitMiddle(body, maxBytes, sb)
  }
  return isTerminal(r.state) ? stateText(r.state) : ""
}

/** The full text of a finished job: the first line, then the body. */
export function endedText(
  r: JobRecord,
  stored: JobResultFile | undefined,
  maxBytes: number,
  sb?: ToolSideband,
): string {
  return `${safeText(endedLine(r), sb)}\n\n${resultBody(r, stored, maxBytes, sb)}`
}
