/**
 * The parts that each state of the rewind state machine uses: the list window,
 * the selection, the stage, the act and the new read. Pure: no host call, no
 * clock and no module state.
 */
import type {
  ActionsState,
  CommittingState,
  Draft,
  Effect,
  Facts,
  IndexEntry,
  KeptEdits,
  ListState,
  LoadingState,
  StagedState,
  State,
} from "./rewind-types.ts"
import { listItems } from "./view.ts"

/** The result of one step of the machine. */
export interface Step {
  state: State
  effects: Effect[]
}

/**
 * The time of a reflex. An extra `Esc` does nothing for this time after the open,
 * and an `Enter` runs no act for this time after the last `Enter`.
 */
export const GUARD_MS = 250
/** How long a status bar hint stays. */
export const HINT_MS = 2000
/** The longest filter text, in characters. */
export const FILTER_MAX = 64
/** The most keys that the load state stores. */
export const STORED_KEYS_MAX = 64

export const HALT: Effect = { do: "halt" }
export const PAINT: Effect = { do: "paint" }

/** The key was ours, and nothing changes. */
export const ignore = (state: State): Step => ({ state, effects: [HALT] })
/** The key was ours, and the screen changes. */
export const shown = (state: State): Step => ({ state, effects: [HALT, PAINT] })

/** The visible list rows: 5, and 3 under 20 terminal rows. */
export function listSize(facts: Facts): number {
  return facts.rows < 20 ? 3 : 5
}

/**
 * The first visible row of the list. The window moves only when the selection
 * would lose its 1 row of context above or below (spec 6.2 note 4).
 */
export function windowTop(top: number, selected: number, total: number, size: number): number {
  const near = Math.max(selected + 2 - size, Math.min(selected - 1, top))
  return Math.max(0, Math.min(total - size, near))
}

/** One row of the list that a key can reach, or a compaction row (`id` null). */
export type Item = ReturnType<typeof listItems>[number]

export const itemsOf = (list: ListState): Item[] => listItems(list)
export const indexIn = (items: readonly Item[], id: string): number =>
  items.findIndex((item) => item.id === id)
export const entryOf = (list: ListState, id: string): IndexEntry | undefined =>
  list.index.entries.find((entry) => entry.id === id)
/** With a panel open, each `Esc` comes at once. A double `Esc` is one more `Esc`. */
export const isEsc = (key: string): boolean => key === "Escape" || key === "EscapeEscape"

/** True when the filter is the number of a prompt. Then it selects, and all rows stay. */
export function numberOf(list: ListState, filter = list.filter): IndexEntry | undefined {
  if (!/^\d+$/.test(filter)) return undefined
  return list.index.entries.find((entry) => entry.number === Number(filter))
}

/** The id of the newest prompt, or of the first row when no prompt is in the list. */
function newestId(items: readonly Item[]): string | undefined {
  const row = items.find((item) => item.kind === "prompt") ?? items.find((item) => item.id !== null)
  return row?.id ?? undefined
}

/**
 * Select a row and move the window only as far as necessary. `top` is the
 * window to start from: the default is the window of `list`. An id that is not
 * in the list gives the newest prompt.
 */
export function select(list: ListState, id: string, facts: Facts, top = list.top ?? 0): ListState {
  const items = itemsOf(list)
  let at = indexIn(items, id)
  const selectedId = at < 0 ? (newestId(items) ?? id) : id
  if (at < 0) at = indexIn(items, selectedId)
  if (at < 0) return { ...list, selectedId, top: 0 }
  return { ...list, selectedId, top: windowTop(top, at, items.length, listSize(facts)) }
}

/** Select a row and put it in the middle of the window, when rows exist on both sides. */
export function selectMiddle(list: ListState, id: string, facts: Facts): ListState {
  const at = Math.max(0, indexIn(itemsOf(list), id))
  return select(list, id, facts, at - Math.floor(listSize(facts) / 2))
}

/** The list again after the actions or the staged editor: the same row, in the window of this size. */
export const backTo = (list: ListState, facts: Facts): ListState =>
  select(list, list.selectedId, facts)

/** The text of a paste that goes to the filter: its first line. */
export const firstLine = (text = ""): string => text.split(/\r?\n/)[0] ?? ""

/**
 * The list with no filter, on the same prompt. After a number all rows are
 * there, so nothing moves. After a text filter the prompt stays on its screen
 * row when that is possible, else it goes to the middle.
 */
