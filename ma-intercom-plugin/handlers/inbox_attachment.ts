/**
 * Turn-attachment factory: the per-turn `<ma::agent::intercom-inbox>` producer.
 *
 * This is intercom's PASSIVE content-delivery channel. Once per `Agent.run`,
 * the host calls `toAttachment()`; we read the inbox after the `seen` mark and
 * render it into an `<ma::agent::intercom-inbox>` block prepended to the first
 * user message. Cache-friendly (rides the rolling-tail breakpoint, like
 * `<ma::agent::tasks>`) and zero-cost when the inbox is empty (returns null).
 *
 * A block is an offer until the host reports its outcome to `onDelivery()`.
 * Only an answer of the model moves `seen`. A discarded block gives its mail
 * back, and the next turn offers it again (see `lib/inbox-offers.ts`).
 *
 * The work and the output have limits. One call reads at most one window of the
 * file, and the block has a size cap (see `lib/attachment-body.ts`). Mail that
 * does not fit is named in a summary and stays readable with `IntercomInbox`.
 *
 * The model is told to dedup on envelope `id`, because a restart before the
 * answer shows the mail again.
 *
 * The `<ma::agent::*>` namespace marks this as "runtime → model, data the model
 * reads", never a model-emitted trigger (those are `<ma::emit::*>`). Verified
 * to be stripped by the core session-replay tag scrubber.
 *
 * @module handlers/inbox_attachment
 */

import type { SidebandApi } from "@minimal-agent/core/plugin-api/types/sideband"

import { type OlderMail, renderAttachment } from "../lib/attachment-body.ts"
import {
  advanceCursor,
  type Cursor,
  type CursorPositions,
  readCursor,
  resetCursor,
  ZERO_CURSOR,
} from "../lib/cursors.ts"
import type { Envelope } from "../lib/envelope.ts"
import type {
  AttachmentTextBlock,
  TurnAttachmentContext,
  TurnAttachmentProducer,
} from "../lib/host-types.ts"
import { InboxOffers, type MailRange, type Mark, sessionOffers } from "../lib/inbox-offers.ts"
import {
  type FileIdentity,
  type InboxIo,
  isPositionValid,
  nodeInboxIo,
  type PositionedEnvelope,
  READ_WINDOW_BYTES,
  readForward,
} from "../lib/inbox-reader.ts"
import { isBelowMarks } from "../lib/inbox-scan.ts"
import { cursorPath, inboxPath } from "../lib/paths.ts"

/** The part of the window for the read that finds the first omitted message: 1 of 8. */
const HEAD_WINDOW_DIVISOR = 8

/** The check of the stored position and the check of the offers read one byte each. */
const CHECK_BYTES = 2

/** Limits and file access that a test can replace. */
export interface InboxAttachmentOptions {
  readonly windowBytes?: number
  readonly io?: InboxIo
  /** False for an older host that never calls `onDelivery`. Then `seen` moves at once. */
  readonly deliveryReceipts?: boolean
}

type InboxStat = NonNullable<ReturnType<InboxIo["stat"]>>

/** The unseen mail that one bounded read found. */
interface Unseen {
  readonly envelopes: readonly Envelope[]
  readonly older: OlderMail
  /** What the block shows or summarizes. */
  readonly ranges: readonly MailRange[]
  /** The marks are for another file, so reset them before the next write. */
  readonly reset: boolean
}

/** One call of `toAttachment`, with what it knows before it reads mail. */
interface ReadJob {
  readonly path: string
  readonly io: InboxIo
  readonly identity: InboxStat
  readonly cursor: Cursor
  /** The `seen` count that still hides messages after a known position. */
  readonly seen: number
  /** The bytes that all mail reads together can use. */
  readonly budget: number
}

/** The complete lines that were read at the end of a free range, or in all of it. */
interface Part {
  /** Undefined when the read found no line start. */
  readonly start: number | undefined
  readonly end: number
  readonly items: readonly PositionedEnvelope[]
  readonly startCount: number | undefined
}

/**
 * Per-session inbox attachment producer. Constructed once per agent with the
 * live session id; reads the inbox file on each `toAttachment()` call.
 */
export class InboxAttachment implements TurnAttachmentProducer {
  private readonly offers: InboxOffers

  constructor(
    public readonly sid: string | null,
    private readonly env: NodeJS.ProcessEnv = process.env,
    /** The session sideband API that renders the tag. With none, no attachment. */
    private readonly sb?: Pick<SidebandApi, "render">,
    private readonly options: InboxAttachmentOptions = {},
  ) {
    const id = sid?.trim()
    this.offers = id ? sessionOffers.open(cursorPath(id, env)) : new InboxOffers()
  }

