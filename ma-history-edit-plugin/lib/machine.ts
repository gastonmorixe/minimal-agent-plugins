/**
 * The state machine of the rewind flow: the table of spec 6.2, as one pure
 * function. It calls no host, reads no clock and keeps no module state. The
 * flow (`flow.ts`) does each effect.
 *
 * The rule over all rows: no reflex key removes a part of the chat. Only
 * `commit` in `machine-parts.ts` makes a `run` effect. An `Enter` that comes
 * less than 250 ms after the last one runs no act and answers no question: see
 * `step`.
 */
import { copy } from "./copy.ts"
import { listKey } from "./machine-list.ts"
import {
  backTo,
  commit,
  entryOf,
  firstLine,
  forget,
  GUARD_MS,
  HALT,
  HINT_MS,
  ignore,
  indexIn,
  isEsc,
  itemsOf,
  joinDraft,
  keep,
  loading,
  PAINT,
  redraft,
  reload,
  STORED_KEYS_MAX,
  type Step,
  select,
  shown,
  stage,
} from "./machine-parts.ts"
import type {
  ActionsState,
  ClosedState,
  CommitError,
  CommittingState,
  Effect,
  Event,
  Facts,
  KeptEdits,
  ListState,
  LoadingState,
  RewindResult,
  SessionIndex,
  StagedState,
  State,
  WaitingState,
} from "./rewind-types.ts"

export { listSize, windowTop } from "./machine-parts.ts"

type KeyEvent = Extract<Event, { type: "key" }>

/** The actions of this build: "Edit and send" (A0) and "Rewind and stop" (A1). */
const LAST_ACTION = 1
/** A text that the CLI can run as a command: `/name`, with or with no arguments. */
const COMMAND_TEXT = /^\/[A-Za-z][\w:-]*(\s|$)/
/** `/undo` and `/rewind` with more text are not commands: the text is a prompt (RW-163). */
const NOT_WHOLE = /^\/(rewind|undo)\s+\S/
/** True when the CLI can run the text as a command. With no names, each `/word` is one. */
const isCommand = (text: string, names?: readonly string[]): boolean =>
  COMMAND_TEXT.test(text) &&
  (names === undefined || names.includes(text.slice(1).split(/\s/)[0] ?? ""))

const same = (state: State): Step => ({ state, effects: [] })
const closed = (kept: KeptEdits): ClosedState => ({ kind: "closed", kept })

// S0 closed, and waiting

function openKeys(kept: KeptEdits, event: KeyEvent, now: number): Step {
  const draft = { text: event.buffer, cursor: event.buffer.length }
  const state = loading(draft, kept, "newest", now)
  return { state, effects: [HALT, { do: "overlay", keys: "panel" }, { do: "read" }] }
}

function closedStep(state: ClosedState, event: Event, now: number): Step {
  if (event.type === "key") {
    return event.key === "EscapeEscape" ? openKeys(state.kept, event, now) : same(state)
  }
  if (event.type !== "command") return same(state)
  // The command was the whole text of the editor, so the draft is empty.
  const openOn = event.name === "undo" ? "removed" : "newest"
  const next = loading({ text: "", cursor: 0 }, state.kept, openOn, now)
  return { state: next, effects: [{ do: "overlay", keys: "panel" }, { do: "read" }] }
}

function waitingStep(state: WaitingState, event: Event, now: number): Step {
  switch (event.type) {
    case "key": {
      if (event.key === "Resize") return { state, effects: [PAINT] }
      // Each other key is a normal editor key. It is not halted.
      if (event.key !== "EscapeEscape") return same(state)
      const draft = joinDraft(event.buffer, state.draft)
      const next = loading(draft, state.kept, "newest", now)
      return { state: next, effects: [HALT, ...redraft(draft.text), { do: "read" }] }
    }
    case "command": {
      const openOn = event.name === "undo" ? "removed" : "newest"
      const next = loading(state.draft, state.kept, openOn, now)
      const effects: Effect[] = [
        { do: "close", draft: "restore" },
        { do: "overlay", keys: "panel" },
        { do: "read" },
      ]
      return { state: next, effects }
    }
    case "bufferEmpty":
      // The editor is empty, also after a send: the draft comes back.
      return { state: closed(state.kept), effects: [{ do: "close", draft: "restore" }] }
    default:
      return same(state)
  }
}

