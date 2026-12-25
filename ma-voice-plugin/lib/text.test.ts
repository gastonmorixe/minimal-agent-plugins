import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, test } from "bun:test"

import { isSpoken, refusalText, spokenText } from "./text.ts"
import { WORDS } from "./words.ts"

describe("the text for the model", () => {
  test("marks a spoken request", () => {
    expect(spokenText("open the news")).toBe(
      'Voice input. The user did not type it, and the words can have errors: "open the news"',
    )
  })

  test("starts with the mark, so speech cannot run a slash command", () => {
    expect(spokenText("/compact")).toStartWith("Voice input.")
  })

  test("keeps template and replacement signs of the speech as they are", () => {
    expect(spokenText("%%text%% $& $1")).toEndWith('"%%text%% $& $1"')
  })

  test("knows its own mark, also in a longer text", () => {
    expect(isSpoken(spokenText("open the news"))).toBe(true)
    expect(isSpoken(`1. a\n2. ${spokenText("b")}`)).toBe(true)
    expect(isSpoken("open the news")).toBe(false)
    expect(isSpoken("")).toBe(false)
  })

  test("has a different refusal for each reason", () => {
    const texts = (["voice", "hold", "listening"] as const).map(refusalText)
    expect(new Set(texts).size).toBe(3)
    expect(texts[0]).toContain("must type a message")
  })
})

describe("the package", () => {
  test("the word file has no doubled word and no word in two lists", () => {
    for (const words of Object.values(WORDS)) {
      const all = [
        ...words.anywhere,
        ...words.fullSentence,
        ...words.polite,
        ...words.goOn,
        ...words.dont,
        ...words.tail,
      ]
      expect(all.length).toBeGreaterThan(0)
      expect(new Set(all).size).toBe(all.length)
    }
    expect(WORDS.es.anywhere).not.toContain("para")
  })

  test("the rules read no clock and do no I/O", () => {
    for (const name of readdirSync(import.meta.dir).filter((n) => !n.endsWith(".test.ts"))) {
      const source = readFileSync(join(import.meta.dir, name), "utf8")
      expect([
        name,
        source.match(/Date\b|performance|setTimeout|node:|Bun\.|process\.|fetch\(/g),
      ]).toEqual([name, null])
    }
  })
})
