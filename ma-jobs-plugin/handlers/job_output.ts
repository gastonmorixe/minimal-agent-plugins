/**
 * Tool handler for `JobOutput`: read the output of any job.
 *
 * The default is the end of the log, as much as the byte budget holds. The
 * model can ask for the first lines (`head`), the last lines (`tail`), a range
 * (`offset` with `limit`), only the lines that match `grep`, or the stored
 * final result of a finished job (`result`). A clip marker line of a rotated
 * log is shown as a clip message. The text is made safe with `neutralize`.
 *
 * The byte budget is `maxReadBytes` of the runtime (default 64_000). The full
 * log and the full result stay on disk.
 *
 * @module handlers/job_output
 */

import type { ToolContext, ToolOutput } from "../lib/host-types.ts"
import {
  readLogText,
  renderLines,
  safeText,
  selectLines,
  streamBytes,
  textSince,
} from "../lib/log-select.ts"
import { isTerminal, type JobRecord } from "../lib/model.ts"
import { endedText } from "../lib/result-text.ts"
import { type JobsRuntime, runtimeFromCtx } from "../lib/runtime.ts"
import { type OutputRequest, parseOutputInput } from "../lib/tool-input.ts"
import { jobLabel, statusWord } from "../lib/view.ts"

function error(text: string): ToolOutput {
  return { kind: "tool_result", content: `JobOutput: ${text}`, is_error: true }
}

/** The header of a log read. */
function logHeader(
  r: JobRecord,
  sel: ReturnType<typeof selectLines>,
  req: OutputRequest,
  maxBytes: number,
  cursor: number,
): string {
  const shown = sel.lines.length
  const since = req.since !== undefined && req.since > 0 ? ` after byte ${req.since}` : ""
  const where =
    sel.firstLine !== undefined && shown > 0 && since === ""
      ? `lines ${sel.firstLine} to ${sel.firstLine + shown - 1} of ${sel.totalLines}`
      : sel.matched !== undefined
        ? `${shown} of ${sel.matched} matching lines, ${sel.totalLines} lines in the log${since}`
        : `${shown} of ${sel.totalLines} lines${since}`
  const notes: string[] = []
  if (req.grep && sel.matched !== undefined && shown === sel.matched) {
    notes.push(`${sel.matched} lines match`)
  }
  if (sel.clippedByBytes) {
    notes.push(`cut to ${maxBytes} bytes, use head, tail, or offset and limit to read other parts`)
  }
  const base = `Job ${r.id} (${jobLabel(r)}) ${statusWord(r.state)}. Log: ${where}${notes.length ? `. ${notes.join(". ")}` : ""}.`
  return isTerminal(r.state)
    ? base
    : `${base} Byte cursor ${cursor}: pass it as since to read only new output.`
}

/** The stored final result of a job. */
function resultOutput(rt: JobsRuntime, r: JobRecord, ctx: ToolContext): ToolOutput {
  if (!isTerminal(r.state)) {
    return {
      kind: "tool_result",
      content: `Job ${r.id} (${jobLabel(r)}) is ${statusWord(r.state)}. It has no final result yet. Read its log with JobOutput ${r.id}.`,
    }
  }
  const stored = rt.service.store.readResult(r.id)
  const text = endedText(r, stored, rt.maxReadBytes, ctx.sideband)
  return { kind: "tool_result", content: text, displayHeader: `${r.id} result` }
}

/** Read the log of a job. */
function logOutput(
  rt: JobsRuntime,
  r: JobRecord,
  req: OutputRequest,
  ctx: ToolContext,
): ToolOutput {
  const path = r.logPath ?? rt.service.store.paths.log(r.id)
  const text = readLogText(path)
  if (text === undefined) {
    if (isTerminal(r.state) && rt.service.store.readResult(r.id)) {
      return {
        kind: "tool_result",
        content: `Job ${r.id} has no log file. Its stored result follows.\n\n${resultOutput(rt, r, ctx).content}`,
      }
    }
    return {
      kind: "tool_result",
      content: `Job ${r.id} (${jobLabel(r)}) is ${statusWord(r.state)}. It has no log file${r.logPath ? " yet" : ""}.`,
    }
  }
  const cursor = streamBytes(text)
  const part = req.since !== undefined && req.since > 0 ? textSince(text, req.since) : text
  const sel = selectLines(part, {
    maxBytes: rt.maxReadBytes,
    raw: req.raw,
    ...(req.tail !== undefined ? { tail: req.tail } : {}),
    ...(req.head !== undefined ? { head: req.head } : {}),
    ...(req.offset !== undefined ? { offset: req.offset } : {}),
    ...(req.limit !== undefined ? { limit: req.limit } : {}),
    ...(req.grep ? { grep: req.grep } : {}),
  })
  const header = safeText(logHeader(r, sel, req, rt.maxReadBytes, cursor), ctx.sideband)
  const body = sel.lines.length > 0 ? renderLines(sel.lines, ctx.sideband) : "(no output)"
  const foot = isTerminal(r.state)
    ? `\n\nThe stored final result: JobOutput ${r.id} with result true.`
    : ""
  return {
    kind: "tool_result",
    content: `${header}\n\n${body}${foot}`,
    displayHeader: `${r.id} log`,
  }
}

const handler = async (ctx: ToolContext): Promise<ToolOutput> => {
  if (ctx.trigger.type !== "tool") return error("wrong trigger type.")
  const parsed = parseOutputInput(ctx.trigger.input)
  if (!parsed.ok) return error(parsed.error)
  const rt = runtimeFromCtx(ctx)
  if (!rt) return error("no session id is available.")
  rt.refresh?.()
  const req = parsed.value
  const r = rt.service.store.get(req.id)
  if (!r) return error(`no job ${req.id} in this session.`)
  return req.result ? resultOutput(rt, r, ctx) : logOutput(rt, r, req, ctx)
}

export default handler
