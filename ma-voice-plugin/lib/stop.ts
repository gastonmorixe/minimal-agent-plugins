/**
 * The stop rule for one spoken sentence. It reads each partial text and the
 * final text. The caller gives the time.
 *
 * @module lib/stop
 */

import { phraseAt, phraseAtEnd, type SpokenWord, spokenWords, type VoiceWords } from "./words.ts"

/** The time that a stop word must stay the last word (rule B). */
export const LAST_WORD_WAIT_MS = 250

/** The rule that caused a stop. `named`: the agent name came while work ran or waited (`lib/hold`). */
export type StopRule = "first-word" | "last-word" | "full-sentence" | "named"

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

/** The position after all the phrases that follow each other from `at`. */
export function skip(words: readonly SpokenWord[], phrases: readonly string[], at: number): number {
  let end = at
  for (let n = 1; n > 0; end += n) n = phraseAt(words, phrases, end)
  return end
}

/** The result of {@link skip} for each position. One pass from the end, so a long text stays fast. */
function skipEnds(words: readonly SpokenWord[], phrases: readonly string[]): number[] {
  const ends = [...words.keys(), words.length]
  for (let at = words.length - 1; at >= 0; at--) {
    ends[at] = ends[at + phraseAt(words, phrases, at)] ?? at
  }
  return ends
}

/** What a stop word at `at` does. */
interface StopWord {
  readonly anywhere: boolean
  /** Only names, polite words, `tail` words and `fullSentence` words follow it. */
  readonly toEnd: boolean
  /** A `dont` phrase follows it: "wait, don't click that". */
  readonly beforeDont: boolean
}

/** Read the stop word at each position, or undefined where there is none. */
function stopWords(
  words: readonly SpokenWord[],
  { names, words: lists }: VoiceSetup,
): Array<StopWord | undefined> {
  const known = [...names, ...lists.polite, ...lists.tail, ...lists.fullSentence]
  const ends = skipEnds(words, known)
  return words.map((_, at) => {
    const anywhere = phraseAt(words, lists.anywhere, at)
    const length = anywhere || phraseAt(words, lists.fullSentence, at)
    if (length === 0) return undefined
    const end = ends[at + length] ?? words.length
    return {
      anywhere: anywhere > 0,
      toEnd: end === words.length,
      beforeDont: phraseAt(words, lists.dont, end) > 0,
    }
  })
}

/**
 * The stop rule of one part. It skips names and polite words. Then a stop word
 * that comes first counts, also in a partial text. A `fullSentence` word counts
 * only before a `dont` phrase, or when the final part has no other words.
 */
function partRule(part: string, final: boolean, setup: VoiceSetup): StopRule | undefined {
  const words = spokenWords(part)
  const stops = stopWords(words, setup)
  const skipped = [...setup.names, ...setup.words.polite]
  const seen = new Set<number>()
  const starts = words.flatMap((_, i) => {
    const name = phraseAt(words, setup.names, i)
    return name > 0 ? [i + name] : []
  })
  for (const start of [0, ...starts]) {
    // "no" is a polite word, and "no sigas" is a stop phrase. So look before each skip.
    // From a position that an earlier start read, the result is the same.
    for (let at = start, length = 1; length > 0 && !seen.has(at); at += length) {
      seen.add(at)
      const stop = stops[at]
      if (stop?.anywhere || stop?.beforeDont) return "first-word"
      if (final && stop?.toEnd) return "full-sentence"
      length = phraseAt(words, skipped, at)
    }
  }
  return undefined
}

/**
 * True when a final text has a stop word at its end or before a `dont` phrase.
 * After a `dont` phrase, a stop word does not count.
 */
function finalStop(text: string, setup: VoiceSetup): boolean {
  const words = spokenWords(text)
  return stopWords(words, setup).some((stop, at) => {
    const counts = stop?.toEnd || stop?.beforeDont
    return counts && phraseAtEnd(words.slice(0, at), setup.words.dont) === 0
  })
}

/** True when a partial text ends with an `anywhere` word that has no `dont` phrase before it. */
function endsWithStop(text: string, { words: lists }: VoiceSetup): boolean {
  const words = spokenWords(text)
  const last = phraseAtEnd(words, lists.anywhere)
  return last > 0 && phraseAtEnd(words.slice(0, -last), lists.dont) === 0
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
  const { lastWord: before, ...rest } = sentence
  const next: Sentence = { ...rest, ended: heard.final }
  if (sentence.stopped) return { sentence: next }

  for (const part of heard.text.split(PART_END)) {
    const rule = partRule(part, heard.final, setup)
    if (rule !== undefined) return stopped(next, rule)
  }
  if (heard.final) {
    return finalStop(heard.text, setup) ? stopped(next, "last-word") : { sentence: next }
  }
  if (!endsWithStop(heard.text, setup)) return { sentence: next }

  // A repeated partial has the same number of words, so the wait continues.
  const count = spokenWords(heard.text).length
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
