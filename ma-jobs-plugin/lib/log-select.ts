/**
 * Select a bounded part of a job log or a stored result for the model
 * (PROPOSAL 8, `JobOutput`).
 *
 * The pure step {@link selectLines} picks lines: the last N, the first N, a
 * line range, or the lines that match a pattern. It stops at a byte budget
 * and keeps whole lines. The step {@link renderLines} then writes the text:
 * a clip marker line of the log (`parseClipMarker`) becomes a `job-clip`
 * sideband message, and the rest of the text goes through `neutralize`, so
 * job output cannot pose as harness text.
 *
 * @module lib/log-select
 */

import { stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"

import { byteLen, headBytes, tailBytes } from "./format.ts"
import type { ToolSideband } from "./host-types.ts"
import { clipMarker, type LogFs, parseClipMarker, realLogFs } from "./log.ts"

/** What to select. At most one of `tail`, `head` and `offset` with `limit` applies. */
export interface SelectOptions {
  /** The last N lines (after `grep`). */
  readonly tail?: number
  /** The first N lines (after `grep`). */
  readonly head?: number
  /** The zero-based first line of a range (after `grep`). */
  readonly offset?: number
  /** The most lines of a range (after `grep`). */
  readonly limit?: number
  /** Only the lines that match. */
  readonly grep?: RegExp
  /** Keep the ANSI codes. Default false: the codes go. */
  readonly raw?: boolean
  /** The byte budget of the selected text. */
  readonly maxBytes: number
}

/** The lines that {@link selectLines} picked. */
export interface Selection {
  /** The selected lines, with the ANSI codes handled. */
  readonly lines: readonly string[]
  /** All lines of the source. */
  readonly totalLines: number
  /** The lines that match `grep`. Absent without `grep`. */
  readonly matched?: number
  /** The one-based line of the source where `lines` starts. Absent with `grep`. */
  readonly firstLine?: number
  /** True when the byte budget dropped lines or cut one. */
  readonly clippedByBytes: boolean
}

/** Split text into lines. A final newline gives no empty last line. */
export function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split("\n")
  if (lines[lines.length - 1] === "") lines.pop()
  return lines
}

/**
 * Pick the lines. The default is the end of the text, as much as the byte
 * budget holds, because new output matters most. A `head` or a range keeps the
 * start and stops at the budget.
 */
export function selectLines(text: string, opts: SelectOptions): Selection {
  const all = splitLines(text)
  const totalLines = all.length
  const prep = (line: string): string => (opts.raw ? line : stripAnsi(line))

  let map: number[] | undefined
  if (opts.grep) {
    const re = opts.grep
    map = []
    for (let i = 0; i < all.length; i++) {
      re.lastIndex = 0
      if (re.test(prep(all[i] ?? ""))) map.push(i)
    }
  }
  const m = map ? map.length : totalLines
  const lineAt = (i: number): string => all[map ? (map[i] ?? 0) : i] ?? ""

  let a = 0
  let b = m
  let fromEnd = true
  if (opts.tail !== undefined) {
    a = Math.max(0, m - Math.max(0, Math.floor(opts.tail)))
  } else if (opts.head !== undefined) {
    b = Math.min(m, Math.max(0, Math.floor(opts.head)))
    fromEnd = false
  } else if (opts.offset !== undefined || opts.limit !== undefined) {
    a = Math.min(m, Math.max(0, Math.floor(opts.offset ?? 0)))
    b = opts.limit === undefined ? m : Math.min(m, a + Math.max(0, Math.floor(opts.limit)))
    fromEnd = false
  }

  const out: string[] = []
  let bytes = 0
  let clipped = false
  let start = fromEnd ? b : a
  if (fromEnd) {
    for (let i = b - 1; i >= a; i--) {
      const line = prep(lineAt(i))
      const n = byteLen(line) + 1
      if (bytes + n > opts.maxBytes) {
        clipped = true
        if (out.length === 0 && opts.maxBytes > 1) {
          out.push(tailBytes(line, opts.maxBytes - 1))
          start = i
        }
        break
      }
      out.push(line)
      bytes += n
      start = i
    }
    out.reverse()
  } else {
    for (let i = a; i < b; i++) {
      const line = prep(lineAt(i))
      const n = byteLen(line) + 1
      if (bytes + n > opts.maxBytes) {
        clipped = true
        if (out.length === 0 && opts.maxBytes > 1) out.push(headBytes(line, opts.maxBytes - 1))
        break
      }
      out.push(line)
      bytes += n
    }
  }

  const base = {
    lines: out,
    totalLines,
    clippedByBytes: clipped,
    ...(map ? { matched: m } : {}),
  }
  return map ? base : { ...base, firstLine: start + 1 }
}

/**
 * Write selected lines as text for the model. A clip marker line becomes a
 * `job-clip` message. Other text goes through `neutralize`. Without a codec
 * the marker is plain text and nothing is neutralized.
 */
export function renderLines(lines: readonly string[], sb?: ToolSideband): string {
  const parts: string[] = []
  let run: string[] = []
  const flush = (): void => {
    if (run.length === 0) return
    const text = run.join("\n")
    parts.push(sb?.ready ? sb.neutralize(text) : text)
    run = []
  }
  for (const line of lines) {
    const marker = parseClipMarker(line)
    if (!marker) {
      run.push(line)
      continue
    }
    flush()
    parts.push(clipText(marker, sb))
  }
  flush()
  return parts.join("\n")
}

