/**
 * The state of the voice session: off, listening or hold, and who gave the
 * last request. A reducer with no clock and no timer.
 *
 * Only a typed line, or the agent name with a continue word, ends a hold.
 *
 * While work runs or waits, a sentence with the agent name is a stop, not a request.
 *
 * The turn that runs has the voice limits, not the last sentence. The caller must
 * do each point of the list "Step 3 must" in `VOICE-DESIGN.md`.
 *
 * @module lib/hold
 */

import { type AcceptRefusal, acceptSentence } from "./accept.ts"
import {
  hearSentence,
  lastWordDue,
  type Sentence,
  type StopRule,
  skip,
  tickSentence,
  type VoiceSetup,
} from "./stop.ts"
import { isSpoken, spokenText } from "./text.ts"
import { phraseAt, type SpokenWord, spokenWords } from "./words.ts"

/** The `source` of each spoken request on `prompt.inject`. */
export const VOICE_SOURCE = "voice"

/** The full state. Start with {@link startState}. */
export interface VoiceState {
  /** The microphone is on. */
  readonly hearing: boolean
  /** A voice stop is active. It can be true when the microphone is off. */
  readonly held: boolean
  /** The time of the last voice stop. */
  readonly heldAt: number
  /** A turn runs, or a request waits for its turn. Only the event `idle` makes it false. */
  readonly running: boolean
  /** The time of the last `idle`. */
  readonly idleAt: number
  /** Who gave the turn that runs. */
  readonly origin: "typed" | "voice"
  /** A spoken request was in this session. It never becomes false again. */
  readonly spoken: boolean
  readonly sentences: readonly Sentence[]
  /** The largest id that `sentences` does not hold now. An id up to it is old. */
  readonly oldId: number
}

/** Something that occurred. `at`, `startedAt` and `endedAt` are times of one clock, in ms. */
export type VoiceEvent =
  | { readonly type: "on" }
  | { readonly type: "off"; readonly at: number }
  /** He pushed Enter on a line. It ends a hold, and it does not change the origin. */
  | { readonly type: "typed"; readonly text: string }
  | { readonly type: "tick"; readonly at: number }
  | {
      readonly type: "turn-started"
      readonly text: string
      readonly source?: string
      /**
       * The host sets it only for a turn that starts from a line of its editor, typed
       * after its start. A retry, a wake, an expanded command and the saved queue have no mark.
       */
      readonly by?: "editor"
    }
  /** No turn runs, and no request waits in the host. */
  | { readonly type: "idle"; readonly at: number }
  /** The host removed turns from the end of the history, for example after Esc or a rewind. */
  | { readonly type: "history-cut" }
  | {
      readonly type: "heard"
      /** The number of the sentence. It increases. Each partial text and the final text have the same one. */
      readonly id: number
      readonly text: string
      readonly final: boolean
      /** The start and the end of the speech, from the recognizer. */
      readonly startedAt: number
      readonly endedAt: number
      readonly at: number
    }

/**
 * The reason why a final text is not sent. `hold`: it is not a continue word.
 * `running`: it is a continue word, and the work runs. `idle`: he started to
 * speak while work ran or waited, and it ended before the final text. Also when
 * the start time is wrong.
 */
export type VoiceRefusal = AcceptRefusal | "hold" | "running" | "idle"

/** Something that the caller must do now, in this sequence. */
export type VoiceEffect =
  | { readonly type: "stop"; readonly rule: StopRule }
  /** The text has the mark, so it never starts with `/`. */
  | { readonly type: "send"; readonly text: string }
  | { readonly type: "refused"; readonly reason: VoiceRefusal }

/** The new state and the effects of one event. */
export interface VoiceStep {
  readonly state: VoiceState
  readonly effects: readonly VoiceEffect[]
}

/** The state of a new session. */
export const START: VoiceState = {
  hearing: false,
  held: false,
  heldAt: 0,
  running: false,
  idleAt: Number.NEGATIVE_INFINITY,
  origin: "typed",
  spoken: false,
  sentences: [],
  oldId: -1,
}

