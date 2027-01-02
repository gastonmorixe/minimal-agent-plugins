/**
 * Recipient-owned cursors: per-session high-water marks into my own inbox.
 * Pure shape + a thin atomic read/write shell. Only the inbox owner touches
 * its cursor, so there's never write contention.
 *
 * Three independent marks, all counted in ENVELOPES (not bytes), so they stay
 * valid even if a torn line is later completed:
 *
 *   - `seen`  — lines already rendered to the model by the turn attachment.
 *   - `woken` — lines the heartbeat already injected a wake nudge for.
 *   - `read`  — lines the `Inbox` tool last reported (manual marker).
 *
 * Separating them lets passive content delivery (`seen`), active wake
 * (`woken`), and manual review (`read`) advance independently without one
 * starving another.
 *
 * The optional `pos` object has byte positions, so that a reader does not read
 * the whole file. An older version ignores it on read and drops it on write.
 * The heartbeat then finds the positions again from the counts.
 *
 * @module lib/cursors
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

import type { FileIdentity } from "./inbox-reader.ts"

/** Byte positions in the inbox file that `dev` and `ino` name. */
export interface CursorPositions {
  readonly v: 1
  readonly dev: string
  readonly ino: string
  /**
   * The beat indexed the file up to this byte, and `scanCount` valid envelopes
   * are before it. Inside a line while `skipFrom` is set.
   */
  readonly scanEnd: number
  readonly scanCount: number
  /** The start of a line that is too long and that the beat skips. */
  readonly skipFrom?: number
  /** All mail before this byte was shown or summarized, used for a wake, or returned as read. */
  readonly seenEnd?: number
  readonly wokenEnd?: number
  readonly readEnd?: number
}

/** Per-recipient cursor state. */
export interface Cursor {
  readonly seen: number
  readonly woken: number
  readonly read: number
  /** Byte positions. Absent in an old file. */
  readonly pos?: CursorPositions
}

/** What a writer moves. Each writer gives only its own fields. */
export interface CursorMarks {
  readonly seen?: number
  readonly woken?: number
  readonly read?: number
  /** The file that the marks are for. Necessary for the first position. */
  readonly identity?: FileIdentity
  readonly seenEnd?: number
  readonly wokenEnd?: number
  readonly readEnd?: number
  /** Only the heartbeat gives it. It replaces the stored scan state. */
  readonly scan?: { readonly end: number; readonly count: number; readonly skipFrom?: number }
  /**
   * The heartbeat or inbox tool gives the exact count before a position,
   * or undefined for a position it did not count. It corrects
   * `seen` and `read` at their stored positions, also to a lower number.
   */
  readonly countAt?: (end: number) => number | undefined
}

/** The zero cursor (a fresh inbox, nothing consumed). */
export const ZERO_CURSOR: Cursor = { seen: 0, woken: 0, read: 0 }

const END_KEYS = ["seenEnd", "wokenEnd", "readEnd"] as const

type Ends = { [K in (typeof END_KEYS)[number]]?: number }

function isPosition(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) >= 0
}

/** Coerce `pos`. Undefined when the identity or the scan state is bad. */
function coercePositions(o: unknown): CursorPositions | undefined {
  if (o === null || typeof o !== "object") return undefined
  const r = o as Record<string, unknown>
  const { dev, ino, scanEnd, scanCount, skipFrom } = r
  if (r.v !== 1 || typeof dev !== "string" || typeof ino !== "string" || !dev || !ino) {
    return undefined
  }
  if (!isPosition(scanEnd) || !isPosition(scanCount) || scanCount > scanEnd) return undefined
  if (skipFrom !== undefined && (!isPosition(skipFrom) || skipFrom >= scanEnd)) return undefined
  const ends: Ends = {}
  for (const key of END_KEYS) {
    const end = r[key]
    if (isPosition(end)) ends[key] = end
  }
  return {
    v: 1,
    dev,
    ino,
    scanEnd,
    scanCount,
    ...(skipFrom === undefined ? {} : { skipFrom }),
    ...ends,
  }
}

