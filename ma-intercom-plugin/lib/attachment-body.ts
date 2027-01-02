/**
 * The bounded body of the turn attachment. Pure: no file access.
 *
 * When all unseen mail fits, the text is the plain list of messages. When it
 * does not fit, the text has the newest messages that fit, in file order, and
 * one summary of what was left out. The byte cap applies to the text that the
 * sideband codec returns, not to an estimate.
 *
 * @module lib/attachment-body
 */

import type { Envelope } from "./envelope.ts"
import {
  INBOX_FIELD_MAX,
  inboxField,
  renderInboxBody,
  renderInboxEntryHeader,
  renderInboxEntryText,
} from "./render.ts"

/** Maximum UTF-8 bytes of the rendered block, with its tags and the summary. */
export const ATTACHMENT_MAX_BYTES = 65_536
/** Maximum number of messages in one block. */
export const ATTACHMENT_MAX_ENVELOPES = 50
/** Maximum number of times the bounded body is rendered, each time smaller. */
export const MAX_RENDER_TRIES = 4

/** First estimate of the bytes that the codec adds. The render result corrects it. */
const WRAPPER_RESERVE = 256
/** Space kept for the summary. */
const SUMMARY_RESERVE = 2048
/** A message up to this size is shown in full or not at all. A larger one can be cut. */
const LARGE_MESSAGE_BYTES = 16_384
/** The indent of a message line. */
const INDENT_BYTES = 4

/** The fallback when no working id is known. It must not promise the omitted mail first. */
const CALL_UNREAD =
  'call IntercomInbox with scope "unread". It starts at the oldest message that this tool ' +
  "has not returned yet, which can be older than the mail that is left out here."

/**
 * What is known about unseen mail that was not read, before `unseen`.
 * `firstId` is the id of its first message. Absent when it was not found.
 */
export type OlderMail =
  | { readonly kind: "none" }
  | { readonly kind: "exact"; readonly count: number; readonly firstId?: string }
  | { readonly kind: "unknown"; readonly firstId?: string }

/** The facts that one attachment is made from. */
export interface AttachmentInput {
  /** The unseen messages that were read, in file order. */
  readonly unseen: readonly Envelope[]
  readonly older: OlderMail
}

/** The sideband render of the `intercom-inbox` kind. Empty text means no codec. */
export type RenderAttachment = (parts: {
  readonly attrs: { readonly count: number; readonly interrupt?: number }
  readonly body: string
}) => string

/** The final text and what it contains. */
export interface RenderedAttachment {
  readonly text: string
  readonly shown: number
  /** Messages that are shown in part. */
  readonly excerpts: number
  /** Messages that were read and are not shown. */
  readonly omitted: number
}

/** One message that has a place in the block. */
interface Entry {
  readonly index: number
  readonly env: Envelope
  /** Bytes of the full entry, or a number above the space when it is larger. */
  readonly full: number
  /** Bytes that the entry can use. */
  limit: number
}

const bytes = (text: string): number => Buffer.byteLength(text, "utf8")

/**
 * Render the attachment within the limits.
 *
 * @returns Null when there is no mail, when there is no codec, or when the codec
 * result stays above the limit after the last try.
 */
export function renderAttachment(
  render: RenderAttachment,
  input: AttachmentInput,
): RenderedAttachment | null {
  const { unseen } = input
  const complete = input.older.kind === "none"
  if (complete && unseen.length === 0) return null

  if (complete && canFit(unseen)) {
    const text = render({ attrs: attributes(unseen), body: renderInboxBody(unseen) })
    if (text === "") return null
    if (bytes(text) <= ATTACHMENT_MAX_BYTES) {
      return { text, shown: unseen.length, excerpts: 0, omitted: 0 }
    }
  }

  let space = ATTACHMENT_MAX_BYTES - WRAPPER_RESERVE
  for (let attempt = 0; attempt < MAX_RENDER_TRIES; attempt += 1) {
    const { body, shown, excerpts } = boundedBody(input, space)
    const text = render({ attrs: attributes(shown), body })
    if (text === "") return null
    const excess = bytes(text) - ATTACHMENT_MAX_BYTES
    if (excess <= 0) {
      return { text, shown: shown.length, excerpts, omitted: unseen.length - shown.length }
    }
    space = Math.max(0, space - excess)
  }
  return null
}

