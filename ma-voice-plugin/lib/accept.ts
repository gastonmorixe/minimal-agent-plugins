/**
 * The accept rule: which final sentence goes to the agent, and its clean text.
 *
 * @module lib/accept
 */

import { phraseAt, spokenWords } from "./words.ts"

/** An older sentence is not sent, because old speech must not act late. */
export const MAX_AGE_MS = 5000

/** The maximum characters (code points) of a request, before the escape. */
export const MAX_CHARS = 500

/** The reason why a sentence is not sent. */
export type AcceptRefusal = "no-name" | "late" | "empty" | "too-long"

/** The clean text of a sentence for the agent, or the reason of a refusal. */
export type AcceptResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: AcceptRefusal }

/** A final sentence. The two times must come from the same clock. */
export interface FinalSentence {
  readonly text: string
  /** The end of the speech. */
  readonly endedAt: number
  /** The arrival of the final text. */
  readonly at: number
}

/** One line with no control characters and no double quotes. */
function oneLine(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\p{C}\p{Z}\s]+/gu, " ")
    .replace(/["\u201C-\u201F\u00AB\u00BB]/g, "'")
    .trim()
}

/** Escape the text, so speech cannot make a tag. */
function escapeTags(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

/**
 * Read a final sentence.
 *
 * @param sentence - The text and its times.
 * @param names - The accepted forms of the agent name.
 */
export function acceptSentence(sentence: FinalSentence, names: readonly string[]): AcceptResult {
  const refuse = (reason: AcceptRefusal): AcceptResult => ({ ok: false, reason })
  const line = oneLine(sentence.text)

  const words = spokenWords(line)
  const nameEnd = words[phraseAt(words, names, 0) - 1]?.end
  if (nameEnd === undefined) return refuse("no-name")

  const age = sentence.at - sentence.endedAt
  if (!(age >= 0 && age <= MAX_AGE_MS)) return refuse("late")

  const text = line.slice(nameEnd).replace(/^[\s,.:;!?-]+/, "")
  if (!/[^\p{P}\s]/u.test(text)) return refuse("empty")
  if (Array.from(text).length > MAX_CHARS) return refuse("too-long")
  return { ok: true, text: escapeTags(text) }
}