  toAttachment(): AttachmentTextBlock | null {
    const sid = this.sid?.trim()
    const { sb, offers } = this
    if (!sid || !sb) return null

    // The inbox owner is always local: me. So this reads the local file.
    const path = inboxPath(sid, this.env)
    const cpath = cursorPath(sid, this.env)
    const { io = nodeInboxIo } = this.options
    let identity: InboxStat | null
    let unseen: Unseen | null
    try {
      const found = this.readMarks(path, cpath, io)
      identity = found.file
      unseen = identity && this.readUnseen(path, io, identity, found.cursor)
    } catch {
      // A file that cannot be read now gives no attachment. No mark moves.
      return null
    }
    if (!identity || !unseen) return null

    const rendered = renderAttachment((parts) => sb.render("intercom-inbox", parts), {
      unseen: unseen.envelopes,
      older: unseen.older,
    })
    // No codec: nothing reaches the model, so there is no offer (no message is lost).
    if (!rendered) return null

    if (unseen.reset) resetCursor(cpath, identity)
    const block: AttachmentTextBlock = { type: "text", text: rendered.text }
    offers.add(block, unseen.ranges)
    if (this.options.deliveryReceipts === false) this.confirm(cpath, identity, block)
    return block
  }

  /**
   * The outcome of a block. An unknown block or a second receipt does nothing.
   * It never sends a wake: mail that is free again waits for a heartbeat.
   */
  onDelivery(block: AttachmentTextBlock, outcome: "answered" | "discarded"): void {
    const sid = this.sid?.trim()
    const { offers } = this
    if (!sid || !offers.has(block)) return
    const { io = nodeInboxIo } = this.options
    const path = inboxPath(sid, this.env)
    try {
      const cpath = cursorPath(sid, this.env)
      const { file } = this.readMarks(path, cpath, io)
      // A replaced file drops the offer, so the answer moves no mark.
      offers.check(path, file, io)
      if (outcome === "answered" && file && offers.has(block)) this.confirm(cpath, file, block)
    } catch {
      // The file cannot be checked now, so a later turn shows the mail again.
    }
    // Nothing to do after an answer that was confirmed.
    offers.release(block)
  }

  /**
   * The stored cursor, then the file, in this order (see {@link isBelowMarks}).
   * A file that is too short for the cursor resets it now. Later the file can
   * grow to the old position, and then nothing shows the truncation.
   */
  private readMarks(
    path: string,
    cpath: string,
    io: InboxIo,
  ): { cursor: Cursor; file: InboxStat | null } {
    const cursor = readCursor(cpath)
    const file = io.stat(path)
    const { pos } = cursor
    if (!file || pos?.ino !== file.ino || !isBelowMarks(file.size, pos)) return { cursor, file }
    this.offers.clear()
    return { cursor: resetCursor(cpath, file), file }
  }

  /** The model got the block: move `seen` over all answered mail with no gap before it. */
  private confirm(cpath: string, identity: FileIdentity, block: AttachmentTextBlock): void {
    const { offers } = this
    let cursor = readCursor(cpath)
    if (cursor.pos && cursor.pos.ino !== identity.ino) cursor = resetCursor(cpath, identity)
    offers.syncBase(cursor, storedMark(cursor))
    const mark = offers.answer(block)
    if (!mark) return
    // Merge-on-write, so this never rolls back a concurrent `woken`/`read`
    // advance. If the write fails, the offers still remember the answer.
    // With no exact count, the beat sets `seen` when its scan passes `seenEnd`.
    advanceCursor(cpath, {
      identity,
      seenEnd: mark.byte,
      ...(mark.count === undefined ? {} : { seen: mark.count }),
    })
  }

