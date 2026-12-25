/**
 * The words of the voice rules, and the functions that compare spoken words.
 *
 * @module lib/words
 */

import data from "../words.json" with { type: "json" }

/** The words of one language. `words.json` holds them. */
export interface VoiceWords {
  /** Stop words that act on a partial text, as the first or the last word. */
  readonly anywhere: readonly string[]
  /**
   * Stop words that act in the final text, as a full part or as the last word.
   * They also act directly before a `dont` phrase.
   */
  readonly fullSentence: readonly string[]
  /** Words that can come before or after a stop word. */
  readonly polite: readonly string[]
  /** Words that can come after a stop word at the end: "stop it now", "para un momento". */
  readonly tail: readonly string[]
  /** Directly before a stop word, they cancel it: "don't stop". After "wait", they are a stop. */
  readonly dont: readonly string[]
  /** They end a hold, after the agent name. Polite words other than "no" can be around them. */
  readonly goOn: readonly string[]
}

/** The language of a voice session. */
export type Language = keyof typeof data

/** The words of each language. */
export const WORDS: Readonly<Record<Language, VoiceWords>> = data

/** One word of a text. */
export interface SpokenWord {
  /** Lower case, with no accents. */
  readonly word: string
  /** The offset after the word in the text. */
  readonly end: number
}

/** A word can hold an apostrophe or a hyphen, so `non-stop` is not `stop`. */
const WORD = /[\p{L}\p{N}\p{M}]+(?:['\u2019-][\p{L}\p{N}\p{M}]+)*/gu

/** The words of a text, with no punctuation. */
export function spokenWords(text: string): SpokenWord[] {
  return Array.from(text.matchAll(WORD), (m) => ({
    word: m[0].normalize("NFD").replace(/\p{M}/gu, "").replaceAll("\u2019", "'").toLowerCase(),
    end: m.index + m[0].length,
  }))
}

/**
 * The number of words that a phrase has at one position of a text. It is 0
 * when no phrase agrees. The longest phrase wins.
 */
export function phraseAt(
  words: readonly SpokenWord[],
  phrases: readonly string[],
  start: number,
): number {
  let longest = 0
  for (const phrase of phrases) {
    const parts = spokenWords(phrase)
    if (parts.length > longest && parts.every((p, i) => words[start + i]?.word === p.word)) {
      longest = parts.length
    }
  }
  return longest
}

/** The number of words that a phrase has at the end of a text, or 0. */
export function phraseAtEnd(words: readonly SpokenWord[], phrases: readonly string[]): number {
  const longest = Math.max(0, ...phrases.map((phrase) => spokenWords(phrase).length))
  for (let start = Math.max(0, words.length - longest); start < words.length; start++) {
    const length = phraseAt(words, phrases, start)
    if (length > 0 && start + length === words.length) return length
  }
  return 0
}