// The load state

/** The list at the open, or null when the session has no row to show. */
function firstList(state: LoadingState, index: SessionIndex, facts: Facts): Step {
  const base: ListState = {
    kind: "list",
    draft: state.draft,
    index,
    selectedId: "",
    filter: "",
    top: 0,
    showAll: false,
    olderOpen: false,
    openedAt: state.openedAt,
    kept: state.kept,
    question: null,
    error: null,
  }
  const items = itemsOf(base)
  const removed = items.find((item) => item.kind === "removed")?.id
  const newest = items.find((item) => item.kind === "prompt")?.id
  const refuse = (text: string): Step => ({
    state: closed(state.kept),
    effects: [
      { do: "close", draft: "restore" },
      { do: "hint", text, ms: HINT_MS },
    ],
  })
  const wantsRemoved = state.openOn === "removed"
  const isUnread = index.removedUnread === true
  if (wantsRemoved && !removed && !isUnread) return refuse(copy.nothingToUndo)
  const first = wantsRemoved ? (removed ?? newest) : (newest ?? removed)
  if (!first) return refuse(isUnread ? copy.removedUnread : copy.nothingToRewind)
  const list = select(base, first, facts, 0)
  // The user wants a removed chat. The stored keys must not act on a prompt.
  if (wantsRemoved && !removed) return { state: { ...list, error: "unread" }, effects: [PAINT] }
  return replay(list, state.keys, facts)
}

/** The staged text after a stored key. The editor did not see that key, so the machine types it. */
function typed(text: string, key: string): string {
  const chars = Array.from(text)
  if (key === "Backspace") return chars.slice(0, -1).join("")
  return Array.from(key).length === 1 ? text + key : text
}

/**
 * The keys that came in the load state act now, in order. A stored key never
 * runs an act: the user pressed it before the list was on the screen.
 */
function replay(list: ListState, keys: readonly string[], facts: Facts): Step {
  let state: State = list
  let buffer = ""
  const effects: Effect[] = []
  // The stored keys came after the 250 ms guard, or were not `Esc`.
  const now = list.openedAt + GUARD_MS
  for (const key of keys) {
    if (state.kind === "staged" && typed(buffer, key) !== buffer) {
      buffer = typed(buffer, key)
      effects.push({ do: "buffer", text: buffer })
    }
    const done = stepKey(state, { type: "key", key, buffer }, facts, now)
    const { kind } = done.state
    // No act, and no command: the CLI did not see this `Enter`, so it cannot run one.
    if (kind !== "list" && kind !== "actions" && kind !== "staged") break
    state = done.state
    for (const effect of done.effects) {
      if (effect.do === "buffer") buffer = effect.text
      if (effect.do !== "halt" && effect.do !== "paint") effects.push(effect)
    }
  }
  return { state, effects: [...effects, PAINT] }
}

function loadingStep(state: LoadingState, event: Event, facts: Facts, now: number): Step {
  switch (event.type) {
    case "loaded":
      return firstList(state, event.index, facts)
    case "timer150":
      return { state, effects: [PAINT] }
    case "key": {
      if (event.key === "Resize") return { state, effects: [PAINT] }
      if (!isEsc(event.key)) {
        // A paste goes to the filter, so each character of its first line is one key.
        const keys = event.key === "Paste" ? Array.from(firstLine(event.text)) : [event.key]
        return ignore({ ...state, keys: [...state.keys, ...keys].slice(0, STORED_KEYS_MAX) })
      }
      // Only an extra `Esc` of the open keys is ignored.
      if (now - state.openedAt < GUARD_MS) return ignore(state)
      return { state: closed(state.kept), effects: [HALT, { do: "close", draft: "restore" }] }
    }
    default:
      return same(state)
  }
}

// S2 actions

/** The text that "Rewind and stop" puts in the editor: the kept edit, or the prompt. */
function stopText(list: ListState): string {
  return list.kept.get(list.selectedId) ?? entryOf(list, list.selectedId)?.text ?? ""
}

