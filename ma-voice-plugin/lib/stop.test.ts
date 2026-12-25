import { describe, expect, test } from "bun:test"

import { hearSentence, tickSentence } from "./stop.ts"
import { type Language, WORDS } from "./words.ts"

const NAMES = ["Tyler", "Taylor"]

/** Say a sentence with `size` words in each `gap` ms, then its final text. Gives the rule, or `none`. */
function say(language: Language, text: string, gap?: number, size = 1): string {
  const setup = { names: NAMES, words: WORDS[language] }
  let sentence = { id: 1, stopped: false, ended: false }
  const words = gap === undefined ? [] : text.split(" ")
  for (let i = 1; i <= Math.ceil(words.length / size); i++) {
    const at = i * (gap ?? 0)
    const due = tickSentence(sentence, at)
    if (due.rule) return due.rule
    // Partial texts have no punctuation here: the recognizer can leave it out.
    const partial = words
      .slice(0, i * size)
      .join(" ")
      .replace(/[.,;:!?¡¿…]/g, "")
    const r = hearSentence(due.sentence, { text: partial, final: false, at }, setup)
    if (r.rule) return r.rule
    sentence = r.sentence
  }
  return hearSentence(sentence, { text, final: true, at: 1e6 }, setup).rule ?? "none"
}

describe("a stop in any part of a sentence", () => {
  const STOPS: Array<[Language, string]> = [
    ["en", "Click that. Stop it."],
    ["en", "no, stop it"],
    ["en", "click that, stop please"],
    ["en", "please cancel that"],
    ["en", "Tyler, open Safari. Stop. Do not open it."],
    ["en", "Tyler, please stop it"],
    ["en", "okay hey Tyler please stop that now"],
    ["en", "and Tyler stop that"],
    ["en", "open it… stop that"],
    ["en", "Wait a minute."],
    ["en", "don't click that stop"],
    ["en", "Don't. Stop."],
    ["en", "don't stop, no, stop"],
    ["en", "Tyler, open it. Hold on, please."],
    ["es", "por favor detente ya"],
    ["es", "Tyler, abre la página. Alto. No la abras."],
    ["es", "para para"],
    ["es", "Para, para, para"],
    ["es", "no, para"],
    ["es", "Oye Tyler, para"],
    ["es", "Para, por favor"],
    ["es", "Tyler, haz clic en eso. Para."],
    ["es", "Tyler, para ya por favor"],
    ["es", "espera un momento"],
    ["es", "detén eso"],
    ["es", "detenlo ahora"],
    ["es", "Cancélalo todo"],
    ["es", "párate ahí"],
    ["en", "I said stop it"],
    ["en", "yes stop it"],
    ["en", "click that stop please"],
    ["en", "you need to stop now"],
    ["en", "Tyler please just stop it"],
    ["en", "Tyler I said stop it now"],
    ["en", "click that wait"],
    ["en", "click that hold on"],
    ["es", "haz clic en eso para"],
    ["es", "Tyler, haz clic en eso para"],
    ["es", "vale para"],
    ["es", "pues para"],
    ["es", "para ahora mismo"],
    ["es", "Tyler, páralo"],
    ["es", "Tyler, páralo ya"],
    ["es", "bueno espérate"],
  ]
  for (const [language, text] of STOPS) {
    test(text, () => {
      for (const gap of [undefined, 150, 200, 250, 300]) {
        for (const size of [1, 3]) {
          expect([gap, size, say(language, text, gap, size)]).not.toEqual([gap, size, "none"])
        }
      }
    })
  }
})

test("never a stop, also with a slow speaker", () => {
  const others: Array<[Language, string]> = [
    ["es", "un vuelo para Madrid"],
    ["es", "Tyler, para Madrid"],
    ["en", "don't stop it"],
    ["en", "do not cancel that"],
    ["en", "Tyler, please don't stop it now"],
  ]
  for (const [language, text] of others) {
    for (const gap of [undefined, 150, 200, 250, 300, 900]) {
      for (const size of [1, 3]) {
        expect([text, gap, size, say(language, text, gap, size)]).toEqual([text, gap, size, "none"])
      }
    }
  }
})

describe("not a stop", () => {
  const OTHERS: Array<[Language, string]> = [
    ["en", "the bus stop, is near"],
    ["en", "the bus stop is near"],
    ["en", "wait for the page"],
    ["en", "Tyler, open the news"],
    ["en", "pause the video"],
    ["en", "don't stop"],
    ["en", "Tyler, please don\u2019t stop"],
    ["en", "do not stop"],
    ["en", "no, don't cancel"],
    ["es", "no pares"],
    ["es", "Tyler, no pares"],
    ["es", "un vuelo, para Madrid"],
    ["es", "un vuelo para Madrid"],
    ["es", "Tyler, para Madrid"],
    ["es", "espera a la página"],
  ]
  for (const [language, text] of OTHERS) {
    test(text, () => {
      for (const gap of [undefined, 150, 200]) {
        expect([gap, say(language, text, gap)]).toEqual([gap, "none"])
      }
    })
  }

  test("a full-sentence word in a partial", () => {
    const setup = { names: NAMES, words: WORDS.es }
    const heard = { text: "Tyler, para", final: false, at: 1 }
    expect(hearSentence({ id: 1, stopped: false, ended: false }, heard, setup).rule).toBeUndefined()
  })
})