/** A fast check: each UTF-16 unit of a body gives one byte or more. */
function canFit(envs: readonly Envelope[]): boolean {
  if (envs.length > ATTACHMENT_MAX_ENVELOPES) return false
  return envs.reduce((sum, e) => sum + e.body.length, 0) <= ATTACHMENT_MAX_BYTES
}

function countInterrupts(envs: readonly Envelope[]): number {
  return envs.filter((e) => e.kind === "interrupt").length
}

function attributes(envs: readonly Envelope[]): { count: number; interrupt?: number } {
  const interrupt = countInterrupts(envs)
  return { count: envs.length, ...(interrupt ? { interrupt } : {}) }
}

/** Build the body for `space` bytes: chosen messages in file order, then the summary. */
function boundedBody(
  input: AttachmentInput,
  space: number,
): { body: string; shown: Envelope[]; excerpts: number } {
  const entries = chooseEntries(input.unseen, space - SUMMARY_RESERVE)
  const places = new Set(entries.map((entry) => entry.index))
  const omitted = input.unseen.filter((_, index) => !places.has(index))

  let excerpts = 0
  const blocks = entries.map((entry) => {
    if (entry.full <= entry.limit) return renderInboxBody([entry.env])
    excerpts += 1
    return renderExcerpt(entry.env, entry.limit)
  })
  const summary = renderSummary(input, omitted)
  if (summary) blocks.push(summary)
  return { body: blocks.join("\n"), shown: entries.map((entry) => entry.env), excerpts }
}

/**
 * Choose the messages that get a place: interrupts first, then the newest.
 * A large message needs only a part of the space, so it does not hide the others.
 * The space that stays free is divided between the large messages.
 */
function chooseEntries(unseen: readonly Envelope[], space: number): Entry[] {
  const indexes = unseen.map((_, index) => index).toReversed()
  const isInterrupt = (index: number): boolean => unseen[index]?.kind === "interrupt"
  const order = [
    ...indexes.filter((index) => isInterrupt(index)),
    ...indexes.filter((index) => !isInterrupt(index)),
  ]

  const entries: Entry[] = []
  let free = space
  for (const index of order) {
    const env = unseen[index]
    if (!env || entries.length === ATTACHMENT_MAX_ENVELOPES) break
    const full = entrySize(env, space)
    // The 1 is the line break between two entries.
    const limit = Math.min(full, LARGE_MESSAGE_BYTES)
    if (limit + 1 > free) break
    free -= limit + 1
    entries.push({ index, env, full, limit })
  }

  const large = entries.filter((entry) => entry.full > entry.limit)
  large.sort((a, b) => a.full - b.full)
  for (const [position, entry] of large.entries()) {
    const share = Math.floor(free / (large.length - position))
    const extra = Math.min(entry.full - entry.limit, share)
    entry.limit += extra
    free -= extra
  }
  return entries.toSorted((a, b) => a.index - b.index)
}

/** Bytes of one full entry. The count stops when it is above `stopAt`. */
function entrySize(env: Envelope, stopAt: number): number {
  const fit = fitText(env.body, stopAt)
  const text = fit.units < env.body.length ? stopAt + 1 : fit.bytes
  return bytes(renderInboxEntryHeader(env)) + 1 + text
}

/**
 * Find the longest start of `raw` that needs at most `limit` bytes after the
 * escaping and the indent. It never ends inside a code point. A `<` counts as 4
 * bytes, which is the longest of its two safe forms.
 */
function fitText(raw: string, limit: number): { units: number; bytes: number } {
  let used = INDENT_BYTES
  let units = 0
  while (units < raw.length) {
    const code = raw.codePointAt(units) ?? 0
    const cost = codePointCost(code)
    if (used + cost > limit) break
    used += cost
    units += code > 0xffff ? 2 : 1
  }
  return { units, bytes: used }
}