  /** Read the unseen mail with at most one window. Null when there is none. */
  private readUnseen(
    path: string,
    io: InboxIo,
    identity: InboxStat,
    stored: Cursor,
  ): Unseen | null {
    const { offers } = this
    const { windowBytes = READ_WINDOW_BYTES } = this.options
    offers.check(path, identity, io)
    const { pos } = stored
    const reset = pos !== undefined && !isPositionValid(path, pos.seenEnd ?? scanLine(pos), pos, io)
    // The same file was truncated, so the positions of the offers are wrong too.
    if (reset && pos.ino === identity.ino) offers.clear()
    const cursor = reset ? ZERO_CURSOR : stored
    const seen = offers.syncBase(cursor, storedMark(cursor))
    const free = offers.freeRanges(identity.size)
    if (free.length === 0) return null

    const budget = windowBytes - CHECK_BYTES
    const job: ReadJob = { path, io, identity, cursor, seen, budget }
    const length = free.reduce((sum, range) => sum + range.end - range.start, 0)
    const found =
      length <= budget
        ? readAll(job, free)
        : readNewest(job, free, Math.floor(windowBytes / HEAD_WINDOW_DIVISOR))
    return found && { ...found, reset: reset || found.reset }
  }
}

/** Read all free ranges. They fit in the budget together. */
function readAll(job: ReadJob, free: readonly MailRange[]): Unseen | null {
  const parts = free.map((range) => readPart(job, range, job.budget))
  const lastPart = parts.at(-1)
  // Older code counted a valid last line before it had its `\n`, so a
  // difference of one is possible. More means that the counts are for another
  // file: then show this mail again, because a skip would be silent. Only a range
  // up to the end of the file can show it: other offers can hold the later mail.
  const isAtEnd = free.at(-1)?.end === job.identity.size
  const reset =
    isAtEnd &&
    lastPart !== undefined &&
    hidden(job, lastPart.startCount) > lastPart.items.length + 1
  const envelopes = parts.flatMap((part) =>
    part.items.slice(reset ? 0 : hidden(job, part.startCount)).map((item) => item.env),
  )
  if (envelopes.length === 0) return null
  const ranges = free.map((range, i) => {
    const part = parts[i]
    const isWrong = reset && range.start > 0
    return part && !isWrong ? readRange(range, part) : { start: range.start, end: range.end }
  })
  return { envelopes, older: { kind: "none" }, ranges: withEnd(ranges, lastPart), reset }
}

/** Read the newest mail that fits, and count or name what is before it. */
function readNewest(job: ReadJob, free: readonly MailRange[], headBytes: number): Unseen | null {
  let left = job.budget - headBytes
  const shown: Envelope[][] = []
  const unread: MailRange[] = []
  const ranges: MailRange[] = []
  let newest: Part | undefined
  for (const range of free.toReversed()) {
    const part = left > 0 ? readPart(job, range, left) : undefined
    left -= range.end - range.start
    // The newest range is inside one very long last line, which has no newline yet.
    if (!newest && part?.start === undefined) return beforeLongLine(job, free, headBytes)
    newest ??= part
    if (part?.start === undefined) {
      unread.unshift(range)
      ranges.unshift(range)
      continue
    }
    shown.unshift(part.items.slice(hidden(job, part.startCount)).map((item) => item.env))
    if (part.start > range.start) {
      unread.unshift({ ...range, end: part.start, endCount: part.startCount })
    }
    ranges.unshift(readRange(range, part))
  }

  const envelopes = shown.flat()
  let older = countUnread(job, unread)
  const [first] = unread
  if (first && older.kind !== "none") {
    const firstId = readHead(job, first, headBytes)[0]?.env.id
    if (firstId !== undefined) older = { ...older, firstId }
  }
  if (envelopes.length === 0 && older.kind === "none") return null
  return { envelopes, older, ranges: withEnd(ranges, newest), reset: false }
}

/**
 * The unseen mail before a very long last line: the complete messages in the
 * small read, or else a summary of what the beat found there. Null when no
 * complete message is known, so that no turn repeats an empty summary.
 */
function beforeLongLine(
  job: ReadJob,
  free: readonly MailRange[],
  headBytes: number,
): Unseen | null {
  const [first] = free
  if (!first) return null
  const head = readHead(job, first, headBytes)
  const last = head.at(-1)
  if (last) {
    const before = first.startCount
    const count = before === undefined ? undefined : before + hidden(job, before) + head.length
    const range = { ...first, end: last.end, endCount: count }
    const envelopes = head.map((item) => item.env)
    return { envelopes, older: { kind: "none" }, ranges: [range], reset: false }
  }
  const { pos } = job.cursor
  if (!pos) return null
  const end = scanLine(pos)
  const cut = (range: MailRange): MailRange =>
    range.end > end ? { ...range, end, endCount: pos.scanCount } : range
  const ranges = free.filter((range) => range.start < end).map(cut)
  const older = countUnread(job, ranges)
  return older.kind === "none" ? null : { envelopes: [], older, ranges, reset: false }
}

