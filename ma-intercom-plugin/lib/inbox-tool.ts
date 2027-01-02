/** Bounded pages for manual inbox reads. @module lib/inbox-tool */
import type { Envelope } from "./envelope.ts"
import type { TUIResult } from "./host-types.ts"
import type { PositionedEnvelope } from "./inbox-reader.ts"
import { peerLabel, renderInboxDisplay } from "./render.ts"
import { sanitizePeerLine, sanitizePeerText, sanitizeTerminalLine } from "./sanitize.ts"

// Keep room for the wrapper and continuation hints under all three core clamps.
const PAGE_BYTES = 58_000
const PAGE_LINES = 900
const LINE_CHARS = 8000
const PART_BYTES = 7600

/** Keep JSON reversible without exposing peer markup in the raw tool result. */
function json(value: unknown): string {
  return JSON.stringify(value, null, 2).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e")
}

type Listed = Envelope & { position?: string }

function text(e: Listed): string {
  const who = peerLabel(
    sanitizePeerLine(e.from.short),
    e.from.name ? sanitizePeerLine(e.from.name) : undefined,
  )
  const model = sanitizePeerLine(e.from.model) || "?"
  const position = e.position ? ` position=${e.position}` : ""
  const header = `[${e.kind}] from ${who} (${model}) id=${sanitizePeerLine(e.id)}${position} at ${sanitizePeerLine(e.ts)}`
  return `${header}\n    ${sanitizePeerText(e.body).replaceAll("\n", "\n    ")}`
}

function cost(content: string): number {
  return Buffer.byteLength(JSON.stringify(content))
}

function result(content: string, header: string, messages: Envelope[]): TUIResult {
  const display = renderInboxDisplay(
    messages.map((e) => ({
      ...e,
      ts: sanitizeTerminalLine(e.ts),
      body: sanitizePeerText(e.body),
      from: {
        ...e.from,
        short: sanitizePeerLine(e.from.short),
        name: sanitizePeerLine(e.from.name ?? ""),
      },
    })),
  )
  return {
    kind: "tool_result",
    content,
    displayHeader: header,
    display: cost(content) + cost(display) < 63_000 ? display : "See the tool result.",
    displayFooter: "",
  }
}

/** Reject invalid lookups without moving the manual cursor. */
export function failure(content: string): TUIResult {
  return { kind: "tool_result", content, is_error: true }
}

function clip(field: string): string {
  return field.length <= 128
    ? field
    : `${field.slice(0, 128).replace(/[\uD800-\uDBFF]$/, "")}[clipped]`
}

function metadata(e: Envelope): Envelope {
  const empty = { ...e, body: "" }
  if (cost(json(empty)) <= 6000) return empty
  const { from } = e
  return {
    ...empty,
    id: clip(e.id),
    ts: clip(e.ts),
    scope: clip(e.scope),
    to: clip(e.to),
    ...(e.replyTo ? { replyTo: clip(e.replyTo) } : {}),
    from: {
      ...from,
      sid: clip(from.sid),
      short: clip(from.short),
      host: clip(from.host),
      model: clip(from.model),
      cwd: clip(from.cwd),
      ...(from.name ? { name: clip(from.name) } : {}),
    },
  }
}

// Use identical part boundaries in both formats. Budget escaped JSON, text
// indentation and the outer result string. Never split a Unicode code point.
function bodyPage(body: string, wanted: number) {
  let parts = 1
  let start = 0
  let offset = 0
  let bytes = 0
  let lines = 0
  let selected = ""
  for (const char of body) {
    const width =
      char === "<" || char === ">" || char.charCodeAt(0) < 32 || /[\ud800-\udfff]/u.test(char)
        ? 7
        : char === '"' || char === "\\"
          ? 4
          : Buffer.byteLength(char)
    if (bytes + width > PART_BYTES || (char === "\n" && lines >= PAGE_LINES)) {
      if (parts === wanted) selected = body.slice(start, offset)
      start = offset
      parts++
      bytes = 0
      lines = 0
    }
    if (char === "\n") lines++
    offset += char.length
    bytes += width
  }
  if (parts === wanted) selected = body.slice(start)
  return { body: selected, parts }
}

/** Read an exact JSON body page or its sanitized text view. */
export function lookup(e: Envelope, part: number, asJson: boolean): TUIResult {
  const { body, parts } = bodyPage(e.body, part)
  if (part > parts) return failure(`Inbox: part out of range. This message has ${parts} part(s).`)
  const message = { ...metadata(e), body }
  const title = `Part ${part} of ${parts}`
  const content = asJson
    ? json({ ...message, part, parts })
    : `${title}. Text is escaped. Use JSON for the original body.\n${text(message)}`
  return result(content, title, [message])
}

function measure(e: Envelope, asJson: boolean) {
  const rendered = asJson ? json([e]) : text(e)
  const rows = rendered.split("\n")
  return {
    bytes: cost(rendered) + 2,
    lines: rows.length,
    long: rows.some((row) => row.length > LINE_CHARS),
  }
}

/** For recent mail the caller supplies the newest first. Return it in file order. */
export function listPage(
  items: Iterable<PositionedEnvelope>,
  scope: string,
  limit: number,
  asJson: boolean,
  hasOlder = false,
  after?: string,
) {
  const recent = scope === "recent"
  const unread = scope === "unread"
  const selected: Envelope[] = []
  let end = 0
  let omitted = hasOlder
  let excerpt = false
  let bytes = 0
  let lines = 0
  for (const item of items) {
    if (item.env.id === after) {
      return {
        count: 0,
        end: 0,
        response: failure("Inbox: duplicate id. Use scope unread instead of after."),
      }
    }
    if (selected.length >= limit || (excerpt && !recent)) {
      omitted = true
      break
    }
    const e = item.env
    const header = metadata(e)
    const candidate = { ...header, body: e.body, position: `pos:${item.start}:${item.end}` }
    let size = e.body.length > PAGE_BYTES ? null : measure(candidate, asJson)
    const large = !size || size.long || size.bytes > PAGE_BYTES || size.lines > PAGE_LINES
    if (large) {
      candidate.body = `${e.body.slice(0, 512).replace(/[\uD800-\uDBFF]$/, "")}[excerpt]`
      size = measure(candidate, asJson)
    }
    if (!size || bytes + size.bytes > PAGE_BYTES || lines + size.lines > PAGE_LINES) {
      omitted = true
      break
    }
    bytes += size.bytes
    lines += size.lines
    selected.push(candidate)
    end = item.end
    excerpt ||= large
  }
  if (recent) selected.reverse()
  const count = selected.length
  const notes: string[] = []
  if (excerpt)
    notes.push(
      'Excerpt only. Use IntercomInbox with id and part, starting at 1. Use format "json" for the original body.',
    )
  if (omitted)
    notes.push(
      recent
        ? "Older messages omitted. Use IntercomInbox with scope unread or id."
        : "Use IntercomInbox with after set to the last id for the next page, or scope recent for the newest mail.",
    )
  const notice = notes.join(" ")
  const title = `${count} message(s)${unread ? " (unread)" : ""}:`
  const empty = recent
    ? "Inbox empty."
    : unread
      ? "No unread intercom messages."
      : "No messages after this id."
  const content = !count
    ? notice || empty
    : asJson
      ? json(selected.map((e, i) => (notice && i === count - 1 ? { ...e, notice } : e)))
      : [title, ...notes, ...selected.map(text)].join("\n")
  return { count, end, response: result(content, `${scope}: ${count}`, selected) }
}
