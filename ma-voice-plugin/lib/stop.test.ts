import { describe, expect, test } from "bun:test"

import { nextTickAt, START, step, type VoiceEvent } from "./hold.ts"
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

/** Say a sentence to the full session. Gives the types of the effects, for example `stop` or `send`. */
function tell(language: Language, text: string, running: boolean, gap?: number, size = 1): string {
  const setup = { names: NAMES, words: WORDS[language] }
  let state = step(START, { type: "on" }, setup).state
  const effects: string[] = []
  const run = (event: VoiceEvent): void => {
    const r = step(state, event, setup)
    state = r.state
    effects.push(...r.effects.map((e) => e.type))
  }
  const hear = (heard: string, final: boolean, endedAt: number, at: number): void => {
    const due = nextTickAt(state)
    if (due !== undefined && due <= at) run({ type: "tick", at: due })
    run({ type: "heard", id: 1, text: heard, final, startedAt: 0, endedAt, at })
  }
  if (running) run({ type: "turn-started", text: "a typed line" })
  const words = gap === undefined ? [] : text.split(" ")
  const steps = Math.ceil(words.length / size)
  const time = (i: number): number => i * size * (gap ?? 0)
  for (let i = 1; i <= steps; i++) {
    hear(words.slice(0, i * size).join(" "), false, time(i), time(i))
  }
  hear(text, true, time(steps), time(steps) + 700)
  return effects.join("+")
}

/** Each speed and group size of the partial texts. */
const SPEEDS = [150, 200, 250, 300].flatMap((gap) => [1, 3].map((size) => [gap, size] as const))

describe("a stop in any part of a sentence", () => {
  /** `true`: only the agent name at the start makes it a stop, while a turn runs. */
  const STOPS: Array<[Language, string, true?]> = [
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
    ["en", "Tyler I said stop right now"],
    ["en", "Tyler can you stop right now"],
    ["en", "Tyler just stop there"],
    ["en", "Tyler just stop it thanks", true],
    ["en", "Tyler can you cancel everything", true],
    ["en", "I told you Tyler to stop right there my friend", true],
    ["en", "Tyler don't click that just stop everything", true],
    ["en", "can you stop right now"],
    ["en", "just stop there"],
    ["en", "hold on a second"],
    ["en", "hold on a moment"],
    ["en", "I said wait don't click that"],
    ["es", "dije alto ahí"],
    ["es", "mejor para todo"],
    ["es", "para un momento"],
    ["es", "espera un segundo"],
    ["es", "para inmediatamente"],
    ["es", "Tyler mejor cancela todo"],
    ["es", "Tyler dije alto ahí"],
    ["en", "Tyler hold on a second"],
    ["en", "Tyler hold on a minute"],
    ["en", "Tyler hold it"],
    ["en", "Tyler wait don't click that"],
    ["en", "Tyler wait no do not click that"],
    ["en", "Tyler I said wait don't click that"],
    ["en", "wait don\u2019t click that"],
    ["es", "Tyler para todo"],
    ["es", "Tyler para un momento"],
    ["es", "Tyler para inmediatamente"],
    ["es", "Tyler párala"],
    ["es", "Tyler páralos"],
    ["es", "Tyler deténla"],
    ["es", "Tyler cancélalas"],
    ["es", "Tyler que pares"],
    ["es", "Tyler te dije que pares ya mismo", true],
    ["es", "Tyler no sigas"],
    ["es", "Tyler espera no hagas clic en eso"],
  ]
  for (const [language, text, onlyInTurn] of STOPS) {
    test(text, () => {
      for (const [gap, size] of SPEEDS) {
        expect([gap, size, tell(language, text, true, gap, size)]).toEqual([gap, size, "stop"])
      }
      if (onlyInTurn) return
      for (const gap of [undefined, 150, 200, 250, 300]) {
        for (const size of [1, 3]) {
          expect([gap, size, say(language, text, gap, size)]).not.toEqual([gap, size, "none"])
        }
      }
    })
  }
})

