/**
 * The view of the rewind panel and the data of its marker, from the plugin state.
 *
 * Pure: no host call, no clock, no cells and no color. The texts are in `copy.ts`.
 * The CLI cuts each row for the width. This file uses `columns` and `rows` only to
 * choose the short form of a text, and to choose which rows are in the window.
 */
import { copy, type KeyPair, keys } from "./copy.ts"
import { isBackNow, stripFor, summaryFor } from "./index.ts"
import type {
  RewindMarkerData,
  RewindPanelView,
  RewindRow,
  StripRow,
  TextPart,
} from "./panel-types.ts"
import {
  type ActionsState,
  type CommitError,
  type Facts,
  type IndexEntry,
  type ListState,
  OLDER_ROW_ID,
  type RemovedChatInfo,
  type RemovedSummary,
  type SessionIndex,
  type StagedState,
  type State,
  type StripData,
} from "./rewind-types.ts"

/** The 2 reads of the index that the view needs. A test gives its own. */
export interface IndexReads {
  stripFor(index: SessionIndex, id: string): StripData
  summaryFor(index: SessionIndex, id: string): RemovedSummary
}
const INDEX_READS: IndexReads = { stripFor, summaryFor }

/** One row of the list. A compaction has no id, because the selection jumps over it. */
export interface ListItem {
  id: string | null
  kind: "prompt" | "other" | "removed" | "older" | "compaction"
  /** Make the row. Only the rows in the window are made. */
  row: () => RewindRow
}

type Part = StripRow["parts"][number]
type Title = RewindPanelView["title"]

/** The part of a prompt that a row can show. A paste can be very long. */
const ROW_TEXT_LIMIT = 400
/** The most file names in the note to the model. */
const NOTE_FILES = 20
const CHIP = /(\[(?:Image|Paste) \d+(?: lines?)?\])/