/** Read the last `maxBytes` of a free range, or all of it when it is smaller. */
function readPart(job: ReadJob, range: MailRange, maxBytes: number): Part {
  const from = Math.max(range.start, range.end - maxBytes)
  const isWhole = from === range.start
  const slice = readForward(job.path, from, {
    io: job.io,
    maxBytes: range.end - from,
    // A read from the middle of a line must first find the next line.
    ...(isWhole ? {} : { skipFrom: from }),
  })
  assertSameFile(slice.identity, job.identity)
  const { items } = slice
  const end = slice.skipFrom ?? slice.end
  const [cut] = slice.oversized
  const lineStart = cut?.complete ? cut.start + cut.bytes : undefined
  const start = isWhole ? range.start : lineStart
  let startCount = isWhole ? range.startCount : undefined
  if (range.endCount !== undefined) startCount ??= range.endCount - items.length
  if (start !== undefined) startCount ??= countBefore(job.cursor, start, end, items)
  return { start, end, items, startCount }
}

/** The first unseen messages of a free range, within the small read. */
function readHead(job: ReadJob, range: MailRange, maxBytes: number): readonly PositionedEnvelope[] {
  const length = Math.min(maxBytes, range.end - range.start)
  const slice = readForward(job.path, range.start, { io: job.io, maxBytes: length })
  assertSameFile(slice.identity, job.identity)
  return slice.items.slice(hidden(job, range.startCount))
}

/** Throws when the file was replaced between two reads. The next turn reads it again. */
function assertSameFile(found: FileIdentity | null, expected: FileIdentity): void {
  if (found?.ino !== expected.ino) throw new Error("the inbox file was replaced during a read")
}

/** Messages at the start of a range that the `seen` count covers already. */
function hidden(job: ReadJob, startCount: number | undefined): number {
  return startCount === undefined ? 0 : Math.max(0, job.seen - startCount)
}

/** The range with the counts that reading its end made known. */
function readRange(range: MailRange, part: Part): MailRange {
  const { startCount, items } = part
  if (startCount === undefined) return range
  const isWhole = part.start === range.start
  return {
    ...range,
    startCount: range.startCount ?? (isWhole ? startCount : undefined),
    endCount: range.endCount ?? startCount + items.length,
  }
}

/** The newest range ends at the last complete line, not at the end of the file. */
function withEnd(ranges: readonly MailRange[], newest: Part | undefined): MailRange[] {
  const last = ranges.length - 1
  return ranges
    .map((range, i) => (i === last && newest ? { ...range, end: newest.end } : range))
    .filter((range) => range.end > range.start)
}

/** The position that the cursor file gives. Byte 0 always works. */
function storedMark({ seen, pos }: Cursor): Mark {
  if (pos?.seenEnd !== undefined) {
    // The count agrees with the position when the scan of the beat passed it.
    return { byte: pos.seenEnd, count: pos.scanEnd >= pos.seenEnd ? seen : undefined }
  }
  if (pos && pos.scanCount <= seen) return { byte: scanLine(pos), count: pos.scanCount }
  return { byte: 0, count: 0 }
}

/** The line position of the scan. While the beat skips a long line, `scanEnd` is inside it. */
function scanLine(pos: CursorPositions): number {
  return pos.skipFrom ?? pos.scanEnd
}

/** Valid messages before `start`, when the scan of the beat ends in the lines that were read. */
function countBefore(
  { pos }: Cursor,
  start: number,
  end: number,
  items: readonly PositionedEnvelope[],
): number | undefined {
  if (!pos || pos.scanEnd < start || pos.scanEnd > end) return undefined
  return pos.scanCount - items.filter((item) => item.end <= pos.scanEnd).length
}

/** The number of unseen messages in ranges that were not read, when all counts are known. */
function countUnread(job: ReadJob, ranges: readonly MailRange[]): OlderMail {
  let count = 0
  for (const { startCount, endCount } of ranges) {
    if (startCount === undefined || endCount === undefined) return { kind: "unknown" }
    count += Math.max(0, endCount - Math.max(startCount, job.seen))
  }
  return count > 0 ? { kind: "exact", count } : { kind: "none" }
}

/** The factory the host's turn-attachment registry invokes at boot. */
export default function makeInboxAttachment(ctx: TurnAttachmentContext): InboxAttachment {
  return new InboxAttachment(ctx.sessionId, process.env, ctx.sideband, {
    deliveryReceipts: ctx.deliveryReceipts === true,
  })
}
