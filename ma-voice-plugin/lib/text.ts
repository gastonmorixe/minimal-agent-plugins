/**
 * The text that the model reads. The sentences are in `prompts/`.
 *
 * @module lib/text
 */

import { renderTemplate } from "../../ma-template-kit/src/index.ts"
import refusedHold from "../prompts/refused-hold.md" with { type: "text" }
import refusedListening from "../prompts/refused-listening.md" with { type: "text" }
import refusedVoice from "../prompts/refused-voice.md" with { type: "text" }
import spokenInput from "../prompts/spoken-input.tmpl.md" with { type: "text" }

import type { ToolRefusal } from "./policy.ts"

const REFUSALS: Readonly<Record<ToolRefusal, string>> = {
  hold: refusedHold,
  listening: refusedListening,
  voice: refusedVoice,
}

/**
 * Mark a request as speech.
 *
 * @param text - The clean text of `acceptSentence`: one line, escaped, no double quote.
 */
export function spokenText(text: string): string {
  return renderTemplate(spokenInput, { text })
}

/** True when a text holds a marked request. The saved queue and a retry keep only the text. */
export function isSpoken(text: string): boolean {
  return text.includes(spokenInput.slice(0, spokenInput.indexOf("%%")))
}

/** The text of a refused tool call. */
export function refusalText(reason: ToolRefusal): string {
  return REFUSALS[reason].trim()
}
