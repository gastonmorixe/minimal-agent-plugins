/**
 * Bounded, synchronous reads of an inbox file: one step forward from a byte
 * position, or the tail. No call reads more than its `maxBytes`.
 *
 * All positions are BYTES, never string lengths. A line position is 0 or the
 * byte just after a `\n`. A last line with no `\n` is not returned.
 *
 * An absent file gives an empty slice. Bad content does not throw. An IO error
 * such as EACCES does throw, so that it cannot look like a replaced file.
 *
 * @module lib/inbox-reader
 */

import { closeSync, fstatSync, openSync, readSync } from "node:fs"

import { type Envelope, parseEnvelopeLine } from "./envelope.ts"

/**
 * Maximum bytes of one read step (8 MiB). A design choice, not a measurement.
 * A line that does not fit is malformed, and {@link readForward} skips it.
 */
export const READ_WINDOW_BYTES = 8 * 1024 * 1024

const NEWLINE = 0x0a

/**
 * Decimal strings, because an inode can be larger than a safe number. Only
 * `ino` identifies the file: `dev` can change for the same file, for example
 * after a restart of the computer.
 */
export interface FileIdentity {
  readonly dev: string
  readonly ino: string
}

/** One valid envelope and its byte range. `end` is just after its `\n`. */
export interface PositionedEnvelope {
  readonly env: Envelope
  readonly start: number
  readonly end: number
}

/** A line longer than the window. Not a valid envelope, never counted. */
export interface OversizedLine {
  readonly start: number
  /** Bytes seen so far. Exact only when `complete` is true. */
  readonly bytes: number
  readonly complete: boolean
}

/** The result of one bounded read. */
export interface InboxSlice {
  readonly items: readonly PositionedEnvelope[]
  /** Where the next forward read starts. Inside a line when `skipFrom` is set. */
  readonly end: number
  /** File size at the time of the read. */
  readonly size: number
  readonly bytesRead: number
  /** True when complete data can wait after `end`. */
  readonly more: boolean
  /** Start of the oversized line that the next read must continue to skip. */
  readonly skipFrom?: number
  /** Each step of a skip gives one entry. Only the last one is `complete`. */
  readonly oversized: readonly OversizedLine[]
  /** Null when the file is absent. */
  readonly identity: FileIdentity | null
}

/** File access, injectable so that a test can count bytes. */
export interface InboxIo {
  /** Null only when the file is absent. */
  stat(path: string): { size: number; dev: string; ino: string } | null
  /** At most `length` bytes. Shorter at the end of the file. */
  read(path: string, position: number, length: number): Uint8Array
}

/** Options of {@link readForward} and {@link readTail}. */
export interface ReadOptions {
  readonly maxBytes?: number
  readonly skipFrom?: number
  readonly io?: InboxIo
}

/** Run `fn` with an open descriptor, or return `absent` when there is no file. */
function withFile<T>(path: string, absent: T, fn: (fd: number) => T): T {
  let fd: number
  try {
    fd = openSync(path, "r")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return absent
    throw err
  }
  try {
    return fn(fd)
  } finally {
    closeSync(fd)
  }
}

/** The real file system. */
export const nodeInboxIo: InboxIo = {
  stat: (path) =>
    withFile(path, null, (fd) => {
      const st = fstatSync(fd, { bigint: true })
      return { size: Number(st.size), dev: String(st.dev), ino: String(st.ino) }
    }),
  read: (path, position, length) =>
    withFile<Uint8Array>(path, new Uint8Array(0), (fd) => {
      const buffer = Buffer.allocUnsafe(length)
      let filled = 0
      while (filled < length) {
        const n = readSync(fd, buffer, filled, length - filled, position + filled)
        if (n === 0) break
        filled += n
      }
      return buffer.subarray(0, filled)
    }),
}