function codePointCost(code: number): number {
  if (code === 0x0a) return 1 + INDENT_BYTES
  // `<` and `>` become `&lt;` and `&gt;`.
  if (code === 0x3c || code === 0x3e) return 4
  if (code < 0x80) return 1
  if (code < 0x800) return 2
  return code > 0xffff ? 4 : 3
}

/** True when the id is shown with no change. A clipped or changed id finds no message. */
function isWorkingId(id: string): boolean {
  return inboxField(id, INBOX_FIELD_MAX.id) === id
}

/** The start of a message that is too large, and how to read all of it. */
function renderExcerpt(env: Envelope, limit: number): string {
  const header = renderInboxEntryHeader(env)
  const total = bytes(env.body)
  const call = isWorkingId(env.id) ? "call IntercomInbox with this id." : CALL_UNREAD
  const note = (shown: number): string =>
    `[excerpt] The text above is the first ${shown} of ${total} bytes of this message. ` +
    `To read all of it, ${call}`
  const fit = fitText(env.body, limit - bytes(header) - bytes(note(total)) - 2)
  const cut = env.body.slice(0, fit.units)
  return `${header}\n${renderInboxEntryText(cut)}\n${note(bytes(cut))}`
}

/** One line about all mail that is not shown, or an empty string. */
function renderSummary(input: AttachmentInput, omitted: readonly Envelope[]): string {
  const { older } = input
  const notScanned = older.kind === "exact" ? older.count : 0
  const total = omitted.length + notScanned
  const parts: string[] = []

  if (total > 0) {
    // With an unknown older part, this number is not the count of all missing mail.
    const scope = older.kind === "unknown" ? " of the part that was scanned" : ""
    parts.push(
      total === 1
        ? `1 more message${scope} is not shown here.`
        : `${total} more messages${scope} are not shown here.`,
    )
  }
  if (notScanned > 0) {
    parts.push(
      `${notScanned} of them ${notScanned === 1 ? "was" : "were"} not scanned and can contain interrupts.`,
    )
  }
  if (omitted.length > 0) {
    const subject = notScanned > 0 ? `The other ${omitted.length}` : "Time"
    parts.push(`${subject}: ${timeRange(omitted)}. ${interruptText(omitted)}`)
  }
  if (older.kind === "unknown") {
    parts.push(
      "Older mail was not scanned and some of it may be unread. " +
        "Its count is not known, and it can contain interrupts.",
    )
  }
  if (parts.length === 0) return ""
  // All older mail is before the mail that was read.
  const firstId = older.kind === "none" ? omitted[0]?.id : older.firstId
  parts.push(`To read this mail, ${startCall(firstId)}`)
  // Interrupts are shown first, so shown and omitted mail can be mixed in the file.
  parts.push("The pages can also contain messages that are shown here.")
  return `[summary] ${parts.join(" ")}`
}

/**
 * The call that leads to the omitted mail. The id is peer text in a sentence of
 * the harness, so an id with a space or a quote is not used.
 */
function startCall(id: string | undefined): string {
  if (!id || !isWorkingId(id) || /[\s"]/.test(id)) return CALL_UNREAD
  return `start with IntercomInbox id "${id}", then call it with after "${id}".`
}

function interruptText(omitted: readonly Envelope[]): string {
  const count = countInterrupts(omitted)
  if (count === 0) return "None of them is an interrupt."
  return count === 1 ? "1 of them is an interrupt." : `${count} of them are interrupts.`
}

/** The earliest and the latest time that the senders gave. Invalid times do not count. */
function timeRange(envs: readonly Envelope[]): string {
  const times = envs
    .map((env) => Date.parse(env.ts))
    .filter((ms) => Number.isFinite(ms))
    .toSorted((a, b) => a - b)
  const [earliest] = times
  const latest = times.at(-1)
  if (earliest === undefined || latest === undefined) return "sent at unknown time"
  const first = new Date(earliest).toISOString()
  const last = new Date(latest).toISOString()
  return first === last ? `sent at ${first}` : `sent from ${first} to ${last}`
}