/** Coerce an unknown parsed object into a {@link Cursor}, clamping to ≥0 ints. */
export function coerceCursor(o: unknown): Cursor {
  if (o === null || typeof o !== "object") return ZERO_CURSOR
  const r = o as Record<string, unknown>
  const n = (v: unknown): number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0
  const pos = coercePositions(r.pos)
  return { seen: n(r.seen), woken: n(r.woken), read: n(r.read), ...(pos ? { pos } : {}) }
}

/** Read a cursor file by path, defaulting to {@link ZERO_CURSOR}. */
export function readCursor(path: string): Cursor {
  if (!existsSync(path)) return ZERO_CURSOR
  try {
    return coerceCursor(JSON.parse(readFileSync(path, "utf-8")))
  } catch {
    return ZERO_CURSOR
  }
}

/** Atomically write a cursor file (temp + rename). Best-effort. */
export function writeCursor(path: string, cursor: Cursor): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(cursor)}\n`)
  renameSync(tmp, path)
}

function tryWriteCursor(path: string, cursor: Cursor): Cursor {
  try {
    writeCursor(path, cursor)
  } catch {
    // best-effort
  }
  return cursor
}

/** Merge position marks: the maximum for each end, and the new scan state. */
function mergePositions(
  cur: CursorPositions | undefined,
  marks: CursorMarks,
): CursorPositions | undefined {
  const identity = marks.identity ?? cur
  const hasMark = marks.scan !== undefined || END_KEYS.some((key) => marks[key] !== undefined)
  if (!identity || (!cur && !hasMark)) return cur
  const ends: Ends = {}
  for (const key of END_KEYS) {
    const end = Math.max(cur?.[key] ?? -1, marks[key] ?? -1)
    if (end >= 0) ends[key] = end
  }
  const skipFrom = marks.scan ? marks.scan.skipFrom : cur?.skipFrom
  return {
    v: 1,
    dev: identity.dev,
    ino: identity.ino,
    scanEnd: marks.scan?.end ?? cur?.scanEnd ?? 0,
    scanCount: marks.scan?.count ?? cur?.scanCount ?? 0,
    ...(skipFrom === undefined ? {} : { skipFrom }),
    ...ends,
  }
}

/**
 * Advance a cursor by merging the given marks with what's already on disk,
 * taking the MAX of each field, then writing atomically.
 *
 * Cursors are high-water marks that only move forward. Three actors in one
 * process touch the same file (the inbox attachment advances `seen`, the
 * heartbeat advances `woken`, the Inbox tool advances `read`). A naive
 * read-modify-write by one can clobber a sibling's just-written advance if an
 * await interleaves. Merging with `Math.max` against the current on-disk value
 * makes every advance monotonic and conflict-free: a stale writer can only
 * re-assert an older-or-equal value, never roll a sibling back. Best-effort.
 *
 * One exception: with `marks.countAt`, `seen` and `read` become the exact count
 * at their newest stored position. Another process can have moved the position
 * after the scan, and an old version can have stored a count that is too high.
 *
 * When `marks.identity` has another inode than the stored file, all marks are for
 * a different file and nothing is written. Call {@link resetCursor} first in that
 * case. Another `dev` with the same inode is the same file: the new `dev` is stored.
 */
export function advanceCursor(path: string, marks: CursorMarks): Cursor {
  const cur = readCursor(path)
  const { identity } = marks
  if (identity && cur.pos && identity.ino !== cur.pos.ino) return cur
  const pos = mergePositions(cur.pos, marks)
  const exactAt = (end: number | undefined): number | undefined =>
    end === undefined ? undefined : marks.countAt?.(end)
  return tryWriteCursor(path, {
    seen: exactAt(pos?.seenEnd) ?? Math.max(cur.seen, marks.seen ?? 0),
    woken: Math.max(cur.woken, marks.woken ?? 0),
    read: exactAt(pos?.readEnd) ?? Math.max(cur.read, marks.read ?? 0),
    ...(pos ? { pos } : {}),
  })
}

/**
 * The only way back for all marks: for a replaced or truncated file. All counts
 * and positions become 0. Best-effort.
 */
export function resetCursor(path: string, identity: FileIdentity): Cursor {
  const { dev, ino } = identity
  return tryWriteCursor(path, {
    ...ZERO_CURSOR,
    pos: { v: 1, dev, ino, scanEnd: 0, scanCount: 0, seenEnd: 0, wokenEnd: 0, readEnd: 0 },
  })
}
