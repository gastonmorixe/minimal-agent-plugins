/**
 * One bounded step of the heartbeat through my inbox: from the cursor to the
 * mail that must wake the session, plus the marks to store after the wake.
 *
 * A byte position is a hint for speed. When it is absent or does not agree
 * with the file, the scan starts again at byte 0. That can repeat a message.
 * It must never skip one with no notice.
 *
 * @module lib/inbox-scan
 */

import type { Cursor, CursorMarks, CursorPositions } from "./cursors.ts"
import {
  type FileIdentity,
  type InboxIo,
  type InboxSlice,
  isPositionValid,
  nodeInboxIo,
  type OversizedLine,
  type PositionedEnvelope,
  READ_WINDOW_BYTES,
  readForward,
} from "./inbox-reader.ts"

/** Options of {@link scanInbox}. Tests inject them. */
export interface ScanOptions {
  readonly io?: InboxIo
  /** The most bytes to read in this step. At least 2. */
  readonly maxBytes?: number
}

/** The part of the file that one step read, and the envelope counts at its ends. */
export interface ScanRange {
  readonly start: number
  readonly startCount: number
  readonly end: number
  readonly count: number
  /** The end of the last complete line. Before `end` during the skip of a long line. */
  readonly lineEnd: number
  /** The file size at the time of the read. {@link scanInbox} always gives it. */
  readonly size?: number
}

/** Result of {@link scanInbox}. */
export interface InboxScan {
  /** Envelopes of this step that are after the `woken` count. */
  readonly fresh: readonly PositionedEnvelope[]
  /** Not null when the stored marks are for a different file: reset to this one first. */
  readonly reset: FileIdentity | null
  /**
   * The marks to store in each case. Null when nothing moved. They do not move
   * `woken`: see {@link settledMarks}.
   */
  readonly marks: CursorMarks | null
  /** Null when this step read nothing that counts. */
  readonly range: ScanRange | null
  /** Malformed long lines that this step finished. Not counted. */
  readonly oversized: readonly OversizedLine[]
}

/**
 * Is the file shorter than a stored position? Then it was truncated in place,
 * because each position was inside the file when it was written. Read the cursor
 * BEFORE the size: another process can append and move a mark between the two.
 */
export function isBelowMarks(size: number, pos: CursorPositions): boolean {
  const { scanEnd, seenEnd = 0, wokenEnd = 0, readEnd = 0 } = pos
  return size < Math.max(scanEnd, seenEnd, wokenEnd, readEnd)
}

/** An identity that no file has. The cursor loader drops positions that use it. */
const NO_FILE: FileIdentity = { dev: "", ino: "" }

function highestCount(cursor: Cursor): number {
  return Math.max(cursor.seen, cursor.woken, cursor.read)
}

/**
 * Do `scanCount` and `woken` agree? The scan is after `woken` only while mail
 * waits for its wake, and then `wokenEnd` is before the scan position too. The
 * scan is behind `woken` only while the positions are rebuilt.
 */
function isScanUsable(cursor: Cursor, pos: CursorPositions): boolean {
  if (pos.scanCount === cursor.woken) return true
  if (pos.scanCount > cursor.woken) {
    return pos.wokenEnd !== undefined && pos.wokenEnd < (pos.skipFrom ?? pos.scanEnd)
  }
  return pos.wokenEnd === undefined || pos.scanEnd < pos.wokenEnd
}

/** The count at the position `end`, when this slice shows it. */
function countAt(
  end: number | undefined,
  slice: InboxSlice,
  from: { start: number; count: number; lineEnd: number },
): number | undefined {
  if (end === undefined || end < from.start || end > from.lineEnd) return undefined
  return from.count + slice.items.filter((item) => item.end <= end).length
}

/** The position just after the first `count` envelopes, when this slice shows it. */
function endAt(
  count: number,
  slice: InboxSlice,
  from: { start: number; count: number; lineEnd: number },
): number | undefined {
  const inSlice = count - from.count
  // With no mail after `count`, it also covers the invalid lines at the end.
  if (inSlice === slice.items.length) return from.lineEnd
  return inSlice === 0 ? from.start : slice.items[inSlice - 1]?.end
}