function actionsEnter(state: ActionsState, facts: Facts, now: number): Step {
  if (state.error === "gone") return ignore(state)
  if (state.action === 0) return stage(state.from, facts)
  if (state.action > LAST_ACTION) return ignore(state)
  // The view shows Q3 while a compaction runs. No call.
  if (facts.compacting) return shown({ ...state, question: null })
  if (facts.turnRunning && state.question !== "turn") return shown({ ...state, question: "turn" })
  return commit({ ...state, question: null, error: null }, "stop", stopText(state.from), facts, now)
}

function actionsKey(state: ActionsState, event: KeyEvent, facts: Facts, now: number): Step {
  const { key } = event
  if (key === "Resize") return { state, effects: [PAINT] }
  if (key === "Enter") return actionsEnter(state, facts, now)
  if (state.error === "gone") return isEsc(key) ? reload(state, now) : ignore(state)
  // `Esc`, `←` or another key clears a question, and does no more.
  if (state.question) return shown({ ...state, question: null })
  if (isEsc(key) || key === "ArrowLeft") return shown(backTo(state.from, facts))
  if (key !== "ArrowUp" && key !== "ArrowDown") return ignore(state)
  const next = Math.max(0, Math.min(LAST_ACTION, state.action + (key === "ArrowUp" ? -1 : 1)))
  return shown({ ...state, action: next === 0 ? 0 : 1, error: null })
}

// S3 staged

/** The staged state with the editor text as the kept edit of its target. */
function withText(state: StagedState, text: string): StagedState {
  const kept = keep(state.from.kept, state.targetId, text, state.original)
  return kept === state.from.kept ? state : { ...state, from: { ...state.from, kept } }
}

/** `Enter` on a `/` command: the stage is dropped, and the CLI runs the command. */
function dropStage(state: StagedState): Step {
  const { draft } = state.from
  const kept = keep(state.from.kept, state.targetId, "", state.original)
  if (!draft.text) return { state: closed(kept), effects: [{ do: "close", draft: "keep" }] }
  // The editor is empty after the command. Then the draft comes back.
  const waiting: WaitingState = { kind: "waiting", draft, kept }
  return { state: waiting, effects: [{ do: "overlay", keys: "none" }, PAINT] }
}

function stagedEnter(state: StagedState, text: string, facts: Facts, now: number): Step {
  if (state.error === "gone") return ignore(state)
  if (isCommand(text, facts.commands) && !NOT_WHOLE.test(text)) return dropStage(state)
  if (!text.trim()) return shown({ ...state, question: "empty" })
  // The view shows Q3 while a compaction runs. No call.
  if (facts.compacting) return shown({ ...state, question: null })
  const asked = state.question !== null && state.question !== "empty"
  if (facts.turnRunning && state.question !== "turn") return shown({ ...state, question: "turn" })
  if (!asked && text.trim() === state.original.trim()) return shown({ ...state, question: "same" })
  const from: StagedState = { ...withText(state, text), question: null, error: null }
  return commit(from, state.mode === "stop" ? "stop" : "send", text, facts, now)
}

function stagedEsc(state: StagedState, text: string, facts: Facts, now: number): Step {
  if (state.error === "gone") {
    // The target is gone, so its text is nowhere else: it stays as the draft.
    const { from } = withText(state, text)
    const draft = joinDraft(text, from.draft)
    const next = loading(draft, from.kept, "newest", now, from.openedAt)
    return { state: next, effects: [HALT, ...redraft(draft.text), { do: "read" }, PAINT] }
  }
  // `empty` is a hint and not a question: `Esc` goes back to the list at once.
  if (state.question && state.question !== "empty") return shown({ ...state, question: null })
  // One step back: the list on the same row, and the edit is kept.
  const { from } = withText(state, text)
  const effects: Effect[] = [HALT, { do: "overlay", keys: "panel" }, PAINT]
  return { state: backTo(from, facts), effects }
}

