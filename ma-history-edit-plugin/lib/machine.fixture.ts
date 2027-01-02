/** Test data and helpers for the tests of the rewind state machine. */
import { step as realStep } from "./machine.ts"
import type { Step } from "./machine-parts.ts"
import type {
  ActionsState,
  CommittingState,
  Effect,
  Event,
  Facts,
  IndexEntry,
  ListState,
  RemovedChatInfo,
  RewindFailureCode,
  SessionIndex,
  StagedState,
  State,
} from "./rewind-types.ts"

export const FACTS: Facts = {
  turnRunning: false,
  compacting: false,
  queued: 0,
  columns: 120,
  rows: 40,
}
export const TURN: Facts = { ...FACTS, turnRunning: true }
export const COMPACTING: Facts = { ...FACTS, compacting: true }
/** The time of each event after the open: later than the 250 ms guard. */
export const LATER = 1000
export const CLOSED: State = { kind: "closed", kept: new Map() }
/** The id of the newest removed chat of `sample(n, 3)`. */
export const NEWEST_REMOVED = "s-backup-03"

function rested(state: State): State {
  const copy = { ...state }
  delete copy.enterAt
  return copy
}

/**
 * One step of a user who waits between 2 keys: it forgets the time of the last
 * `Enter`. So a test can use one time for each event. The fast keys are in
 * `machine.reflex.test.ts`, with the real `step`.
 */
export function step(state: State, event: Event, facts: Facts, now: number): Step {
  const done = realStep(rested(state), event, facts, now)
  return { state: rested(done.state), effects: done.effects }
}

/** One typed prompt with the id `u<n>`. */
export function prompt(n: number, text = `prompt ${n}`): IndexEntry {
  return {
    id: `u${n}`,
    ts: `2027-01-01T10:${10 + n}:00Z`,
    typed: true,
    origin: null,
    number: n,
    text,
    tools: 0,
    plus: 0,
  }
}

/** One record that nobody typed, with the id `n<n>`. */
export function note(n: number): IndexEntry {
  return {
    id: `n${n}`,
    ts: `2027-01-01T10:${10 + n}:30Z`,
    typed: false,
    origin: "agent",
    number: null,
    text: `report ${n}`,
    tools: 0,
    plus: 0,
  }
}

/** One removed chat with the id `s-backup-0<n>`. */
export function removedChat(n: number): RemovedChatInfo {
  return {
    removedChatId: `s-backup-0${n}`,
    by: "rewind",
    at: `2027-01-01T11:0${n}:00Z`,
    prompts: 2,
    replies: 2,
    toolCalls: 0,
    firstTs: "",
    lastTs: "",
    firstNumber: 6,
    lastNumber: 7,
    backupSid: `s-backup-0${n}`,
    backupOfSid: "s",
  }
}

/** An index with `count` prompts, a note after prompt 6, and `removed` removed chats (newest first). */
export function sample(count = 9, removed = 0, withNote = true): SessionIndex {
  const entries: IndexEntry[] = []
  for (let n = 1; n <= count; n++) {
    entries.push(prompt(n, n === 3 ? "fix the Auth flow" : `prompt ${n}`))
    if (withNote && n === 6) entries.push(note(6))
  }
  const chats = Array.from({ length: removed }, (_, i) => removedChat(removed - i))
  return { entries, promptCount: count, compactions: [], removed: chats }
}

/** A key event. */
export function key(name: string, buffer = "", text?: string): Event {
  return text === undefined
    ? { type: "key", key: name, buffer }
    : { type: "key", key: name, buffer, text }
}

/** A result event with a failure code. */
export function fail(code: RewindFailureCode): Event {
  return { type: "result", result: { ok: false, code, message: code } }
}

export const OK: Event = {
  type: "result",
  result: { ok: true, removedChatId: "s-backup-09", removedRecords: 4, liveCut: false },
}

export interface Run {
  state: State
  /** The effects of each event. */
  all: Effect[]
  /** The effects of the last event. */
  last: Effect[]
}

/** Feed events to the machine. A string is a key with an empty buffer. */
export function feed(
  state: State,
  events: readonly (Event | string)[],
  facts = FACTS,
  now = LATER,
): Run {
  let current = state
  let last: Effect[] = []
  const all: Effect[] = []
  for (const item of events) {
    const done = step(current, typeof item === "string" ? key(item) : item, facts, now)
    current = done.state
    last = done.effects
    all.push(...done.effects)
  }
  return { state: current, all, last }
}

/** The list after `Esc Esc` at time 0 with the draft `draft`, and the read. */
export function openList(
  index: SessionIndex = sample(),
  draft = "my draft",
  facts = FACTS,
): ListState {
  const loading = step(
    { kind: "closed", kept: new Map() },
    key("EscapeEscape", draft),
    facts,
    0,
  ).state
  return asList(step(loading, { type: "loaded", index }, facts, 10).state)
}

/** The state as the list. It throws for another state. */
export function asList(state: State): ListState {
  if (state.kind !== "list") throw new Error(`not a list: ${state.kind}`)
  return state
}
/** The state as the staged editor. It throws for another state. */
export function asStaged(state: State): StagedState {
  if (state.kind !== "staged") throw new Error(`not staged: ${state.kind}`)
  return state
}
/** The state as the actions. It throws for another state. */
export function asActions(state: State): ActionsState {
  if (state.kind !== "actions") throw new Error(`not actions: ${state.kind}`)
  return state
}
/** The state as the act that runs. It throws for another state. */
export function asCommitting(state: State): CommittingState {
  if (state.kind !== "committing") throw new Error(`not committing: ${state.kind}`)
  return state
}

/** The `run` lines of a list of effects. */
export function lines(effects: readonly Effect[]): string[] {
  return effects.flatMap((effect) => (effect.do === "run" ? [effect.line] : []))
}
/** The names of a list of effects. */
export function names(effects: readonly Effect[]): string[] {
  return effects.map((effect) => effect.do)
}

/** The list after error E2. */
export function gone(list: ListState): ListState {
  return { ...list, error: "gone" }
}
/** The staged editor on the newest prompt. */
export function staged(list = openList()): StagedState {
  return asStaged(feed(list, ["Enter"]).state)
}
/** The actions of the newest prompt. */
export function actions(list = openList()): ActionsState {
  return asActions(feed(list, ["ArrowRight"]).state)
}
/** The list on the newest removed chat. */
export function onRemoved(count = 1): ListState {
  return asList(feed(openList(sample(9, count)), ["Home", "ArrowUp", "ArrowUp"]).state)
}
