/**
 * Cleans text that is not trusted, before it goes into a terminal sequence.
 *
 * The session title comes from a model. Without this step it could close the
 * sequence and start a different one, for example a clipboard write.
 *
 * @module lib/text
 */

const ELLIPSIS = "\u2026"
const ELLIPSIS_BYTES = 3

/**
 * All terminal controls, in the order of the alternatives:
 *
 * 1. An OSC string. It ends at BEL, ST, CAN or SUB.
 * 2. A DCS, SOS, PM or APC string. BEL does not end it.
 * 3. A CSI sequence, with the C0 controls that a terminal executes inside it.
 * 4. Another escape sequence, or an ESC alone.
 * 5. A line break or a tab.
 * 6. Another C0 control, DEL or a C1 control.
 *
 * An ESC or a C1 control also ends a string, and then starts its own match.
 * A string with no end goes up to the end of the text.
 */
const CONTROLS = new RegExp(
  [
    "(?:\\x1b\\]|\\x9d)[^\\x07\\x18\\x1a\\x1b\\x80-\\x9f]*[\\x07\\x18\\x1a\\x9c]?",
    "(?:\\x1b[PX^_]|[\\x90\\x98\\x9e\\x9f])[^\\x18\\x1a\\x1b\\x80-\\x9f]*[\\x18\\x1a\\x9c]?",
    "(?:\\x1b\\[|\\x9b)[\\x00-\\x17\\x19\\x1c-\\x3f\\x7f]*[\\x18\\x1a\\x40-\\x7e]?",
    "\\x1b[\\x20-\\x2f]*[\\x30-\\x7e]?",
    "[\\t\\n\\r]",
    "[\\x00-\\x1f\\x7f-\\x9f]",
  ].join("|"),
  "g",
)

/** A control that separates words: a line break or tab alone, or a break in a CSI. */
const BREAKS = /^(?:[\t\n\r]$|(?:\x1b\[|\x9b)[^\n\r]*[\n\r])/

/**
 * Invisible and direction characters. U+200C and U+200D stay, because emoji
 * and some scripts need them.
 */
const INVISIBLE =
  /[\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" })

/**
 * Make one clean line: no escape sequence, no control, direction or invisible
 * character, no lone surrogate, and one space between words.
 */
export function cleanLine(text: string): string {
  return (
    text
      // First, so that a removed sequence cannot join two halves of a pair.
      .toWellFormed()
      .replace(CONTROLS, (match) => (BREAKS.test(match) ? " " : ""))
      .replace(/[\u2028\u2029]/g, " ")
      .replace(INVISIBLE, "")
      .replace(/\s+/g, " ")
      .trim()
  )
}

/** Add full grapheme clusters while the total size is at most `limit`. */
function takeClusters(text: string, limit: number, sizeOf: (cluster: string) => number): string {
  let out = ""
  let used = 0
  for (const { segment } of graphemes.segment(text)) {
    used += sizeOf(segment)
    if (used > limit) break
    out += segment
  }
  return out.trimEnd()
}

/** The size of the text in UTF-8 bytes. */
export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8")
}

/** The width of the text in terminal cells. */
export function cellWidth(text: string): number {
  return Bun.stringWidth(text)
}

/** Cut a clean line to `max` UTF-8 bytes, with an ellipsis if text is lost. */
export function cutBytes(text: string, max: number): string {
  if (byteLength(text) <= max) return text
  return takeClusters(text, max - ELLIPSIS_BYTES, byteLength) + ELLIPSIS
}

/** Cut a clean line to `max` cells, with an ellipsis if text is lost. */
export function cutCells(text: string, max: number): string {
  if (cellWidth(text) <= max) return text
  return takeClusters(text, max - 1, cellWidth) + ELLIPSIS
}
