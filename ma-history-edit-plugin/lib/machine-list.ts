/**
 * The keys of the list (S1, S1f) and of the group of older removed chats (S1r):
 * the rows of spec 6.2 for these states. Pure.
 */
import {
  clearFilter,
  commit,
  FILTER_MAX,
  firstLine,
  GUARD_MS,
  HALT,
  type Item,
  ignore,
  indexIn,
  isEsc,
  itemsOf,
  numberOf,
  PAINT,
  reload,
  type Step,
  select,
  selectMiddle,
  shown,
  stage,
} from "./machine-parts.ts"
import type { ActionsState, Facts, ListState } from "./rewind-types.ts"
import { OLDER_ROW_ID } from "./rewind-types.ts"

type KeyEvent = { key: string; buffer: string; text?: string }

const MOVES: Readonly<Record<string, number>> = {
  ArrowUp: -1,
  ArrowDown: 1,
  PageUp: -5,
  PageDown: 5,
}

/** The next row for a move. It jumps over a compaction row and stops at the ends. */
function move(items: readonly Item[], selected: number, by: number): number {
  const direction = Math.sign(by)
  let at = selected
  for (let left = Math.abs(by); left > 0; left--) {
    let next = at + direction
    while (items[next]?.id === null) next += direction
    if (!items[next]) break
    at = next
  }
  return at
}

/** The row that a move key selects, or null when the key is not a move key. */
function moveTarget(list: ListState, items: readonly Item[], key: string): string | null {
  const at = indexIn(items, list.selectedId)
  const idAt = (index: number): string => items[index]?.id ?? list.selectedId
  const by = MOVES[key]
  if (by !== undefined) return at < 0 ? list.selectedId : idAt(move(items, at, by))
  if (key !== "Home" && key !== "End") return null
  // In the list: the newest and the oldest prompt. In the group: the first and the last row.
  const isTarget = (item: Item): boolean =>
    list.olderOpen ? item.id !== null : item.kind === "prompt"
  const row = key === "Home" ? items.findIndex(isTarget) : items.findLastIndex(isTarget)
  return row < 0 ? list.selectedId : idAt(row)
}

/** The text that a key adds to the filter. A paste gives its first line. */
function typedText(event: KeyEvent): string {
  if (event.key === "Paste") return firstLine(event.text)
  const isOne = Array.from(event.key).length === 1
  return isOne && event.key >= " " && event.key !== "\x7f" ? event.key : ""
}

/** The list with a new filter text. A prompt number selects that prompt, and all rows stay. */
function filterBy(list: ListState, filter: string, facts: Facts): ListState {
  if (!filter) return clearFilter(list, facts)
  const next: ListState = { ...list, filter }
  const jump = numberOf(next)
  if (jump) return selectMiddle(next, jump.id, facts)
  const first = itemsOf(next).find((item) => item.id !== null)
  // With no result row, the selection stays, so the list comes back on it.
  return first?.id ? select(next, first.id, facts, 0) : { ...next, top: 0 }
}

/** `Tab`: show or hide the records that nobody typed. The selection stays where that is possible. */
function flipAll(list: ListState, facts: Facts): ListState {
  const next: ListState = { ...list, showAll: !list.showAll }
  if (indexIn(itemsOf(next), list.selectedId) >= 0) return select(next, list.selectedId, facts)
  // A record that nobody typed leaves the list: its prompt gets the selection.
  // A typed prompt that a filter hides stays selected.
  const { entries } = list.index
  const at = entries.findIndex((entry) => entry.id === list.selectedId && !entry.typed)
  const before = at < 0 ? undefined : entries.slice(0, at).findLast((entry) => entry.typed)
  return select(next, before?.id ?? list.selectedId, facts)
}