function stagedKey(state: StagedState, event: KeyEvent, facts: Facts, now: number): Step {
  const { key, buffer } = event
  if (key === "Resize") return { state, effects: [PAINT] }
  if (key === "Enter") return stagedEnter(state, buffer, facts, now)
  if (isEsc(key)) return stagedEsc(state, buffer, facts, now)
  return stagedText(state, buffer)
}

/** A text key, a paste or an arrow: the normal editor acts. The key is not halted. */
function stagedText(state: StagedState, text: string): Step {
  const next = withText(state.question ? { ...state, question: null } : state, text)
  return next === state ? same(state) : { state: next, effects: [PAINT] }
}

// The act

const ERRORS: Readonly<Record<string, CommitError | null>> = {
  changed: "changed",
  busy: "busy",
  locked: "busy",
  handler_unavailable: "busy",
  compacting: null,
  target_not_found: "gone",
  // An undo of a copy that is not there: a new try cannot work, a new read can.
  copy_missing: "gone",
  not_found: "gone",
  save_failed: "save",
  write_failed: "save",
}

/** The error of a failed act. A result with no known code is E4, so no state keeps the keys locked. */
function errorOf(result: RewindResult | null): CommitError | null {
  const code: string = result && !result.ok && typeof result.code === "string" ? result.code : ""
  return Object.hasOwn(ERRORS, code) ? (ERRORS[code] ?? null) : "busy"
}

function resultOk(state: CommittingState): Step {
  const { from, act } = state
  if (from.kind === "list" || act === "undo") {
    const kept = from.kind === "list" ? from.kept : from.from.kept
    return { state: closed(kept), effects: [{ do: "close", draft: "restore" }] }
  }
  const list = from.from
  const targetId = from.kind === "staged" ? from.targetId : list.selectedId
  const kept = forget(list, targetId)
  if (act === "send") return { state: closed(kept), effects: [{ do: "close", draft: "restore" }] }
  // A prompt with only an image has no text. The editor is empty, so the draft does not wait.
  if (!state.text) return { state: closed(kept), effects: [{ do: "close", draft: "restore" }] }
  // "Rewind and stop": the old prompt goes to the editor, and the draft waits.
  const effects: Effect[] = [
    { do: "overlay", keys: "none" },
    { do: "buffer", text: state.text },
  ]
  if (!list.draft.text)
    return { state: closed(kept), effects: [...effects, { do: "close", draft: "keep" }] }
  const number = entryOf(list, targetId)?.number
  const waiting: WaitingState = {
    kind: "waiting",
    draft: list.draft,
    kept,
    ...(typeof number === "number" && { number }),
  }
  return { state: waiting, effects: [...effects, PAINT] }
}

function committingStep(state: CommittingState, event: Event, facts: Facts): Step {
  if (event.type === "key") {
    // The write cannot be stopped. Each key is ignored until the result comes.
    return event.key === "Resize" ? { state, effects: [PAINT] } : ignore(state)
  }
  if (event.type === "refresh") {
    return {
      state: { ...state, from: refreshed(state.from, event.index, facts) },
      effects: [PAINT],
    }
  }
  if (event.type !== "result") return same(state)
  if (event.result?.ok === true) return resultOk(state)
  // A file change during the act can show that the target is gone. That is E2 for each failure.
  const error = state.from.error === "gone" ? "gone" : errorOf(event.result)
  const back: Effect[] =
    state.from.kind === "staged"
      ? [
          { do: "overlay", keys: "editor" },
          { do: "buffer", text: state.text },
        ]
      : []
  return { state: { ...state.from, error }, effects: [...back, PAINT] }
}

// The file changed

/** The list with a new index and the same selection. */
function refreshList(list: ListState, index: SessionIndex, facts: Facts): ListState {
  // A later read that is good ends the text of the failed one.
  const isRead = list.error === "unread" && index.removedUnread !== true
  const next: ListState = { ...list, index, ...(isRead && { error: null }) }
  if (next.olderOpen && itemsOf(next).length === 0) {
    return select({ ...next, olderOpen: false, top: 0, question: null }, "", facts)
  }
  const fresh = select(next, list.selectedId, facts)
  // The question was about a row that is gone: it must not move to another removed chat.
  return fresh.selectedId === list.selectedId ? fresh : { ...fresh, question: null }
}

