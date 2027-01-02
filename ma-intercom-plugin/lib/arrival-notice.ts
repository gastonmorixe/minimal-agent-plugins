/**
 * The one notice that a heartbeat shows to the user for its new mail.
 *
 * One message has the notice of `toArrivalNotice`. A few messages have one row
 * each, and more have a summary. The full text stays in the inbox.
 *
 * @module lib/arrival-notice
 */

import type { Envelope } from "./envelope.ts"
import type { OversizedLine } from "./inbox-reader.ts"
import {
  type ArrivalNotice,
  arrivalLabel,
  cutUnits,
  INBOX_FIELD_MAX,
  peerLabel,
  renderArrivalTimestamp,
  toArrivalNotice,
} from "./render.ts"
import { sanitizeTerminalLine } from "./sanitize.ts"
import { red } from "./style.ts"
import { listSenders } from "./wake-policy.ts"

/** Maximum length of the message preview, in UTF-16 units. */
const MAX_PREVIEW = 200

/** Up to this number, each message has its own row. */
const MAX_ROWS = 5

const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/

/** The time of a message. Undefined when the peer did not send a real one. */
function arrivalTime(e: Envelope): string | undefined {
  const time = renderArrivalTimestamp(e)
  return time && TIME_RE.test(time) ? time : undefined
}

/** `Name (short)`, with a limit on each part. */
function senderInfo({ from }: Envelope): string {
  const short = cutUnits(sanitizeTerminalLine(from.short), INBOX_FIELD_MAX.short)
  return peerLabel(short, cutUnits(sanitizeTerminalLine(from.name ?? ""), INBOX_FIELD_MAX.name))
}

function preview(body: string): string {
  const line = sanitizeTerminalLine(body)
  const cut = cutUnits(line, MAX_PREVIEW)
  return cut === line ? line : `${cut}…`
}

function oversizedNote({ start, bytes }: OversizedLine): string {
  return `Skipped a malformed inbox line at byte ${start}: ${bytes} bytes, too long to read.`
}

/** One row for each message. */
function messageRows(fresh: readonly Envelope[], paint: (text: string) => string): string[] {
  return fresh.map((e) => {
    const mark = e.kind === "interrupt" ? `${paint("interrupt")} ` : ""
    return `${mark}${senderInfo(e)}: ${preview(e.body)}`
  })
}

/** The senders, the number of interrupts, and the newest message or interrupt. */
function summaryRows(
  fresh: readonly Envelope[],
  newest: Envelope,
  paint: (text: string) => string,
): string[] {
  const interrupts = fresh.filter((e) => e.kind === "interrupt")
  const urgent = interrupts.at(-1)
  const shown = urgent ?? newest
  const count = interrupts.length === 1 ? "1 interrupt" : `${interrupts.length} interrupts`
  return [
    `from ${listSenders([...new Set(fresh.map(senderInfo))])}`,
    ...(urgent ? [paint(count)] : []),
    `Latest ${urgent ? "interrupt " : ""}from ${senderInfo(shown)}: ${preview(shown.body)}`,
  ]
}

/** The notice of several messages. */
function toGroupNotice(fresh: readonly Envelope[], newest: Envelope): ArrivalNotice {
  const isUrgent = fresh.some((e) => e.kind === "interrupt")
  const info = arrivalLabel(fresh.length)
  const timestamp = arrivalTime(newest)
  const rows = (paint: (text: string) => string): string[] =>
    fresh.length <= MAX_ROWS ? messageRows(fresh, paint) : summaryRows(fresh, newest, paint)
  const header = `↓ Intercom${isUrgent ? " interrupt" : ""} · ${info}`
  return {
    source: "intercom",
    block: {
      icon: "↓",
      title: isUrgent ? `Intercom ${red("interrupt")}` : "Intercom",
      info,
      color: "magenta",
      body: rows(red),
      ...(timestamp ? { timestamp } : {}),
    },
    text: [
      timestamp ? `${header} · ${timestamp}` : header,
      ...rows((text) => text).map((row) => `  ${row}`),
    ].join("\n"),
  }
}

/** The notice for the new mail and the skipped lines of one beat. Null when there are none. */
export function toBeatNotice(
  fresh: readonly Envelope[],
  oversized: readonly OversizedLine[],
): ArrivalNotice | null {
  const notes = oversized.map(oversizedNote)
  const newest = fresh.at(-1)
  if (!newest) {
    if (notes.length === 0) return null
    const info = "inbox problem"
    return {
      source: "intercom",
      block: { icon: "↓", title: "Intercom", info, color: "magenta", body: notes },
      text: [`↓ Intercom · ${info}`, ...notes.map((note) => `  ${note}`)].join("\n"),
    }
  }
  const single = arrivalTime(newest) ? newest : { ...newest, ts: "" }
  const notice = fresh.length === 1 ? toArrivalNotice(single) : toGroupNotice(fresh, newest)
  if (notes.length === 0) return notice
  return {
    ...notice,
    block: { ...notice.block, body: [...notice.block.body, ...notes] },
    text: [notice.text, ...notes.map((note) => `  ${note}`)].join("\n"),
  }
}