/** `Enter` in the list and in the group. Error E2 was checked before. */
function enter(list: ListState, item: Item | undefined, facts: Facts, now: number): Step {
  if (!item) return ignore(list)
  if (item.kind === "older") {
    const opened: ListState = { ...list, olderOpen: true, filter: "", error: null, top: 0 }
    const first = itemsOf(opened)[0]?.id
    return first ? shown({ ...opened, selectedId: first }) : ignore(list)
  }
  if (item.kind !== "removed") return stage(list, facts)
  // A removed chat row: the undo. The view shows Q3 while a compaction runs.
  if (facts.compacting) return shown({ ...list, question: null })
  if (facts.turnRunning && list.question !== "undo-turn") {
    return shown({ ...list, question: "undo-turn" })
  }
  return commit({ ...list, question: null, error: null }, "undo", "", facts, now)
}

/** One key in the list or in the group. */
export function listKey(list: ListState, event: KeyEvent, facts: Facts, now: number): Step {
  const { key } = event
  if (key === "Resize") return { state: select(list, list.selectedId, facts), effects: [PAINT] }
  const isGone = list.error === "gone"
  if (key === "Enter" && isGone) return ignore(list)
  if (list.question) {
    const items = itemsOf(list)
    if (key === "Enter") return enter(list, items[indexIn(items, list.selectedId)], facts, now)
    // `Esc` or another key clears the question, and does no more.
    return shown({ ...list, question: null })
  }
  if (isEsc(key) || (key === "ArrowLeft" && list.olderOpen)) return back(list, key, facts, now)
  if (key === "ArrowLeft") return ignore(list)

  const items = itemsOf(list)
  // An error that a new try can fix goes away with the next key. E2 stays until `Esc`.
  const calm: ListState = isGone ? list : { ...list, error: null }
  const target = moveTarget(list, items, key)
  if (target !== null) return shown(select(calm, target, facts))
  if (key === "Enter") return enter(list, items[indexIn(items, list.selectedId)], facts, now)
  // The group has no filter, no `Tab` and no actions.
  if (list.olderOpen) return ignore(list)
  return editKey(calm, items[indexIn(items, list.selectedId)], event, facts)
}

/** `Esc`, and `←` in the group: one step back. */
function back(list: ListState, key: string, facts: Facts, now: number): Step {
  if (list.error === "gone") {
    return isEsc(key) ? reload(list, now) : ignore(list)
  }
  // The 250 ms guard does not apply in the group.
  if (list.olderOpen) {
    const closed: ListState = { ...list, olderOpen: false, error: null, top: 0 }
    return shown(select(closed, OLDER_ROW_ID, facts))
  }
  if (list.filter) return shown(clearFilter({ ...list, error: null }, facts))
  // Only an extra `Esc` of the open keys is ignored. Each other key acts at once.
  if (now - list.openedAt < GUARD_MS) return ignore(list)
  return {
    state: { kind: "closed", kept: list.kept },
    effects: [HALT, { do: "close", draft: "restore" }],
  }
}

/** The keys of the list that are not a move, `Enter` or `Esc`: the filter, `Tab` and `→`. */
function editKey(list: ListState, item: Item | undefined, event: KeyEvent, facts: Facts): Step {
  const { key } = event
  if (key === "Tab") return shown(flipAll(list, facts))
  if (key === "ArrowRight") {
    // Only a typed prompt has actions.
    if (item?.kind !== "prompt") return ignore(list)
    const from: ListState = clearFilter(list, facts)
    const actions: ActionsState = { kind: "actions", from, action: 0, question: null, error: null }
    return shown(actions)
  }
  if (key === "Backspace") {
    if (!list.filter) return ignore(list)
    return shown(filterBy(list, Array.from(list.filter).slice(0, -1).join(""), facts))
  }
  const text = typedText(event)
  // A space as the first character selects nothing.
  if (!text || (!list.filter && !text.trim())) return ignore(list)
  const filter = Array.from(list.filter + text)
    .slice(0, FILTER_MAX)
    .join("")
  return filter === list.filter ? ignore(list) : shown(filterBy(list, filter, facts))
}