/** The state of an act with a new index. The row of the act must stay: no act moves to another row. */
function refreshed(
  state: CommittingState["from"],
  index: SessionIndex,
  facts: Facts,
): CommittingState["from"] {
  if (state.kind !== "list") return refreshInner(state, index)
  const list = refreshList(state, index, facts)
  return list.selectedId === state.selectedId ? list : { ...list, error: "gone" }
}

function refreshInner<S extends ActionsState | StagedState>(state: S, index: SessionIndex): S {
  const targetId = state.kind === "staged" ? state.targetId : state.from.selectedId
  const from: ListState = { ...state.from, index }
  // The target is no longer in the chat: E2. No act can run on another prompt.
  const isGone = indexIn(itemsOf({ ...from, showAll: true, filter: "" }), targetId) < 0
  return isGone ? { ...state, from, error: "gone", question: null } : { ...state, from }
}

function refresh(
  state: ListState | ActionsState | StagedState,
  index: SessionIndex,
  facts: Facts,
): Step {
  const next = state.kind === "list" ? refreshList(state, index, facts) : refreshInner(state, index)
  return { state: next, effects: [PAINT] }
}

// The table

function stepKey(state: State, event: KeyEvent, facts: Facts, now: number): Step {
  switch (state.kind) {
    case "closed":
      return closedStep(state, event, now)
    case "waiting":
      return waitingStep(state, event, now)
    case "loading":
      return loadingStep(state, event, facts, now)
    case "list":
      return listKey(state, event, facts, now)
    case "actions":
      return actionsKey(state, event, facts, now)
    case "staged":
      return stagedKey(state, event, facts, now)
    case "committing":
      return committingStep(state, event, facts)
    default:
      return unreachable(state)
  }
}

function unreachable(state: never): never {
  throw new Error(`rewind: no such state: ${JSON.stringify(state)}`)
}

const isEnter = (event: Event): boolean => event.type === "key" && event.key === "Enter"

/** True when an `Enter` in this state is the answer to a question. `empty` is only a hint. */
function isAsked(state: State): boolean {
  if (state.kind !== "list" && state.kind !== "actions" && state.kind !== "staged") return false
  return state.question !== null && state.question !== "empty"
}

/** The new time of the last `Enter`: see {@link State}. */
function enterTime(state: State, event: Event, now: number): number | undefined {
  const opens = event.type === "command" || (event.type === "loaded" && state.kind === "loading")
  return opens || isEnter(event) ? now : state.enterAt
}

/**
 * The next state and the effects of one event. For one state and one event,
 * the first row of spec 6.2 whose guard is true wins. An event with no row
 * gives the same state and no effect.
 *
 * An `Enter` that comes too fast after the last one is ignored when it would
 * run an act or answer a question. Its time counts too, so a held key never acts.
 */
export function step(state: State, event: Event, facts: Facts, now: number): Step {
  const last = state.enterAt
  // A clock that goes back must not turn `Enter` off.
  const isFast = last !== undefined && Math.abs(now - last) < GUARD_MS
  let done = stepEvent(state, event, facts, now)
  if (isEnter(event) && isFast) {
    const acts = done.effects.some((effect) => effect.do === "run")
    if (acts || isAsked(state)) done = ignore(state)
  }
  const enterAt = enterTime(state, event, now)
  if (enterAt === undefined || enterAt === done.state.enterAt) return done
  return { state: { ...done.state, enterAt }, effects: done.effects }
}

function stepEvent(state: State, event: Event, facts: Facts, now: number): Step {
  if (event.type === "key") return stepKey(state, event, facts, now)
  switch (state.kind) {
    case "closed":
      return closedStep(state, event, now)
    case "waiting":
      return waitingStep(state, event, now)
    case "loading":
      return loadingStep(state, event, facts, now)
    case "committing":
      return committingStep(state, event, facts)
    case "list":
    case "actions":
    case "staged":
      return event.type === "refresh" ? refresh(state, event.index, facts) : same(state)
    default:
      return unreachable(state)
  }
}