/**
 * The state after a start of the host. A spoken request can still run after a
 * resume, for example by `/continue`, so its limits stay until a typed line.
 *
 * @param history - The user texts of the full session log. A compact removes the
 *   mark from the history of the model, so that history is not sufficient.
 * @param queue - The texts of the saved queue.
 */
export function startState(history: readonly string[], queue: readonly string[]): VoiceState {
  const spoken = [...history, ...queue].some(isSpoken)
  return { ...START, running: queue.length > 0, origin: spoken ? "voice" : "typed", spoken }
}

/** The number of old sentences to keep, so that a second final text has no effect. */
const KEPT_SENTENCES = 8

/** The state for the footer. A hold stays after the microphone goes off. */
export function voiceMode(state: VoiceState): "off" | "listening" | "hold" {
  if (state.held) return "hold"
  return state.hearing ? "listening" : "off"
}

/** The time of the next necessary `tick` event, or undefined. */
export function nextTickAt(state: VoiceState): number | undefined {
  const times = state.sentences.map(lastWordDue).filter((time) => time !== undefined)
  return times.length > 0 ? Math.min(...times) : undefined
}

/** Replace a sentence or add it. */
function withSentence(state: VoiceState, sentence: Sentence): VoiceState {
  const others = state.sentences.filter((s) => s.id !== sentence.id)
  const all = [...others, sentence]
  const removed = all.slice(0, -KEPT_SENTENCES).map((s) => s.id)
  return {
    ...state,
    sentences: all.slice(-KEPT_SENTENCES),
    oldId: Math.max(state.oldId, ...removed),
  }
}

/** Start the hold, or move its time. */
function hold(state: VoiceState, at: number): VoiceState {
  return { ...state, held: true, heldAt: at }
}

/** Let each last word that waited until `due` cause its stop. */
function tick(start: VoiceState, at: number, due = at): VoiceStep {
  const effects: VoiceEffect[] = []
  let state = start
  for (const before of start.sentences) {
    const { sentence, rule } = tickSentence(before, due)
    if (sentence === before) continue
    state = withSentence(state, sentence)
    if (rule === undefined) continue
    state = hold(state, at)
    effects.push({ type: "stop", rule })
  }
  return { state, effects }
}

/** True when the words are only a continue word, with polite words. "No" is not polite here. */
function isGoOn(words: readonly SpokenWord[], { words: lists }: VoiceSetup): boolean {
  const polite = lists.polite.filter((word) => word !== "no")
  const at = skip(words, polite, 0)
  const length = phraseAt(words, lists.goOn, at)
  return length > 0 && skip(words, polite, at + length) === words.length
}

/**
 * Put a space in place of each ASCII hyphen, so "Tyler-stop" is two words.
 * `spokenWords` already splits a text at the other hyphens and dashes.
 */
function splitHyphens(text: string): string {
  return text.replaceAll("-", " ")
}

/**
 * What a final text does while work runs or waits. The agent name at any position
 * is a stop, also when a hyphen joins it to other words: a request cannot wait
 * behind the work, because it can be a stop with other words. A false stop only holds.
 */
function hearInWork(text: string, setup: VoiceSetup): VoiceEffect {
  const words = spokenWords(splitHyphens(text))
  const names = setup.names.map(splitHyphens)
  const named = words.some((_, at) => phraseAt(words, names, at) > 0)
  if (!named) return { type: "refused", reason: "no-name" }
  const goOn = isGoOn(words.slice(phraseAt(words, names, 0)), setup)
  return goOn ? { type: "refused", reason: "running" } : { type: "stop", rule: "named" }
}

/**
 * True when he started to speak after the last `idle`. A start after the end is wrong.
 * `NaN` and an infinite start never pass: `acceptSentence` refused an infinite end before.
 */
function startedAfterIdle(
  { startedAt, endedAt }: Extract<VoiceEvent, { type: "heard" }>,
  idleAt: number,
): boolean {
  return startedAt <= endedAt && startedAt > idleAt
}

