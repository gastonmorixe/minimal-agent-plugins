import { describe, expect, test } from "bun:test"

import { byteLength, cellWidth, cleanLine, cutBytes, cutCells } from "./text.ts"

/** A character that must never be in a clean line. */
const UNSAFE =
  /[\x00-\x1f\x7f-\x9f\u00ad\u061c\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|[\u{e0000}-\u{e007f}]/u

const FAMILY = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}"

describe("cleanLine", () => {
  const ROWS: [string, string, string][] = [
    ["clean text", "Fix login retry", "Fix login retry"],
    ["OSC 52 with BEL", "a\x1b]52;c;QUJD\x07b", "ab"],
    ["OSC 52 with ST", "a\x1b]52;c;QUJD\x1b\\b", "ab"],
    ["OSC with a C1 start and end", "a\u009d52;c;QUJD\u009cb", "ab"],
    ["OSC with no end", "a\x1b]2;evil title", "a"],
    ["OSC that a new escape ends", "a\x1b]2;x\x1b[31mb", "ab"],
    ["OSC that a C1 CSI ends", "a\x1b]2;x\u009b31mb", "ab"],
    ["OSC that CAN stops", "a\x1b]2;x\x18b", "ab"],
    ["DCS: BEL does not end it", "a\x1bPq\x07evil\x1b\\b", "ab"],
    ["APC, PM and SOS", "a\x1b_x\x1b\\b\x1b^y\x1b\\c\x1bXz\x1b\\d", "abcd"],
    ["a color", "\x1b[1;31mred\x1b[0m", "red"],
    ["CSI with a C1 start", "a\u009b2Jb", "ab"],
    ["CSI with no end", "a\x1b[12;", "a"],
    ["CSI with a BEL in it", "a\x1b[3\x071mb", "ab"],
    ["CSI with a line break in it", "a\x1b[3\n1mb", "a b"],
    ["a charset escape", "a\x1b(Bb", "ab"],
    ["ESC alone at the end", "a\x1b", "a"],
    ["two ESC", "a\x1b\x1b[31mb", "ab"],
    ["ST alone", "a\x1b\\b", "ab"],
    ["BEL, NUL and DEL", "a\x07\x00\x7fb", "ab"],
    ["other C1 characters", "a\u0085\u0080\u009cb", "ab"],
    ["line breaks and tabs", " a\r\nb\tc\rd\n", "a b c d"],
    ["line and paragraph separators", "a\u2028b\u2029c", "a b c"],
    ["direction characters", "abc\u202etxt.exe\u2066x\u2069\u200e\u200f\u061c", "abctxt.exex"],
    ["invisible characters", "a\u200b\u00ad\u2060\ufeff\u180eb", "ab"],
    ["tag characters", "a\u{e0041}\u{e007f}b", "ab"],
    ["a high surrogate alone", "x\ud800y", "x\ufffdy"],
    ["a low surrogate alone", "x\udc00y", "x\ufffdy"],
    ["surrogates that a sequence splits", "\ud83d\x1b[m\ude00", "\ufffd\ufffd"],
    ["wide characters", "A\u00f1o \u65e5\u672c", "A\u00f1o \u65e5\u672c"],
    ["combined emoji", `${FAMILY} ok`, `${FAMILY} ok`],
    ["only controls", "\x1b[31m\x07", ""],
    ["only spaces", " \u00a0\u3000 ", ""],
  ]
  test.each(ROWS)("%s", (_name, input, expected) => {
    expect(cleanLine(input)).toBe(expected)
  })

  test("each mix of two or three hostile parts is clean, and a second pass changes nothing", () => {
    const parts = [
      "\x1b",
      "\x1b[",
      "\x1b]",
      "\x1bP",
      "\x1b\\",
      "\u009b",
      "\u009d",
      "\u009c",
      "\u0090",
      "\x07",
      "\x18",
      "\n",
      "\t",
      "\u202e",
      "\u200b",
      "\ud83d",
      "\ude00",
      "m",
      ";",
      " ",
      "\u65e5",
    ]
    for (const a of parts) {
      for (const b of parts) {
        for (const c of parts) {
          const out = cleanLine(`x${a}${b}${c}y`)
          expect(UNSAFE.test(out)).toBe(false)
          expect(out.isWellFormed()).toBe(true)
          expect(cleanLine(out)).toBe(out)
        }
      }
    }
  })

  test("a long text with no end of a sequence is fast", () => {
    const start = performance.now()
    cleanLine("\x1b]".repeat(50_000) + "\x1b[1;".repeat(50_000) + "a".repeat(200_000))
    expect(performance.now() - start).toBeLessThan(2_000)
  })
})

describe("cutCells", () => {
  const ROWS: [string, string, number, string][] = [
    ["at the limit", "abcde", 5, "abcde"],
    ["one more", "abcdef", 5, "abcd\u2026"],
    ["a space before the cut", "abc def", 5, "abc\u2026"],
    ["wide, at the limit", "\u65e5\u672c", 4, "\u65e5\u672c"],
    ["wide, the cut is in a character", "\u65e5\u672c\u8a9e", 4, "\u65e5\u2026"],
    ["wide, full width", "\u65e5\u672c\u8a9e", 5, "\u65e5\u672c\u2026"],
    ["an emoji is never cut", `ab${FAMILY}cd`, 4, "ab\u2026"],
    ["an emoji that fits", `ab${FAMILY}cd`, 5, `ab${FAMILY}\u2026`],
    ["a flag is never cut", "a\u{1f1fa}\u{1f1f8}bc", 3, "a\u2026"],
    ["a skin tone is never cut", "a\u{1f44d}\u{1f3fd}bc", 3, "a\u2026"],
    ["a combining mark stays with its letter", "ae\u0301bcd", 3, "ae\u0301\u2026"],
  ]
  test.each(ROWS)("%s", (_name, text, max, expected) => {
    const out = cutCells(text, max)
    expect(out).toBe(expected)
    expect(cellWidth(out)).toBeLessThanOrEqual(max)
  })
})

describe("cutBytes", () => {
  const ROWS: [string, string, number, string][] = [
    ["at the limit", "abcde", 5, "abcde"],
    ["one more", "abcdef", 5, "ab\u2026"],
    ["a character of two bytes", "\u00e9\u00e9\u00e9\u00e9", 6, "\u00e9\u2026"],
    ["an emoji is never cut", `a${FAMILY}b`, 19, "a\u2026"],
  ]
  test.each(ROWS)("%s", (_name, text, max, expected) => {
    const out = cutBytes(text, max)
    expect(out).toBe(expected)
    expect(byteLength(out)).toBeLessThanOrEqual(max)
  })
})