/** Invented ways to say stop. The first part has none of the stop rules of `words.json`. */
const OTHER_STOPS: Record<Language, string[]> = {
  en: [
    ...["wait a sec", "hold up", "don't do that", "leave it", "quit it", "no no no"],
    ...["hold on let me look", "wait let me check", "wait I need to think", "knock it off"],
    ...["hold it right there", "never mind", "stopp", "not that one", "hold your horses"],
    ...["wait for me", "wait until I say so", "stay there", "freeze", "don't touch anything"],
    ...["stop what you are doing", "you should stop", "could you please wait", "wait wait wait"],
    ...["stop clicking", "cancel the whole thing", "you need to wait", "wait stop"],
    ...["hold on don't send it", "that is wrong stop"],
  ],
  es: [
    ...["para de hacer eso", "para de una vez", "deja de hacer clic", "quieto", "espera un poco"],
    ...["espera que miro", "no hagas nada", "déjalo", "cancelar", "cancele eso", "puedes parar"],
    ...["tienes que parar", "deténgase", "pare", "no continúes", "no lo envíes", "para el proceso"],
    ...["para la descarga", "aguanta", "espera un minuto", "parad", "frena"],
    ...["ya basta", "detente ahora mismo", "quiero que pares", "para para para", "párate ahí"],
    ...["esperate un momento", "para un segundo por favor", "para eso ya"],
  ],
}

for (const language of ["en", "es"] as const) {
  test(`while a turn runs, each sentence with the name is a stop: ${language}`, () => {
    expect(OTHER_STOPS[language].length).toBe(30)
    for (const text of [...OTHER_STOPS[language], "open Safari", "para Madrid", "don't stop it"]) {
      for (const [gap, size] of SPEEDS) {
        const effect = tell(language, `Tyler ${text}`, true, gap, size)
        expect([text, gap, size, effect]).toEqual([text, gap, size, "stop"])
      }
    }
  })
}

test("while no turn runs, a request can hold a stop word", () => {
  const requests: Array<[Language, string]> = [
    ["en", "Tyler find the bus stop map"],
    ["en", "Tyler find how to cancel a subscription"],
    ["en", "Tyler what is a stop sign"],
    ["en", "Tyler show me the cancel button"],
    ["en", "Tyler open Safari"],
    ["es", "Tyler busca un edificio alto en Madrid"],
    ["es", "Tyler busca un vuelo para Madrid"],
  ]
  for (const [language, text] of requests) {
    // At 250 ms and slower, "stop" can be the last word for 250 ms (rule B).
    for (const [gap, size] of SPEEDS.filter(([gap]) => gap < 250)) {
      const effect = tell(language, text, false, gap, size)
      expect([text, gap, size, effect]).toEqual([text, gap, size, "send"])
    }
  }
})

test("wait before a dont phrase acts on the partial text", () => {
  const setup = { names: NAMES, words: WORDS.en }
  const heard = { text: "Tyler wait don't", final: false, at: 1 }
  const r = hearSentence({ id: 1, stopped: false, ended: false }, heard, setup)
  expect(r.rule).toBe("first-word")
})

test("never a stop, also with a slow speaker", () => {
  const others: Array<[Language, string]> = [
    ["es", "un vuelo para Madrid"],
    ["es", "Tyler, para Madrid"],
    ["en", "don't stop it"],
    ["en", "do not cancel that"],
    ["en", "Tyler, please don't stop it now"],
    ["en", "Tyler don't stop it because it is good"],
    ["en", "Tyler do not cancel that order"],
    ["es", "Tyler busca un vuelo para Madrid"],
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
    ["es", "un momento"],
    ["es", "Tyler, no lo hagas"],
    ["en", "Tyler, wait for the page"],
    ["en", "Tyler, abort"],
    ["en", "Tyler, pause"],
    ["en", "Tyler, halt"],
    ["en", "Tyler, enough"],
    ["en", "Tyler, hang on"],
    ["en", "Tyler, a minute"],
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

// A sound that repeats, for example a loop in a video, must not block the event loop.
describe("a long sentence with repeated words is read fast", () => {
  for (const part of ["Tyler ", "wait ", "no Tyler please ", "don't stop "]) {
    test(part.trim(), () => {
      const text = `${part.repeat(2000)}and more`
      const setup = { names: NAMES, words: WORDS.en }
      const sentence = { id: 1, stopped: false, ended: false }
      const start = performance.now()
      for (const final of [false, true]) hearSentence(sentence, { text, final, at: 1 }, setup)
      // It takes less than 100 ms. With a time that grows with the square, it takes seconds.
      expect(performance.now() - start).toBeLessThan(1000)
    }, 60_000)
  }
})