/** The text of one clip marker: a `job-clip` message, or plain text. */
function clipText(marker: { bytes: number; why?: string }, sb?: ToolSideband): string {
  const plain = `(${marker.bytes} bytes clipped${marker.why ? `, ${marker.why}` : ""})`
  if (!sb?.ready) return plain
  try {
    const attrs: Record<string, string | number> = { bytes: marker.bytes }
    if (marker.why) attrs.why = marker.why
    return sb.render("job-clip", { attrs }) || plain
  } catch {
    return plain
  }
}

/**
 * Read a job log as text: the head, then the rolling tail. The tail files are
 * one run of bytes, so they join with no break. When the tail starts with a
 * clip marker line, a line break goes between the head and the marker,
 * because the head ends at a byte count, not at a line end. Returns
 * `undefined` when the head file does not exist.
 */
export function readLogText(path: string, fs: LogFs = realLogFs): string | undefined {
  const head = fs.read(path)
  if (head === undefined) return undefined
  const decoder = new TextDecoder()
  const text = decoder.decode(head)
  const tail: Uint8Array[] = []
  for (const p of [`${path}.1`, `${path}.2`]) {
    const b = fs.read(p)
    if (b && b.byteLength > 0) tail.push(b)
  }
  if (tail.length === 0) return text
  const total = tail.reduce((n, b) => n + b.byteLength, 0)
  const joined = new Uint8Array(total)
  let at = 0
  for (const b of tail) {
    joined.set(b, at)
    at += b.byteLength
  }
  const rest = decoder.decode(joined)
  const firstLine = rest.slice(0, rest.indexOf("\n") < 0 ? rest.length : rest.indexOf("\n"))
  const gap = parseClipMarker(firstLine) !== undefined && text.length > 0 && !text.endsWith("\n")
  return `${text}${gap ? "\n" : ""}${rest}`
}

/** The room that {@link fitMiddle} keeps for the clip marker. */
const MARKER_RESERVE = 96

/**
 * Fit a text to a byte budget. A text that fits stays as it is. A larger text
 * keeps its start and its end, with a clip marker between them. Everything
 * goes through `neutralize` first.
 */
export function fitMiddle(text: string, maxBytes: number, sb?: ToolSideband): string {
  const safe = sb?.ready ? sb.neutralize(text) : text
  if (byteLen(safe) <= maxBytes) return safe
  const keep = Math.max(0, maxBytes - MARKER_RESERVE)
  const head = headBytes(safe, Math.ceil(keep / 2))
  const tail = tailBytes(safe, Math.floor(keep / 2))
  const lost = Math.max(0, byteLen(safe) - byteLen(head) - byteLen(tail))
  const marker = parseClipMarker(clipMarker(lost).trim())
  return `${head}\n${marker ? clipText(marker, sb) : ""}\n${tail}`
}

/**
 * The text of the selected lines in one step: select, then render. Gives the
 * text with no header. A short form for a status glance.
 */
export function readSelected(text: string, opts: SelectOptions, sb?: ToolSideband): string {
  return renderLines(selectLines(text, opts).lines, sb)
}

/** Make job text safe for the model: `neutralize` when a codec is loaded. */
export function safeText(text: string, sb?: ToolSideband): string {
  return sb?.ready ? sb.neutralize(text) : text
}

/** A piece of a log text: bytes of output, or a clip marker line. */
interface Piece {
  readonly text: string
  /** The bytes that the piece stands for in the stream of the job. */
  readonly logical: number
}

/** Split a log text into data pieces and clip marker pieces. */
function piecesOf(text: string): Piece[] {
  const out: Piece[] = []
  let data = ""
  const lines = text.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ""
    const last = i === lines.length - 1
    const marker = parseClipMarker(line)
    if (marker) {
      if (data.length > 0) out.push({ text: data, logical: byteLen(data) })
      data = ""
      out.push({ text: last ? line : `${line}\n`, logical: marker.bytes })
      continue
    }
    data += last ? line : `${line}\n`
  }
  if (data.length > 0) out.push({ text: data, logical: byteLen(data) })
  return out
}

/** The size of the stream that a log text stands for: data bytes plus clipped bytes. */
export function streamBytes(text: string): number {
  return piecesOf(text).reduce((n, p) => n + p.logical, 0)
}

/**
 * The part of a log text after a byte cursor. The cursor counts the bytes of
 * the stream that the job wrote, so it stays right after a rotation: each
 * clip marker stands for the bytes that it clipped. A cursor inside clipped
 * bytes starts at the marker line, so the model sees the gap. A cursor at or
 * past the end gives an empty text.
 */
export function textSince(text: string, since: number): string {
  let pos = 0
  const pieces = piecesOf(text)
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i] as Piece
    if (since < pos + p.logical) {
      const isMarker = parseClipMarker(p.text.trim()) !== undefined
      const rest = pieces
        .slice(i + 1)
        .map((x) => x.text)
        .join("")
      if (isMarker) return p.text + rest
      return tailBytes(p.text, byteLen(p.text) - (since - pos)) + rest
    }
    pos += p.logical
  }
  return ""
}