/** Read as a Buffer view, with no read for an empty range. */
function readBuffer(io: InboxIo, path: string, position: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0)
  const bytes = io.read(path, position, length)
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/** Parse the complete lines of `buffer`. `base` is its position in the file. */
function parseLines(buffer: Buffer, base: number): { items: PositionedEnvelope[]; end: number } {
  const items: PositionedEnvelope[] = []
  let at = 0
  for (let nl = buffer.indexOf(NEWLINE); nl !== -1; nl = buffer.indexOf(NEWLINE, at)) {
    const env = parseEnvelopeLine(buffer.toString("utf-8", at, nl))
    if (env) items.push({ env, start: base + at, end: base + nl + 1 })
    at = nl + 1
  }
  return { items, end: base + at }
}

function emptySlice(end: number): InboxSlice {
  return { items: [], end, size: 0, bytesRead: 0, more: false, oversized: [], identity: null }
}

/**
 * One bounded step forward from `start`, which is 0, just after a `\n`, or
 * inside a skipped line. For a skipped line, give the `skipFrom` of the last
 * slice. The caller checks the position first, see {@link isPositionValid}.
 */
export function readForward(path: string, start: number, options: ReadOptions = {}): InboxSlice {
  const io = options.io ?? nodeInboxIo
  const maxBytes = options.maxBytes ?? READ_WINDOW_BYTES
  const stat = io.stat(path)
  if (!stat) return emptySlice(start)

  const { size, dev, ino } = stat
  const buffer = readBuffer(io, path, start, Math.min(maxBytes, size - start))
  const readEnd = start + buffer.length
  const common = {
    size,
    bytesRead: buffer.length,
    more: readEnd < size,
    identity: { dev, ino },
  }

  const firstNewline = buffer.indexOf(NEWLINE)
  const fillsWindow = buffer.length >= maxBytes
  const skipFrom = options.skipFrom ?? (fillsWindow && firstNewline === -1 ? start : undefined)
  if (skipFrom === undefined) return { ...common, ...parseLines(buffer, start), oversized: [] }

  if (firstNewline === -1) {
    const line: OversizedLine = { start: skipFrom, bytes: readEnd - skipFrom, complete: false }
    return { ...common, items: [], end: readEnd, skipFrom, oversized: [line] }
  }
  const next = firstNewline + 1
  const line: OversizedLine = { start: skipFrom, bytes: start + next - skipFrom, complete: true }
  return { ...common, ...parseLines(buffer.subarray(next), start + next), oversized: [line] }
}

/**
 * The last complete lines within `maxBytes`. `hasOlder` is true when bytes
 * exist before the first line.
 *
 * When the tail has no `\n`, it is inside one long incomplete line and no line
 * position is known. Then `items` is empty and `end` is 0, which moves no mark.
 */
export function readTail(
  path: string,
  options: ReadOptions = {},
): InboxSlice & { readonly hasOlder: boolean } {
  const io = options.io ?? nodeInboxIo
  const stat = io.stat(path)
  if (!stat) return { ...emptySlice(0), hasOlder: false }

  const { size, dev, ino } = stat
  const from = Math.max(0, size - (options.maxBytes ?? READ_WINDOW_BYTES))
  const buffer = readBuffer(io, path, from, size - from)
  const common = {
    size,
    bytesRead: buffer.length,
    more: false,
    oversized: [],
    identity: { dev, ino },
  }
  if (from === 0) return { ...common, ...parseLines(buffer, 0), hasOlder: false }
  const next = buffer.indexOf(NEWLINE) + 1
  if (next === 0) return { ...common, items: [], end: 0, hasOlder: true }
  return { ...common, ...parseLines(buffer.subarray(next), from + next), hasOlder: true }
}

/**
 * False when the file was replaced or truncated: other inode, size below
 * `position`, or no `\n` before it. Also false when the file is absent. Reads
 * at most one byte. For a skip, check `skipFrom`, because `end` is in a line.
 */
export function isPositionValid(
  path: string,
  position: number,
  identity: FileIdentity,
  io: InboxIo = nodeInboxIo,
): boolean {
  const stat = io.stat(path)
  if (!stat || stat.ino !== identity.ino || stat.size < position) return false
  return position === 0 || readBuffer(io, path, position - 1, 1)[0] === NEWLINE
}