export function clearFilter(list: ListState, facts: Facts): ListState {
  if (!list.filter) return list
  const open: ListState = { ...list, filter: "" }
  if (numberOf(list)) return select(open, list.selectedId, facts)
  const row = indexIn(itemsOf(list), list.selectedId) - (list.top ?? 0)
  const items = itemsOf(open)
  const at = indexIn(items, list.selectedId)
  if (row < 0 || at < 0) return selectMiddle(open, list.selectedId, facts)
  const top = at - row
  const fits = windowTop(top, at, items.length, listSize(facts)) === top
  return fits ? { ...open, top } : selectMiddle(open, list.selectedId, facts)
}

/** The kept edits with a new text for one prompt. A text that is empty or not changed is no edit. */
export function keep(kept: KeptEdits, id: string, text: string, original: string): KeptEdits {
  const isEdit = text.trim() !== "" && text !== original
  if (!isEdit && !kept.has(id)) return kept
  if (isEdit && kept.get(id) === text) return kept
  const next = new Map(kept)
  if (isEdit) next.set(id, text)
  else next.delete(id)
  return next
}

/** The kept edits after a rewind to `id`: that prompt and each later one have no edit. */
export function forget(list: ListState, id: string): KeptEdits {
  const { entries } = list.index
  const from = entries.findIndex((entry) => entry.id === id)
  const next = new Map(list.kept)
  next.delete(id)
  for (const entry of from < 0 ? [] : entries.slice(from)) next.delete(entry.id)
  return next
}

/** The token of a read or an act. The time is the only input that changes, and a step is pure. */
export const tokenOf = (now: number): number => Math.max(0, Math.trunc(now))

/** The load state. */
export function loading(
  draft: Draft,
  kept: KeptEdits,
  openOn: LoadingState["openOn"],
  now: number,
  openedAt = now,
): LoadingState {
  return { kind: "loading", draft, token: tokenOf(now), keys: [], openOn, openedAt, kept }
}

/** The draft of a new list when the editor holds a text that must not be lost. */
export function joinDraft(text: string, draft: Draft): Draft {
  if (!text.trim()) return draft
  const joined = draft.text ? `${text}\n${draft.text}` : text
  return { text: joined, cursor: joined.length }
}

/**
 * Open the list again with a new draft: the CLI keeps the buffer, gets the new
 * text, and saves it as the draft when the panel takes the keys.
 */
export const redraft = (text: string): Effect[] => [
  { do: "close", draft: "keep" },
  { do: "buffer", text },
  { do: "overlay", keys: "panel" },
]

/** `Enter` on a prompt or a not-typed row: the text goes to the editor, and nothing is removed. */
export function stage(list: ListState, facts: Facts): Step {
  const from: ListState = { ...clearFilter(list, facts), question: null, error: null }
  const entry = entryOf(from, from.selectedId)
  if (!entry) return ignore(list)
  const state: StagedState = {
    kind: "staged",
    from,
    targetId: entry.id,
    original: entry.text,
    question: null,
    error: null,
    mode: "send",
  }
  const text = from.kept.get(entry.id) ?? entry.text
  const effects: Effect[] = [HALT, { do: "overlay", keys: "editor" }, { do: "buffer", text }, PAINT]
  return { state, effects }
}

/**
 * The act. This is the only place that makes a `run` effect. From the staged
 * editor, the panel takes the keys: a letter that the user types during the act
 * would be lost at its end. A failure gives the keys and the text back.
 */
export function commit(
  from: CommittingState["from"],
  act: CommittingState["act"],
  text: string,
  facts: Facts,
  now: number,
): Step {
  const token = tokenOf(now)
  const stopping = facts.turnRunning
  const words = [act === "undo" ? "undo" : "commit", String(token)]
  if (from.kind === "list") words.push(from.selectedId)
  if (act === "stop") words.push("stop")
  if (stopping) words.push("stop-turn")
  const state: CommittingState = { kind: "committing", from, act, token, text, stopping }
  const effects: Effect[] = [
    HALT,
    ...(from.kind === "staged" ? [{ do: "overlay", keys: "panel" } as const] : []),
    PAINT,
    { do: "run", line: `/history-edit ${words.join(" ")}` },
  ]
  return { state, effects }
}

/** `Esc` after error E2: a new read. No key stays off. */
export function reload(state: ListState | ActionsState, now: number): Step {
  const list = state.kind === "list" ? state : state.from
  const next = loading(list.draft, list.kept, "newest", now, list.openedAt)
  return { state: next, effects: [HALT, { do: "read" }, PAINT] }
}
