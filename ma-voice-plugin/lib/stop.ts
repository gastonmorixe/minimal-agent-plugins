/**
 * The stop rule for one spoken sentence. It reads each partial text and the
 * final text. The caller gives the time.
 *
 * @module lib/stop
 */

import { phraseAt, phraseAtEnd, spokenWords, type VoiceWords } from "./words.ts"

/** The time that a stop word must stay the last word (rule B). */
export const LAST_WORD_WAIT_MS = 250

/** The rule that caused a stop. */
export type StopRule = "first-word" | "last-word" | "full-sentence"

/** The names and the words of the voice session. */
export interface VoiceSetup {
  /** The accepted forms of the agent name, for example `Tyler` and `Taylor`. */
  readonly names: readonly string[]
  readonly words: VoiceWords
}

/** A stop word that is the last word and waits for {@link LAST_WORD_WAIT_MS}. */
interface LastWord {
  /** The number of words in the text. A different number is a new word. */
  readonly count: number
  readonly since: number
}

/** The state of one sentence. */
export interface Sentence {
  readonly id: number
  /** The sentence caused its one stop. */
  readonly stopped: boolean
  /** The final text came. */
  readonly ended: boolean
  readonly lastWord?: LastWord
}

/** A partial or a final text of a sentence. */
export interface HeardText {
  readonly text: string
  readonly final: boolean
  /** The arrival time in ms. */
  readonly at: number
}

/** The new state of a sentence, and the rule when it causes a stop now. */
export interface StopResult {
  readonly sentence: Sentence
  readonly rule?: StopRule
}

/** The end of a part of a sentence. A stop word can come first in each part. */
const PART_END = /[.,;:!?¡¿…]/

/**
 * The stop rule of one part. It skips names and polite words. Then a stop word
 * that comes first counts, also in a partial text. A `fullSentence` word counts
 * only in the final text, when the part has no other words.
 */
function partRule(part: string, final: boolean, setup: VoiceSetup): StopRule | undefined {
  const words = spokenWords(part)
  const skipped = [...setup.names, ...setup.words.polite]
  const starts = words.flatMap((_, i) => {
    const name = phraseAt(words, setup.names, i)
    return name > 0 ? [i + name] : []
  })
  for (const start of [0, ...starts]) {
    let at = start
    for (let n = phraseAt(words, skipped, at); n > 0; n = phraseAt(words, skipped, at)) at += n
    if (phraseAt(words, setup.words.anywhere, at) > 0) return "first-word"
    if (!final || phraseAt(words, setup.words.fullSentence, at) === 0) continue
    const known = [...skipped, ...setup.words.fullSentence]
    for (let n = phraseAt(words, known, at); n > 0; n = phraseAt(words, known, at)) at += n
    if (at === words.length) return "full-sentence"
  }
  return undefined
}

/** True when the text ends with a stop word. In the final text, `tail` words can follow it. */
function endsWithStop(text: string, final: boolean, { names, words }: VoiceSetup): boolean {
  let rest = spokenWords(text)
  const tail = final ? [...names, ...words.polite, ...words.tail] : []
  for (let n = phraseAtEnd(rest, tail); n > 0; n = phraseAtEnd(rest, tail)) rest = rest.slice(0, -n)
  const stops = final ? [...words.anywhere, ...words.fullSentence] : words.anywhere
  const last = phraseAtEnd(rest, stops)
  return last > 0 && phraseAtEnd(rest.slice(0, -last), words.dont) === 0
}

/** Stop the sentence. It cannot stop again. */
function stopped(sentence: Sentence, rule: StopRule): StopResult {
  return { sentence: { id: sentence.id, ended: sentence.ended, stopped: true }, rule }
}

/**
 * Read a new text of a sentence.
 *
 * @param sentence - The state of the sentence.
 * @param heard - The full text of the sentence at this time.
 * @param setup - The names and the words.
 */
export function hearSentence(sentence: Sentence, heard: HeardText, setup: VoiceSetup): StopResult {
  const next: Sentence = { id: sentence.id, stopped: sentence.stopped, ended: heard.final }
  if (sentence.stopped) return { sentence: next }

  for (const part of heard.text.split(PART_END)) {
    const rule = partRule(part, heard.final, setup)
    if (rule !== undefined) return stopped(next, rule)
  }
  if (!endsWithStop(heard.text, heard.final, setup)) return { sentence: next }
  if (heard.final) return stopped(next, "last-word")

  // A repeated partial has the same number of words, so the wait continues.
  const count = spokenWords(heard.text).length
  const before = sentence.lastWord
  const since = before?.count === count ? before.since : heard.at
  return { sentence: { ...next, lastWord: { count, since } } }
}

/** The time when the last word of the sentence becomes a stop, if one waits. */
export function lastWordDue(sentence: Sentence): number | undefined {
  return sentence.lastWord && sentence.lastWord.since + LAST_WORD_WAIT_MS
}

/** Stop the sentence when its last word waited long enough (rule B). */
export function tickSentence(sentence: Sentence, at: number): StopResult {
  const due = lastWordDue(sentence)
  if (due === undefined || at < due) return { sentence }
  return stopped(sentence, "last-word")
}