/** Read a partial or a final text. */
function hear(
  start: VoiceState,
  heard: Extract<VoiceEvent, { type: "heard" }>,
  setup: VoiceSetup,
): VoiceStep {
  const known = start.sentences.find((s) => s.id === heard.id)
  if (known?.ended || (!known && heard.id <= start.oldId)) return { state: start, effects: [] }
  const before = known ?? { id: heard.id, stopped: false, ended: false }
  const { sentence, rule } = hearSentence(before, heard, setup)
  const state = withSentence(start, sentence)
  if (rule !== undefined) return { state: hold(state, heard.at), effects: [{ type: "stop", rule }] }
  if (!heard.final || sentence.stopped) return { state, effects: [] }

  const refuse = (reason: VoiceRefusal): VoiceStep => ({
    state,
    effects: [{ type: "refused", reason }],
  })
  if (state.running && !state.held) {
    const effect = hearInWork(heard.text, setup)
    return { state: effect.type === "stop" ? hold(state, heard.at) : state, effects: [effect] }
  }
  const accepted = acceptSentence(heard, setup.names)
  if (!accepted.ok) return refuse(accepted.reason)
  if (state.held && heard.endedAt <= state.heldAt) return refuse("late")
  if (state.held && !isGoOn(spokenWords(accepted.text), setup)) return refuse("hold")
  if (!state.held && !startedAfterIdle(heard, state.idleAt)) return refuse("idle")
  return {
    state: { ...state, held: false, running: true, spoken: true },
    effects: [{ type: "send", text: spokenText(accepted.text) }],
  }
}

/**
 * Set who gave the turn that starts. Only the mark of the host makes it typed. No
 * text is compared: a cron turn can have the same text as a line that he typed.
 * Each other turn keeps the origin of the turn before it.
 */
function startTurn(
  state: VoiceState,
  { text, source, by }: Extract<VoiceEvent, { type: "turn-started" }>,
): VoiceState {
  const next = { ...state, running: true }
  if (source === VOICE_SOURCE || isSpoken(text)) return { ...next, origin: "voice", spoken: true }
  return by === "editor" ? { ...next, origin: "typed" } : next
}

/** A blank line and a slash command are not requests. A path such as `/a/b` can start one. */
function isRequest(line: string): boolean {
  return !/^\s*(?:\/[^\s/]*(?:\s|$)|$)/.test(line)
}

/**
 * Apply one event.
 *
 * @param state - The state before the event.
 * @param event - The event, with its time.
 * @param setup - The names and the stop words.
 */
export function step(state: VoiceState, event: VoiceEvent, setup: VoiceSetup): VoiceStep {
  switch (event.type) {
    case "on":
      return { state: { ...state, hearing: true, sentences: [], oldId: -1 }, effects: [] }
    case "off": {
      // No later text can come, so a last word does not wait.
      const { state: last, effects } = tick(state, event.at, Number.POSITIVE_INFINITY)
      return { state: { ...last, hearing: false, sentences: [] }, effects }
    }
    case "typed": {
      if (!isRequest(event.text)) return { state, effects: [] }
      return { state: { ...state, held: false, running: true }, effects: [] }
    }
    case "turn-started":
      return { state: startTurn(state, event), effects: [] }
    case "idle":
      return { state: { ...state, running: false, idleAt: event.at }, effects: [] }
    case "history-cut":
      // One cut can remove more than one turn, and the rules cannot know which turn is the last
      // one now. So each earlier spoken request can be the one that runs again.
      return { state: { ...state, origin: state.spoken ? "voice" : "typed" }, effects: [] }
    case "tick":
      return tick(state, event.at)
    case "heard": {
      if (!state.hearing) return { state, effects: [] }
      // The timer can be late. A last word that waited long enough stops first.
      const due = tick(state, event.at)
      const heard = hear(due.state, event, setup)
      return { state: heard.state, effects: [...due.effects, ...heard.effects] }
    }
    default: {
      const _exhaustive: never = event
      throw new Error(`unhandled voice event: ${JSON.stringify(_exhaustive)}`)
    }
  }
}