/** Read the next step of the inbox. Writes nothing. Throws on an IO error. */
export function scanInbox(path: string, stored: Cursor, options: ScanOptions = {}): InboxScan {
  const io = options.io ?? nodeInboxIo
  const maxBytes = options.maxBytes ?? READ_WINDOW_BYTES
  const restart = (reset: FileIdentity | null): InboxScan => ({
    fresh: [],
    reset,
    marks: null,
    range: null,
    oversized: [],
  })

  const stat = io.stat(path)
  if (!stat) {
    // The next file is a new one, so the old marks must not hide its mail.
    const used = highestCount(stored) > 0 || stored.pos !== undefined
    return restart(used ? NO_FILE : null)
  }

  const replaced =
    stored.pos !== undefined &&
    (isBelowMarks(stat.size, stored.pos) ||
      !isPositionValid(path, stored.pos.skipFrom ?? stored.pos.scanEnd, stored.pos, io))
  const cursor: Cursor = replaced ? { seen: 0, woken: 0, read: 0 } : stored
  const { pos } = cursor
  const resume = pos && isScanUsable(cursor, pos) ? pos : undefined
  const before = resume?.scanCount ?? 0
  const slice = readForward(path, resume?.scanEnd ?? 0, {
    io,
    // The position check can read one byte, which is part of the limit.
    maxBytes: maxBytes - 1,
    ...(resume?.skipFrom === undefined ? {} : { skipFrom: resume.skipFrom }),
  })
  const { identity } = slice
  if (!identity || identity.ino !== stat.ino) {
    // The file changed during this step. The next beat sees the new one.
    return restart(null)
  }

  const count = before + slice.items.length
  const lineEnd = slice.skipFrom ?? slice.end
  const from = { start: resume?.skipFrom ?? resume?.scanEnd ?? 0, count: before, lineEnd }
  // The count at a position is exact, so it also corrects a stored count that
  // is too high. That can only cause a repeat for an old reader, never a skip.
  const seen = countAt(pos?.seenEnd, slice, from) ?? cursor.seen
  const read = countAt(pos?.readEnd, slice, from) ?? cursor.read
  const { woken } = cursor
  // Older code counted a valid last line before it had its `\n`.
  const partial = !slice.more && lineEnd < slice.size ? 1 : 0
  const tooHigh = !slice.more && Math.max(seen, woken, read) > count + partial
  const pastWoken = pos?.wokenEnd !== undefined && lineEnd >= pos.wokenEnd && woken > count
  if (tooHigh || pastWoken) {
    // The counts are higher than this file allows, so they are not for it.
    return restart(identity)
  }

  const fresh = slice.items.slice(Math.max(0, woken - before))
  const wokenEnd = endAt(woken, slice, from)
  const moved =
    !pos ||
    pos.dev !== identity.dev ||
    pos.scanEnd !== slice.end ||
    pos.scanCount !== count ||
    pos.skipFrom !== slice.skipFrom ||
    seen !== cursor.seen ||
    read !== cursor.read
  const marks: CursorMarks = {
    identity,
    seen,
    woken,
    read,
    ...(wokenEnd === undefined ? {} : { wokenEnd }),
    scan: {
      end: slice.end,
      count,
      ...(slice.skipFrom === undefined ? {} : { skipFrom: slice.skipFrom }),
    },
    countAt: (end) => countAt(end, slice, from),
  }
  return {
    fresh,
    reset: replaced ? identity : null,
    marks: moved ? marks : null,
    range: {
      start: resume?.scanEnd ?? 0,
      startCount: before,
      end: slice.end,
      count,
      lineEnd,
      size: slice.size,
    },
    oversized: slice.oversized.filter((line) => line.complete),
  }
}

/**
 * The marks to store when no scanned mail needs a wake any more: the marks of
 * the scan, with `woken` at its end. `woken` is the stored count.
 */
export function settledMarks(scan: InboxScan, woken: number): CursorMarks | null {
  const { range, marks } = scan
  if (!range || range.count <= woken) return marks
  return { ...marks, woken: range.count, wokenEnd: range.lineEnd }
}
