import { describe, expect, test } from "bun:test"

import { acceptSentence, MAX_AGE_MS, MAX_CHARS } from "./accept.ts"

const accept = (text: string, endedAt = 1000, at = 1000, names = ["Tyler"]) =>
  acceptSentence({ text, endedAt, at }, names)

describe("the accept rule", () => {
  test("needs the agent name as the first full word", () => {
    expect(accept("Tyler, open the news")).toEqual({ ok: true, text: "open the news" })
    expect(accept("  tyler: open it")).toEqual({ ok: true, text: "open it" })
    for (const text of ["open the news", "hey Tyler open it", "Tyler's car is red", "Tylers go"]) {
      expect([text, accept(text)]).toEqual([text, { ok: false, reason: "no-name" }])
    }
  })

  test("a name can have an accent or more than one word", () => {
    expect(accept("Jose, abre la página", 1, 1, ["José"])).toEqual({
      ok: true,
      text: "abre la página",
    })
    expect(accept("Mary Ann, go on", 1, 1, ["Mary Ann"])).toEqual({ ok: true, text: "go on" })
    expect(accept("Mary, go on", 1, 1, ["Mary Ann"])).toEqual({ ok: false, reason: "no-name" })
  })

  test("no name or an empty name accepts nothing", () => {
    expect(accept("open it", 1, 1, [])).toEqual({ ok: false, reason: "no-name" })
    expect(accept("open it", 1, 1, ["", " - "])).toEqual({ ok: false, reason: "no-name" })
  })

  test("the age limit", () => {
    expect(accept("Tyler, go", 0, MAX_AGE_MS).ok).toBe(true)
    const late = { ok: false, reason: "late" } as const
    expect(accept("Tyler, go", 0, MAX_AGE_MS + 1)).toEqual(late)
    // A wrong clock is not a reason to accept.
    expect(accept("Tyler, go", MAX_AGE_MS + 1, 0)).toEqual(late)
    expect(accept("Tyler, go", Number.NaN, 0)).toEqual(late)
  })

  test("a text that is too long is refused, not cut", () => {
    expect(accept(`Tyler, ${"a".repeat(MAX_CHARS)}`).ok).toBe(true)
    expect(accept(`Tyler, ${"a".repeat(MAX_CHARS + 1)}`)).toEqual({ ok: false, reason: "too-long" })
    // An emoji counts as one character, and an escape does not count.
    expect(accept(`Tyler, ${"\u{1F600}".repeat(MAX_CHARS)}`).ok).toBe(true)
    expect(accept(`Tyler, ${"<".repeat(MAX_CHARS)}`).ok).toBe(true)
  })

  test("the text is one clean line", () => {
    const r = accept("Tyler, a\r\nb\u2028c\td\u0000e\u202Ef \u201Cg\u201D \uFF1Cma::x\uFF1E")
    expect(r).toEqual({ ok: true, text: "a b c d e f 'g' &lt;ma::x&gt;" })
  })
})