const pad2 = (n: number): string => String(n).padStart(2, "0")
const clock = (date: Date): string => `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
/** `10:15`, or `12/31` for a day that is not the day of `now`. */
function timeOf(ts: string, now: number): string {
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return ""
  const sameDay = date.toDateString() === new Date(now).toDateString()
  return sameDay ? clock(date) : `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`
}

/** One line of text, cut at the limit and never inside a character. */
const oneLine = (text: string): string =>
  text
    .slice(0, ROW_TEXT_LIMIT)
    .replace(/[\uD800-\uDBFF]$/, "")
    .replace(/\s+/g, " ")
    .trim()
const baseName = (path: string): string => path.split(/[\\/]/).at(-1) || path
const isNarrow = (facts: Facts): boolean => facts.columns < 60
const isShort = (facts: Facts): boolean => facts.rows < 20
const title = (...facts: (string | false | undefined)[]): string =>
  facts.filter(Boolean).join(" · ")
const parts = (...texts: (string | false)[]): Part[] =>
  texts.filter((text) => text !== false).map((text) => ({ text }))

// The rows of the list

/** The removed chats that can be a row, newest first. An empty one is not a row. */
export const shownRemoved = (index: SessionIndex): readonly RemovedChatInfo[] =>
  index.removed.filter((chat) => chat.noCounts || chat.prompts > 0 || chat.replies > 0)

const findEntry = (index: SessionIndex, id: string): IndexEntry | undefined =>
  index.entries.find((entry) => entry.id === id)

/** The newest typed prompt before a record. */
function promptBefore(index: SessionIndex, entry: IndexEntry): IndexEntry | undefined {
  return index.entries.slice(0, index.entries.indexOf(entry)).findLast((other) => other.typed)
}

/** The prompt text of a row, with a chip for each image that is not in the text. */
function promptText(index: SessionIndex, entry: IndexEntry, reads: IndexReads): string {
  const text = oneLine(entry.text)
  if (text.includes("[Image ")) return text
  const images = reads.stripFor(index, entry.id).imagesLost
  const chips = Array.from({ length: images }, (_, i) => copy.imageChip(i + 1))
  return [...chips, text].filter(Boolean).join(" ")
}
const textParts = (text: string): TextPart[] =>
  text
    .split(CHIP)
    .filter(Boolean)
    .map((part) => (CHIP.test(part) ? { text: part, tone: "chip" } : { text: part }))

/** What a removed chat is, in counts: `prompts 6 to 9`, or `your try of 11:20` and `1 prompt`. */
function removedFacts(chat: RemovedChatInfo, now: number): string[] {
  if (chat.by === "undo" && chat.firstTs)
    return [copy.yourTry(timeOf(chat.firstTs, now)), copy.prompts(chat.prompts)]
  if (chat.firstNumber > 0) return [copy.range(chat.firstNumber, chat.lastNumber)]
  return chat.prompts > 0 ? [copy.prompts(chat.prompts)] : []
}
function removedItem(chat: RemovedChatInfo, now: number, narrow: boolean): ListItem {
  const facts = chat.noCounts
    ? []
    : [...removedFacts(chat, now), ...(narrow ? [] : [copy.replies(chat.replies)])]
  return {
    id: chat.removedChatId,
    kind: "removed",
    row: () => ({
      kind: "removed",
      id: chat.removedChatId,
      time: timeOf(chat.at, now),
      text: title(copy.removedChat, ...facts),
    }),
  }
}

function entryItem(list: ListState, entry: IndexEntry, reads: IndexReads): ListItem {
  const { id } = entry
  const time = timeOf(entry.ts, list.openedAt)
  if (!entry.typed) {
    const origin = entry.origin ?? "note"
    const row = (): RewindRow => ({ kind: "other", id, time, origin, text: oneLine(entry.text) })
    return { id, kind: "other", row }
  }
  const kept = list.kept.get(id)
  const row = (): RewindRow => ({
    kind: "prompt",
    id,
    number: entry.number ?? 0,
    time,
    parts: textParts(promptText(list.index, entry, reads)),
    tools: entry.tools,
    ...(entry.plus > 0 && { plus: entry.plus }),
    ...(kept !== undefined && kept !== entry.text && { edited: true }),
  })
  return { id, kind: "prompt", row }
}

/** True when the filter is the number of a prompt. It then selects and hides no row. */
const isNumberFilter = (list: ListState): boolean =>
  /^\d+$/.test(list.filter) &&
  list.index.entries.some((entry) => entry.number === Number(list.filter))

/** All rows of the list in their order, newest first. The keys move in this order. */
export function listItems(
  list: ListState,
  narrow = false,
  reads: IndexReads = INDEX_READS,
): ListItem[] {
  const { index, openedAt } = list
  const removed = shownRemoved(index)
  if (list.olderOpen) return removed.slice(1).map((chat) => removedItem(chat, openedAt, narrow))

  const filter = isNumberFilter(list) ? "" : list.filter.toLowerCase()
  const shows = (entry: IndexEntry): boolean =>
    (entry.typed || list.showAll) &&
    (!filter || entry.text.replace(/\s+/g, " ").toLowerCase().includes(filter))

  const items: ListItem[] = []
  const newest = removed[0]
  if (newest && !filter) items.push(removedItem(newest, openedAt, narrow))
  if (removed.length > 1 && !filter) {
    const count = removed.length - 1
    const row = (): RewindRow => ({ kind: "older", count, text: copy.olderRow(count) })
    items.push({ id: OLDER_ROW_ID, kind: "older", row })
  }
  for (let i = index.entries.length; i >= 0; i--) {
    for (const { ts, beforeEntry } of filter ? [] : index.compactions) {
      if (beforeEntry !== i) continue
      const time = timeOf(ts, openedAt)
      items.push({ id: null, kind: "compaction", row: () => ({ kind: "compaction", time }) })
    }
    const entry = index.entries[i - 1]
    if (entry && shows(entry)) items.push(entryItem(list, entry, reads))
  }
  return items
}

/** The first visible row: 1 row above and below the selection when such rows exist. */
function windowTop(list: ListState, selected: number, total: number, size: number): number {
  const start = list.top ?? (isNumberFilter(list) ? selected - Math.floor(size / 2) : 0)
  const near = Math.max(selected + 2 - size, Math.min(selected - 1, start))
  return Math.max(0, Math.min(total - size, near))
}

// The strip

const reply = (label: string, text: string): StripRow => ({
  label,
  labelTone: "dim",
  parts: [{ text: oneLine(text), tone: "dim" }],
  cut: "ellipsis",
})
const factRow = (label: string, rowParts: readonly Part[]): StripRow => ({
  label,
  ...(label && { labelTone: "violet" }),
  parts: rowParts,
  cut: "parts",
})
/** A row with no label starts at the rail. */
const lineRow = (text: string, tone?: "gold"): StripRow => ({
  parts: [{ text, ...(tone && { tone }) }],
  cut: "ellipsis",
})

/** The gold part for a rewind over a compaction. With a percent absent, it has words only. */
function compactionPart(data: StripData, facts: Facts): Part[] {
  if (!data.compactionInRange) return []
  const { contextBefore: before, contextAfter: after } = data
  const goesUp = before !== undefined && after !== undefined && after > before
  const long = goesUp ? copy.contextUp(before, after, data.contextIsEstimate) : copy.compactedAfter
  return [{ text: isNarrow(facts) ? copy.compactedShort : long, tone: "gold", keep: true }]
}

function goesAwayRow(data: StripData, facts: Facts): StripRow {
  const current = facts.turnRunning && data.laterPrompts === 0
  const later = isNarrow(facts)
    ? copy.prompts(data.laterPrompts)
    : copy.laterPrompts(data.laterPrompts)
  return factRow(copy.goesAway, [
    ...parts(
      data.laterPrompts > 0 && later,
      current ? copy.replySoFar : copy.replies(data.replies),
      copy.toolCalls(data.toolCalls),
      data.notTyped > 0 && copy.notTyped(data.notTyped),
    ),
    ...compactionPart(data, facts),
    ...parts(facts.turnRunning && copy.turnStops),
  ])
}

function fileRow(files: readonly string[], facts: Facts): StripRow {
  const shown = files.slice(0, isNarrow(facts) ? 1 : 3)
  const more = files.length - shown.length
  const names = `${shown.map(baseName).join(", ")}${more > 0 ? ` +${more}` : ""}`
  const text = files.length > 0 ? `${copy.files(files.length)}: ${names}` : copy.noFile
  return { ...factRow(copy.stays, parts(text)), cut: "ellipsis" }
}

/** Bash first, then the work that started after the point, then the queue. */
function workParts(data: StripData, facts: Facts, isStaged: boolean): Part[] {
  const work = parts(
    data.bash > 0 ? copy.bash(data.bash) : copy.noBash,
    data.agents > 0 && copy.agents(data.agents),
    data.jobs > 0 && copy.jobs(data.jobs),
    data.tasks > 0 && copy.tasks(data.tasks),
    data.timers > 0 && copy.timers(data.timers),
    data.peerMessages > 0 && copy.peerMessages(data.peerMessages),
  )
  if (facts.queued === 0) return work
  // The long text does not fit after 3 parts, and the CLI would cut it whole.
  const long = isStaged && work.length < 3
  const text = long ? copy.queuedAfter(facts.queued) : copy.queued(facts.queued)
  return [...work, { text, tone: "violet" }]
}

/** The gold line that takes row 5: nobody typed the target, or its image is lost. */
function warning(entry: IndexEntry, data: StripData): string | null {
  if (!entry.typed) return copy.nobodyTyped(entry.origin ?? "note")
  if (data.imagesLost > 1) return copy.imagesLost(data.imagesLost)
  if (data.imagesLost === 1)
    return copy.imageLost(Number(/\[Image (\d+)\]/.exec(entry.text)?.[1] ?? 1))
  return null
}

/** What a rewind to one entry removes and what stays: 5 rows, or 4 on a short screen. */
function rewindStrip(
  index: SessionIndex,
  entry: IndexEntry,
  facts: Facts,
  reads: IndexReads,
  draft?: string,
): StripRow[] {
  const data = reads.stripFor(index, entry.id)
  const warn = warning(entry, data)
  const top = [
    goesAwayRow(data, facts),
    reply(copy.first, data.firstLine),
    reply(copy.last, data.lastLine),
  ]
  if (isShort(facts)) {
    if (warn) return [...top, lineRow(warn, "gold")]
    const brief = parts(
      copy.filesShort(data.files.length),
      copy.bashShort(data.bash),
      data.agents > 0 && copy.agentsShort(data.agents),
      Boolean(draft) && copy.draft,
    )
    return [...top, factRow(copy.stays, brief)]
  }
  const work = workParts(data, facts, draft !== undefined)
  if (!warn) return [...top, fileRow(data.files, facts), factRow("", work)]
  const files = data.files.length > 0 ? copy.files(data.files.length) : copy.noFile
  const merged = [{ text: files }, ...work.filter(({ text }) => text !== copy.tasks(data.tasks))]
  return [...top, factRow(copy.stays, merged), lineRow(warn, "gold")]
}

// The undo

/**
 * What an undo takes away. `try`: the prompts after the last rewind, or after the
 * undo that brought this same chat back. `chat`: the chat that the last undo
 * brought back. `all`: the full chat, for an older removed chat.
 */
type Away = "try" | "chat" | "all" | "nothing"
function awayOf(index: SessionIndex, chat: RemovedChatInfo, reads: IndexReads) {
  const { counts } = reads.summaryFor(index, chat.removedChatId)
  const data = reads.stripFor(index, chat.removedChatId)
  const isNewest = shownRemoved(index)[0] === chat
  const isBack = isBackNow(index, chat.removedChatId)
  let away: Away = "all"
  if (data.laterPrompts === 0 && data.replies === 0) away = "nothing"
  else if (isBack) away = "try"
  else if (isNewest) away = chat.by === "undo" ? "chat" : "try"
  return { away, after: isBack ? ("undo" as const) : ("rewind" as const), counts, data }
}

function comesBackRow(chat: RemovedChatInfo, now: number, facts: Facts): StripRow {
  if (chat.noCounts) return factRow(copy.comesBack, parts(copy.removedAt(timeOf(chat.at, now))))
  const tools = !isNarrow(facts) && copy.toolCalls(chat.toolCalls)
  const size = [copy.prompts(chat.prompts), copy.replies(chat.replies), ...(tools ? [tools] : [])]
  const from = timeOf(chat.firstTs, now)
  if (chat.by === "undo" && from) {
    size[0] = `${copy.yourTry(from)}: ${size[0]}`
  } else if (from) {
    const to = isNarrow(facts) ? undefined : timeOf(chat.lastTs, now)
    size.push(copy.fromTo(size.pop() ?? "", from, to))
  }
  return factRow(copy.comesBack, parts(...size))
}

function undoStrip(list: ListState, chat: RemovedChatInfo, facts: Facts, reads: IndexReads) {
  const now = list.openedAt
  const { away, after, counts, data } = awayOf(list.index, chat, reads)
  const top = [
    comesBackRow(chat, now, facts),
    reply(copy.first, chat.firstText ?? ""),
    reply(copy.last, chat.lastText ?? ""),
  ]
  if (isShort(facts)) {
    const saved = away !== "nothing" && copy.savedShort(away === "try")
    return [...top, factRow(copy.stays, parts(copy.allFilesShort, saved))]
  }
  const sentence = (texts: string[], many: boolean): string[] => [
    ...texts.slice(0, -1),
    `${texts.at(-1)}. ${copy.savedFirst(many)}`,
  ]
  const tools = facts.columns >= 100 ? [copy.toolCalls(data.toolCalls)] : []
  const replies = copy.replies(data.replies)
  let goes: string[]
  if (away === "nothing") goes = [copy.noNewTry(after)]
  else if (away === "chat") {
    goes = sentence([copy.range(counts.firstNumber, counts.lastNumber), replies, ...tools], true)
  } else {
    const name = away === "try" ? copy.yourTry(timeOf(counts.firstTs, now)) : copy.yourChatNow
    const size = `${name}: ${copy.prompts(data.laterPrompts)}`
    goes = isNarrow(facts) ? [`${size}, ${replies}`] : sentence([size, replies, ...tools], false)
  }
  const changed = away === "try" && !isNarrow(facts) ? data.files.length : 0
  const stays = changed > 0 ? copy.editedAfter(changed, after) : copy.allFiles
  return [...top, factRow(copy.goesAway, parts(...goes)), factRow(copy.stays, parts(stays))]
}

// Title and key row

/** The title of an error. It takes the place of the title, so the height is the same. */
function errorTitle(error: CommitError | "unread", act: "rewind" | "undo", number?: number): Title {
  switch (error) {
    case "changed":
      return { text: copy.errorChanged(act), tone: "error" }
    case "save":
      return { text: copy.errorSave(act), tone: "error" }
    case "busy":
      return { text: copy.errorBusy(act), tone: "error" }
    case "unread":
      return { text: copy.removedUnread, tone: "warn" }
    case "gone":
      return { text: act === "undo" ? copy.errorGoneUndo : copy.errorGone(number), tone: "warn" }
  }
}
/** `6/9`. A record that nobody typed has the number of the prompt before it. */
function position(index: SessionIndex, entry: IndexEntry): string {
  const number = entry.number ?? promptBefore(index, entry)?.number ?? 0
  return `${number}/${index.promptCount}`
}
/** `to prompt 6 of 9`, or `to 10:05, after prompt 5 of 9`. */
function targetText(index: SessionIndex, entry: IndexEntry, now: number): string {
  if (entry.number !== null) return copy.toPrompt(entry.number, index.promptCount)
  const after = promptBefore(index, entry)?.number ?? 0
  return copy.toRecord(timeOf(entry.ts, now), after, index.promptCount)
}

type KeyRow = RewindPanelView["keyRow"]
const pairsOnly = (pairs: readonly KeyPair[]): KeyRow => ({ pairs })
const textOnly = (question: string): KeyRow => ({ question, pairs: [] })

function listKeys(list: ListState, item: ListItem | undefined, facts: Facts): KeyRow {
  if (list.question === "undo-turn") return { question: copy.askStop, pairs: keys.askStopUndo }
  if (list.error === "gone") return pairsOnly(keys.gone)
  if (item?.kind === "removed") {
    if (facts.compacting) return textOnly(copy.compacting)
    if (list.error) return pairsOnly(list.olderOpen ? keys.tryAgainOlder : keys.tryAgainList)
    return pairsOnly(list.olderOpen ? keys.removedOlder : keys.removed)
  }
  if (item?.kind === "older") return pairsOnly(keys.olderRow)
  if (!item) return pairsOnly(list.filter ? keys.noMatch : keys.close)
  const more = item.kind === "prompt"
  return pairsOnly(list.filter ? keys.filter(more) : keys.list(list.showAll, more))
}

// The view of each state

function listTitle(
  list: ListState,
  item: ListItem | undefined,
  items: readonly ListItem[],
  hidden: string,
  facts: Facts,
): Title {
  if (list.error) return errorTitle(list.error, "undo")
  const removed = shownRemoved(list.index)
  const running = facts.turnRunning && copy.turnRunning
  const where = (): string | undefined => {
    if (list.olderOpen) {
      const at = removed.findIndex((chat) => chat.removedChatId === list.selectedId)
      const number = at < 0 ? "" : `${removed.length - at}/${removed.length}`
      return title(copy.removedChats, number)
    }
    if (item?.kind === "removed") return copy.removedChat
    if (item?.kind === "older") return copy.olderTitle
    const entry = item && findEntry(list.index, list.selectedId)
    return entry && position(list.index, entry)
  }
  const isText = list.filter && !isNumberFilter(list)
  const text = title(
    copy.rewind,
    where(),
    running,
    list.showAll && !list.olderOpen && copy.all(list.index.entries.length),
    list.filter && copy.filter(list.filter),
    isText && copy.found(items.length),
    hidden,
  )
  return { text, tone: "normal" }
}

function listView(list: ListState, facts: Facts, reads: IndexReads): RewindPanelView {
  const items = listItems(list, isNarrow(facts), reads)
  const size = isShort(facts) ? 3 : 5
  const selected = items.findIndex((item) => item.id === list.selectedId)
  const item = items[selected]
  const top = windowTop(list, selected, items.length, size)
  const shown = items.slice(top, top + size)
  const real = (some: readonly ListItem[]): number =>
    some.filter(({ kind }) => kind !== "compaction").length
  const above = real(items.slice(0, top))
  const below = real(items.slice(top + size))
  const hidden = [above > 0 && `↑${above}`, below > 0 && `↓${below}`].filter(Boolean).join(" ")
  const rows = shown.map(({ row }) => row())
  if (items.length === 0 && list.filter)
    rows.push({ kind: "message", text: copy.noMatch(oneLine(list.filter)) })

  const entry = findEntry(list.index, list.selectedId)
  const chat = shownRemoved(list.index).find((c) => c.removedChatId === list.selectedId)
  let strip: StripRow[] = []
  if (item && entry) strip = rewindStrip(list.index, entry, facts, reads)
  else if (item && chat) strip = undoStrip(list, chat, facts, reads)
  return {
    title: listTitle(list, item, items, hidden, facts),
    rows,
    ...(item && { selected: selected - top }),
    strip,
    keyRow: listKeys(list, item, facts),
  }
}

/** The size of a question that names the loss: the prompts and the replies that go away. */
function askMany(index: SessionIndex, entry: IndexEntry | undefined, reads: IndexReads): string {
  if (!entry) return copy.askMany(0, 0)
  const data = reads.stripFor(index, entry.id)
  return copy.askMany(data.laterPrompts + (entry.typed ? 1 : 0), data.replies)
}

function actionsView(state: ActionsState, facts: Facts, reads: IndexReads): RewindPanelView {
  const { index, selectedId } = state.from
  const entry = findEntry(index, selectedId)
  // Only 2 actions are in this build.
  const isStop = state.action > 0
  const keyRow = (): KeyRow => {
    if (state.question === "turn") return { question: copy.askStop, pairs: keys.askStopRewind }
    if (state.question === "many")
      return { question: askMany(index, entry, reads), pairs: keys.askNothing }
    if (state.error === "gone") return pairsOnly(keys.gone)
    if (!isStop) return pairsOnly(keys.actionEdit)
    if (facts.compacting) return textOnly(copy.compacting)
    return pairsOnly(state.error ? keys.tryAgain : keys.actionStop)
  }
  const head = title(
    copy.rewind,
    entry && position(index, entry),
    facts.turnRunning && copy.turnRunning,
  )
  return {
    title: state.error
      ? errorTitle(state.error, "rewind", entry?.number ?? undefined)
      : { text: head, tone: "normal", ...(entry && { tail: promptText(index, entry, reads) }) },
    rows: [
      { kind: "action", id: "edit", ...copy.actionEdit },
      { kind: "action", id: "stop", ...copy.actionStop },
    ],
    selected: isStop ? 1 : 0,
    strip: entry ? rewindStrip(index, entry, facts, reads) : [],
    keyRow: keyRow(),
    ...(isStop && { guardsEnter: true }),
  }
}

function stagedKeys(state: StagedState, facts: Facts, reads: IndexReads): KeyRow {
  const stops = state.mode === "stop"
  const entry = findEntry(state.from.index, state.targetId)
  if (state.error === "gone") return pairsOnly(keys.gone)
  if (state.question === "empty") return textOnly(copy.emptyText)
  if (facts.compacting) return textOnly(copy.compacting)
  switch (state.question) {
    case "same":
      return { question: copy.askSame, pairs: keys.askSend }
    case "turn":
      return { question: copy.askStop, pairs: stops ? keys.askStopRewind : keys.askStopSend }
    case "many": {
      const question = askMany(state.from.index, entry, reads)
      return { question, pairs: stops ? keys.askNothing : keys.askSend }
    }
    case null:
      if (state.error) return pairsOnly(keys.tryAgain)
      return pairsOnly(facts.turnRunning ? keys.stagedRunning : keys.staged)
  }
}

function stagedView(state: StagedState, facts: Facts, reads: IndexReads): RewindPanelView {
  const { index, openedAt, draft, kept } = state.from
  const entry = findEntry(index, state.targetId)
  const text = kept.get(state.targetId)
  const isEdited = text !== undefined && text !== state.original
  // The time and the word `edited` give way first when the title is long.
  const hasTime = entry?.typed && facts.columns >= (facts.turnRunning ? 90 : 60)
  const gone = state.error === "gone"
  const blank: StripRow = { parts: [], cut: "parts" }
  const goneStrip = [lineRow(copy.goneWhy), lineRow(copy.goneKept), blank, blank, blank]
  let strip: StripRow[] = []
  if (gone) strip = goneStrip.slice(0, isShort(facts) ? 4 : 5)
  else if (entry) strip = rewindStrip(index, entry, facts, reads, draft.text)
  return {
    title: state.error
      ? errorTitle(state.error, "rewind", entry?.number ?? undefined)
      : {
          text: title(
            entry ? `${copy.stagedHead} ${targetText(index, entry, openedAt)}` : copy.stagedHead,
            hasTime && timeOf(entry.ts, openedAt),
            copy.nothingRemoved,
            facts.turnRunning && copy.turnRunning,
            isEdited && !isNarrow(facts) && copy.edited,
          ),
          tone: "normal",
        },
    strip,
    ...(draft.text && !isShort(facts) && { draftRow: oneLine(draft.text) }),
    keyRow: stagedKeys(state, facts, reads),
    guardsEnter: true,
  }
}

const emptyView = (text: string, pairs: readonly KeyPair[]): RewindPanelView => ({
  title: { text, tone: "normal" },
  strip: [],
  keyRow: { pairs },
})

/**
 * The full view of one state. `marker` is not in it, because it needs the time
 * of the act: the flow adds `buildMarker` to the view before the write.
 */
export function buildView(
  state: State,
  facts: Facts,
  reads: IndexReads = INDEX_READS,
): RewindPanelView {
  switch (state.kind) {
    case "closed":
      return emptyView("", [])
    case "loading":
      return { ...emptyView(title(copy.rewind, copy.loading), keys.close), rows: [] }
    case "list":
      return listView(state, facts, reads)
    case "actions":
      return actionsView(state, facts, reads)
    case "staged":
      return stagedView(state, facts, reads)
    case "committing": {
      const view = buildView(state.from, facts, reads)
      return state.stopping ? { ...view, keyRow: { busy: copy.stopping, pairs: [] } } : view
    }
    case "waiting": {
      if (!state.draft.text) return emptyView("", [])
      const waits = isNarrow(facts) ? copy.waitsShort : copy.waits
      return {
        ...emptyView("", []),
        draftRow: oneLine(state.draft.text),
        keyRow: textOnly(waits(state.number)),
      }
    }
  }
}

// The marker

/** The names for the note: 20 at most, then the count of the others. */
function noteNames(files: readonly string[]): string {
  const names = files.slice(0, NOTE_FILES).join(", ")
  return files.length > NOTE_FILES ? copy.andMore(names, files.length - NOTE_FILES) : names
}
/** The note ends with the time, so 2 notes are never the same text. */
const note = (texts: (string | false)[], act: "rewind" | "undo", at: Date): string =>
  [...texts, copy.noteTime(act, `${clock(at)}:${pad2(at.getSeconds())}`)].filter(Boolean).join(" ")

/** The last typed prompt that stays, with the first line of its own reply. */
function lastKept(index: SessionIndex, target: IndexEntry, reads: IndexReads): string {
  const kept = promptBefore(index, target)
  if (!kept) return copy.startsAgain
  const data = reads.stripFor(index, kept.id)
  // With no reply of its own, the first line belongs to a later prompt.
  const hasReply = data.replies > reads.stripFor(index, target.id).replies
  const text = promptText(index, kept, reads)
  return copy.quote(kept.number ?? 0, text, hasReply ? oneLine(data.firstLine) : "")
}

function stayingFiles(data: StripData): string {
  const [only] = data.files
  if (only === undefined)
    return data.bash > 0 ? title(copy.noFileAfter, copy.bash(data.bash)) : copy.noFileAfter
  return data.files.length === 1
    ? copy.editedFile(baseName(only))
    : copy.editedFiles(data.files.length)
}

function rewindMarker(
  list: ListState,
  target: IndexEntry,
  stops: boolean,
  at: Date,
  reads: IndexReads,
): RewindMarkerData {
  const { index } = list
  const now = at.getTime()
  const data = reads.stripFor(index, target.id)
  const { counts } = reads.summaryFor(index, target.id)
  const last = index.promptCount
  const before = promptBefore(index, target)?.number ?? 0
  const first = target.number ?? before + 1
  const hasPrompts = first <= last
  const from = timeOf(target.ts, now)
  const to = timeOf(counts.lastTs, now)
  const gone = [
    hasPrompts && copy.range(first, last),
    data.replies > 0 && copy.replies(data.replies),
  ].filter(Boolean)
  const what = gone.length > 0 ? `${gone.join(" and ")} above` : copy.chatAfter(from)
  const times = to && to !== from ? `${from} to ${to}` : from
  const point =
    target.number === null
      ? copy
          .toRecord(from, before, last)
          .replace(/^to /, "")
          .replace(/ of \d+$/, "")
      : `prompt ${target.number}`
  return {
    title: title(
      `${copy.rewoundHead} ${targetText(index, target, now)}`,
      clock(at),
      stops && copy.nothingSent,
    ),
    rows: [
      { label: copy.removed, text: `${what} (${times}). ${copy.noLonger}` },
      { label: copy.lastKept, text: lastKept(index, target, reads) },
      {
        label: copy.stays,
        text: `${stayingFiles(data)}. ${stops ? copy.toldLater : copy.told}`,
      },
    ],
    tail: copy.undoBack,
    note: note(
      [
        copy.noteRewind(point),
        hasPrompts ? copy.noteRemoved(first, last) : copy.noteRemovedAfter,
        data.files.length > 0 && copy.noteFiles(noteNames(data.files)),
      ],
      "rewind",
      at,
    ),
  }
}

function undoMarker(
  list: ListState,
  chat: RemovedChatInfo,
  at: Date,
  reads: IndexReads,
): RewindMarkerData {
  const now = at.getTime()
  const { away, after, counts, data } = awayOf(list.index, chat, reads)
  const hasNumbers = !chat.noCounts && chat.firstNumber > 0
  const from = chat.noCounts ? "" : timeOf(chat.firstTs, now)
  const unknown = copy.removedAt(timeOf(chat.at, now))
  let isBack = copy.isBack(unknown)
  if (from && chat.by === "undo") isBack = copy.isBack(copy.yourTry(from))
  else if (from) isBack = copy.chatIsBack(from, timeOf(chat.lastTs, now))

  const removed = (): { text: string; tail?: string } => {
    const start = timeOf(counts.firstTs, now)
    switch (away) {
      case "nothing":
        return { text: copy.noNewTry(after) }
      case "try": {
        const text = copy.tryGone(start, data.laterPrompts, data.replies)
        return { text: `${text} ${copy.noLonger}`, tail: copy.undoAgain }
      }
      case "chat": {
        const range = copy.range(counts.firstNumber, counts.lastNumber)
        const text = `${range} and ${copy.replies(data.replies)} above.`
        return { text: `${text} ${copy.noLonger}`, tail: copy.undoBack }
      }
      case "all": {
        const end = timeOf(counts.lastTs, now)
        const text = copy.chatGone(start, end, data.laterPrompts, data.replies)
        return { text: `${text} ${copy.noLonger}`, tail: copy.undoBackIt }
      }
    }
  }
  const { text, tail } = removed()
  const range = hasNumbers ? copy.range(chat.firstNumber, chat.lastNumber) : unknown
  const last = chat.lastText ? ` ${copy.lastReply(oneLine(chat.lastText))}` : ""
  const changed = away === "try" ? data.files.length : 0
  return {
    title: title(copy.undoHead, isBack, clock(at)),
    rows: [
      { label: copy.back, text: `${range}.${last}` },
      { label: copy.removed, text },
      {
        label: copy.stays,
        text: `${copy.allFiles}. ${changed > 0 ? copy.toldChanged(changed) : copy.told}`,
      },
    ],
    ...(tail && { tail }),
    note: note(
      [
        copy.noteUndo(hasNumbers ? copy.noteBack(chat.firstNumber, chat.lastNumber) : unknown),
        data.files.length > 0 && copy.noteUndoFiles(noteNames(data.files)),
      ],
      "undo",
      at,
    ),
  }
}

/**
 * The marker for the act of this state, at the time of the act. Call it with the
 * index from BEFORE the act. A state with no act gives an empty marker.
 */
export function buildMarker(
  state: State,
  at: Date,
  reads: IndexReads = INDEX_READS,
): RewindMarkerData {
  const from = state.kind === "committing" ? state.from : state
  const none: RewindMarkerData = { title: "", rows: [] }
  if (from.kind === "list") {
    const chat = shownRemoved(from.index).find((c) => c.removedChatId === from.selectedId)
    return chat ? undoMarker(from, chat, at, reads) : none
  }
  if (from.kind !== "staged" && from.kind !== "actions") return none
  const list = from.from
  const entry = findEntry(list.index, from.kind === "staged" ? from.targetId : list.selectedId)
  let stops = from.kind === "actions" || from.mode === "stop"
  if (state.kind === "committing") stops = state.act === "stop"
  return entry ? rewindMarker(list, entry, stops, at, reads) : none
}
