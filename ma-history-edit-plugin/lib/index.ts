/**
 * The session index of the rewind screen: the list of prompts, and for each
 * prompt the facts of what a rewind to it takes away (spec 9).
 *
 * Pure: raw records in, plain data out. One pass over the records keeps
 * running sums and stores a copy of them at each user record, so the facts of
 * a range are the difference of 2 copies. The records come from a file, so
 * each field is checked before use.
 */

import type { SidebandApi } from "@minimal-agent/core/plugin-api/types/sideband"

import type {
  IndexEntry,
  RemovedChatInfo,
  RemovedSummary,
  RewindExpect,
  SessionIndex,
  StripData,
} from "./rewind-types.ts"

type Fields = Record<string, unknown>
type Word = NonNullable<IndexEntry["origin"]>
/** The slice of `ctx.sideband` that tells which tag starts a text. */
type TagReader = Pick<SidebandApi, "leadingKind" | "kindInfo">

/** Work of a tool call. It counts only when the call did not fail. */
type Work =
  | { kind: "file"; path: string }
  | { kind: "agents" | "jobs" | "tasks" | "timers" | "peerMessages"; count: number }

/** The running sums before one record. */
interface Mark {
  /** The records that core counts in `countTail`: see {@link COUNTED}. */
  records: number
  prompts: number
  notTyped: number
  replies: number
  toolCalls: number
  bash: number
  compactions: number
  /** The length of {@link Sums.work}. */
  work: number
  /** The context size of the last reply. Null before a reply and after a compaction. */
  tokens: number | null
}

/** The content of `SessionIndex.sums`. Plain data, with no `undefined`. */
interface Sums {
  /** The sums before each entry, in the order of `entries`. */
  marks: Mark[]
  /** The number of images in each entry. */
  images: number[]
  end: Mark
  /** The `ts` of the last counted record. */
  lastTs: string | null
  /** The first line and the last line of each reply. */
  replies: { first: string; last: string }[]
  /** In the order of the calls. Null for a call that failed. */
  work: (Work | null)[]
  /** The last `history_edit` or `history_restore` record. */
  audit: {
    kind: "edit" | "restore"
    savedSid: string
    /** The removed chat that an undo brought back. Empty for a rewind. */
    restoredFrom: string
    mark: Mark
    entry: number
  } | null
  contextWindow: number | null
}

/** A part of the active chat, from a mark to the end. */
interface Range {
  from: Mark
  /** The index of the first entry in the range. */
  entry: number
  /** The entry that the rewind goes to. Null for an undo. */
  target: IndexEntry | null
}

/** Rule 6 of spec 5.2. Core counts the same 4 kinds, or it refuses each act as `changed`. */
const COUNTED = new Set(["user", "assistant", "tool_result", "compact"])
/** Records that another part of the host writes at any time. They end no tool round. */
const ASIDE = new Set(["note", "control_action"])
const TYPED_SOURCES = new Set(["user", "command", "expand"])

/** The limit of one stored line. No row of the screen is longer. */
const LINE_MAX = 400
const SUMMARY_MAX = 200

const START: Mark = {
  records: 0,
  prompts: 0,
  notTyped: 0,
  replies: 0,
  toolCalls: 0,
  bash: 0,
  compactions: 0,
  work: 0,
  tokens: null,
}

const fieldsOf = (value: unknown): Fields =>
  typeof value === "object" && value !== null ? (value as Fields) : {}
const stringOf = (value: unknown): string => (typeof value === "string" ? value : "")
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

/** The content blocks of a record. An old record can have a string. */
function blocksOf(content: unknown): Fields[] {
  if (typeof content === "string") return [{ type: "text", text: content }]
  return listOf(content).map(fieldsOf)
}

/** Cut a text to `max` characters, never in the middle of a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text
  const code = text.charCodeAt(max - 1)
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max)
}

// The prompts

/**
 * A block that the harness wrote. A block of an old session has no mark, so the
 * tag at its start tells it. An inline tag, such as a paste, is a part of typed text.
 */
function isHarnessBlock(block: Fields, tags: TagReader | undefined): boolean {
  if (block.sideband !== undefined && block.sideband !== null) return true
  const kind = tags?.leadingKind(stringOf(block.text))
  const info = kind === undefined ? undefined : tags?.kindInfo(kind)
  return info !== undefined && info.direction === "to-model" && info.placement !== "inline"
}

/** The text of a user record with no harness blocks. */
function promptText(content: unknown, tags: TagReader | undefined): string {
  return blocksOf(content)
    .filter((block) => block.type === "text" && !isHarnessBlock(block, tags))
    .map((block) => stringOf(block.text))
    .join("\n")
}

/** A record with no id gets one from its place. Core cannot rewind to it. */
const idOf = (record: Fields, entry: number): string => stringOf(record.id) || `no-id-${entry}`

/** The writer of an injected text, from the text itself. Null for all other text. */
function wordOfText(text: string): Word | null {
  const start = text.trimStart()
  if (start.startsWith("intercom: ")) return "peer"
  if (start.startsWith("Background job ")) return "note"
  if (/^\d+ sub-agents finished:/.test(start)) return "agent"
  if (!start.startsWith("Sub-agent ")) return null
  const line = start.split("\n", 1)[0] ?? ""
  return / finished|^Sub-agent (?:mailbox alert|update): ?|^Sub-agent \S+ \(.*\) (?:failed:|was stopped)/.test(
    line,
  )
    ? "agent"
    : null
}

/** The writer of an injected record, from the label of the host. */
function wordOfLabel(label: string): Word {
  if (label.startsWith("cron:")) return "timer"
  if (label === "intercom") return "peer"
  return /^subagents?:/.test(label) ? "agent" : "note"
}

/**
 * Who wrote a user record: null for a person. The `origin` field wins. A
 * record with no `origin` gets the guess of spec 9.3.
 */
function writerOf(record: Fields, text: string, images: number, afterTool: boolean): Word | null {
  const origin = fieldsOf(record.origin)
  if (typeof origin.source === "string") {
    if (TYPED_SOURCES.has(origin.source)) return null
    if (typeof origin.injectSource === "string") return wordOfLabel(origin.injectSource)
    return wordOfText(text) ?? "note"
  }
  if (text.trim() === "" && images === 0) return "note"
  return wordOfText(text) ?? (afterTool ? "note" : null)
}

// The replies and the tool calls

/** The first and the last line of a reply, or null for a record with no text. */
function linesOf(blocks: readonly Fields[]): { first: string; last: string } | null {
  const texts = blocks
    .filter((block) => block.type === "text")
    .map((block) => stringOf(block.text).trim())
    .filter((text) => text !== "")
  const first = texts[0]
  const last = texts.at(-1)
  if (first === undefined || last === undefined) return null
  return {
    first: cut((first.split("\n", 1)[0] ?? "").trimEnd(), LINE_MAX),
    last: cut(last.slice(last.lastIndexOf("\n") + 1).trimStart(), LINE_MAX),
  }
}

/** The number of tasks that one `Task` call adds. */
function tasksAdded(input: Fields): number {
  if (input.action === "add") return 1
  if (input.action !== "add_many" && input.action !== "replace_plan") return 0
  const children = listOf(input.tasks).map((task) => listOf(fieldsOf(task).children).length)
  return listOf(input.titles).length + children.reduce((sum, count) => sum + 1 + count, 0)
}

function workOf(name: unknown, input: Fields): Work | null {
  switch (name) {
    case "Edit":
    case "Write": {
      const path = stringOf(input.file_path)
      return path === "" ? null : { kind: "file", path }
    }
    case "SubAgentsSpawnAgent":
      return { kind: "agents", count: 1 }
    case "BackgroundRun":
      return { kind: "jobs", count: 1 }
    case "ScheduleCronCreate":
      return { kind: "timers", count: 1 }
    case "IntercomSend":
      return { kind: "peerMessages", count: 1 }
    case "Task": {
      const count = tasksAdded(input)
      return count === 0 ? null : { kind: "tasks", count }
    }
    default:
      return null
  }
}

/** The context size of a reply, as the status bar counts it. Null when it is not known. */
function tokensOf(usage: unknown): number | null {
  const fields = fieldsOf(usage)
  const sum = [
    fields.input_tokens,
    fields.cache_read_input_tokens,
    fields.cache_creation_input_tokens,
  ].reduce<number>((total, n) => total + (typeof n === "number" ? n : 0), 0)
  return Number.isFinite(sum) && sum > 0 ? sum : null
}

// The index

/** The facts that no record has. */
interface IndexOptions {
  /** The window of the model in tokens. Without it the strips have no context percent. */
  contextWindow?: number
  /** `ctx.sideband`. Without it, a harness block with no mark counts as typed text. */
  sideband?: TagReader
}

/**
 * Build the index of a session in one pass.
 *
 * @param records - The raw records, oldest first
 * @param removed - The removed chats, newest first
 * @param opts - The facts that no record has
 * @returns The index. `entries` is oldest first and has each user record
 */
export function buildIndex(
  records: readonly unknown[],
  removed: readonly RemovedChatInfo[],
  opts?: IndexOptions,
): SessionIndex {
  const now: Mark = { ...START }
  const entries: IndexEntry[] = []
  const compactions: { ts: string; beforeEntry: number }[] = []
  const window = opts?.contextWindow
  const sums: Sums = {
    marks: [],
    images: [],
    end: now,
    lastTs: null,
    replies: [],
    work: [],
    audit: null,
    contextWindow: window !== undefined && Number.isFinite(window) && window > 0 ? window : null,
  }
  /** The place in `sums.work` of each call that has no result yet. */
  const open = new Map<string, number>()
  let afterTool = false

  const addUser = (record: Fields, ts: string): void => {
    const text = promptText(record.content, opts?.sideband)
    const images = blocksOf(record.content).filter((block) => block.type === "image").length
    const origin = writerOf(record, text, images, afterTool)
    sums.marks.push({ ...now })
    sums.images.push(images)
    if (origin === null) now.prompts++
    else now.notTyped++
    entries.push({
      id: idOf(record, entries.length),
      ts,
      typed: origin === null,
      origin,
      number: origin === null ? now.prompts : null,
      text,
      tools: 0,
      plus: 0,
    })
  }

  const addAssistant = (record: Fields): void => {
    const blocks = blocksOf(record.content)
    for (const block of blocks) {
      if (block.type !== "tool_use") continue
      now.toolCalls++
      if (block.name === "Bash") now.bash++
      const work = workOf(block.name, fieldsOf(block.input))
      if (!work) continue
      if (typeof block.id === "string") open.set(block.id, now.work)
      sums.work.push(work)
      now.work++
    }
    const lines = linesOf(blocks)
    if (lines) {
      sums.replies.push(lines)
      now.replies++
    }
    now.tokens = tokensOf(record.usage) ?? now.tokens
  }

  for (const raw of records) {
    const record = fieldsOf(raw)
    const kind = stringOf(record.kind)
    const ts = stringOf(record.ts)
    switch (kind) {
      case "user":
        addUser(record, ts)
        break
      case "assistant":
        addAssistant(record)
        break
      case "tool_result": {
        const id = stringOf(record.tool_use_id)
        const place = open.get(id)
        if (place !== undefined && record.isError === true) sums.work[place] = null
        open.delete(id)
        break
      }
      case "compact":
        compactions.push({ ts, beforeEntry: entries.length })
        now.compactions++
        now.tokens = null
        break
      case "history_edit":
      case "history_restore": {
        const edit = kind === "history_edit"
        sums.audit = {
          kind: edit ? "edit" : "restore",
          savedSid: stringOf(edit ? record.backupSid : record.savedAs),
          restoredFrom: edit ? "" : stringOf(record.restoredFrom),
          mark: { ...now },
          entry: entries.length,
        }
        break
      }
      default:
        break
    }
    if (COUNTED.has(kind)) {
      now.records++
      sums.lastTs = ts || null
    }
    if (!ASIDE.has(kind)) afterTool = kind === "tool_result"
  }

  addCounts(entries, sums)
  return { entries, promptCount: now.prompts, compactions, removed, sums }
}

/**
 * Set `tools` and `plus` of each entry. A typed prompt counts to the next typed
 * prompt, and a record that nobody typed counts to the next record.
 */
function addCounts(entries: readonly IndexEntry[], sums: Sums): void {
  let nextTyped = sums.end
  let next = sums.end
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    const mark = sums.marks[i]
    if (!entry || !mark) continue
    const end = entry.typed ? nextTyped : next
    entry.tools = end.toolCalls - mark.toolCalls
    if (entry.typed) {
      entry.plus = end.notTyped - mark.notTyped
      nextTyped = mark
    }
    next = mark
  }
}

// The facts of a range

const sumsOf = (index: SessionIndex): Sums | undefined => index.sums as Sums | undefined

/**
 * True when the last undo brought this removed chat back. Then the active chat is
 * that chat, with only the records after the undo.
 */
export function isBackNow(index: SessionIndex, removedChatId: string): boolean {
  const from = sumsOf(index)?.audit?.restoredFrom
  const chat = index.removed.find((item) => item.removedChatId === removedChatId)
  return chat !== undefined && Boolean(from) && from === chat.backupSid
}

/**
 * The range that goes away for an id: from a prompt to the end, or for a
 * removed chat the part of the active chat that the undo replaces.
 *
 * @returns Undefined for a known id of an index with no sums
 * @throws Error when the index does not have the id
 */
function rangeOf(index: SessionIndex, id: string): Range | undefined {
  const sums = sumsOf(index)
  const entry = index.entries.findIndex((item) => item.id === id)
  const target = index.entries[entry]
  if (target) {
    const from = sums?.marks[entry]
    return from && { from, entry, target }
  }
  const chat = index.removed.find((item) => item.removedChatId === id)
  if (!chat) throw new Error(`The session index has no id "${id}"`)
  if (!sums) return undefined
  const { audit } = sums
  if (audit && isBackNow(index, id)) return { from: audit.mark, entry: audit.entry, target: null }
  if (chat === index.removed[0] && audit && audit.savedSid === chat.backupSid) {
    // After a rewind, the new try is all that came after its record.
    if (audit.kind === "edit") return { from: audit.mark, entry: audit.entry, target: null }
    // After an undo, the two chats are the same before the first prompt of the saved one.
    const first = index.entries.findIndex(
      (item) => item.number !== null && item.number === chat.firstNumber,
    )
    const from = sums.marks[first]
    if (from) return { from, entry: first, target: null }
  }
  return { from: START, entry: 0, target: null }
}

/**
 * What a rewind to a prompt removes, and what stays. For a `removedChatId`:
 * what its undo removes from the active chat, and then `laterPrompts` is the
 * number of all removed prompts.
 *
 * @throws Error when the index does not have the id
 */
export function stripFor(index: SessionIndex, id: string): StripData {
  const strip: StripData = {
    laterPrompts: 0,
    replies: 0,
    toolCalls: 0,
    notTyped: 0,
    firstLine: "",
    lastLine: "",
    files: [],
    bash: 0,
    agents: 0,
    jobs: 0,
    tasks: 0,
    timers: 0,
    peerMessages: 0,
    compactionInRange: false,
    contextIsEstimate: false,
    imagesLost: 0,
  }
  const range = rangeOf(index, id)
  const sums = sumsOf(index)
  if (!range || !sums) return strip

  const { from, target } = range
  const { end } = sums
  strip.laterPrompts = end.prompts - from.prompts - (target?.typed === true ? 1 : 0)
  strip.notTyped = end.notTyped - from.notTyped - (target?.typed === false ? 1 : 0)
  strip.replies = end.replies - from.replies
  strip.toolCalls = end.toolCalls - from.toolCalls
  strip.bash = end.bash - from.bash
  strip.firstLine = sums.replies[from.replies]?.first ?? ""
  strip.lastLine = strip.replies > 0 ? (sums.replies.at(-1)?.last ?? "") : ""

  const files = new Set<string>()
  for (let i = from.work; i < sums.work.length; i++) {
    const work = sums.work[i]
    if (!work) continue
    if (work.kind === "file") files.add(work.path)
    else strip[work.kind] += work.count
  }
  strip.files = [...files]

  strip.compactionInRange = end.compactions > from.compactions
  // The old value is from before the compaction, so it is not exact now.
  strip.contextIsEstimate = strip.compactionInRange
  if (sums.contextWindow !== null) {
    const percent = (tokens: number): number =>
      Math.round((tokens * 100) / (sums.contextWindow ?? 1))
    if (end.tokens !== null) strip.contextBefore = percent(end.tokens)
    // After an undo, the context is the one of the removed chat, which is not in these records.
    if (target && from.tokens !== null) strip.contextAfter = percent(from.tokens)
  }
  if (target) strip.imagesLost = sums.images[range.entry] ?? 0
  return strip
}

/**
 * The state of the tail that core compares before the act (rule 6 of spec
 * 5.2). For a prompt: from its record to the end. For a removed chat: from the
 * last `history_edit` or `history_restore` record to the end.
 *
 * @throws Error when the index does not have the id
 */
export function expectFor(index: SessionIndex, id: string): RewindExpect {
  const range = rangeOf(index, id)
  const sums = sumsOf(index)
  if (!range || !sums) return { tailRecords: 0, lastTs: null }
  const from = range.target ? range.from : (sums.audit?.mark ?? START)
  const tailRecords = sums.end.records - from.records
  return { tailRecords, lastTs: tailRecords > 0 ? sums.lastTs : null }
}

/**
 * The counts of the part that the act removes, with the first line of its
 * first reply and the last line of its last reply.
 *
 * @throws Error when the index does not have the id
 */
export function summaryFor(index: SessionIndex, id: string): RemovedSummary {
  const range = rangeOf(index, id)
  const sums = sumsOf(index)
  if (!range || !sums) {
    return {
      counts: {
        prompts: 0,
        replies: 0,
        toolCalls: 0,
        firstTs: "",
        lastTs: "",
        firstNumber: 0,
        lastNumber: 0,
      },
    }
  }
  const { from, entry } = range
  const { end } = sums
  const prompts = end.prompts - from.prompts
  const lastTs = end.records > from.records ? (sums.lastTs ?? "") : ""
  const { firstLine, lastLine } = stripFor(index, id)
  return {
    counts: {
      prompts,
      replies: end.replies - from.replies,
      toolCalls: end.toolCalls - from.toolCalls,
      firstTs: index.entries[entry]?.ts ?? lastTs,
      lastTs,
      firstNumber: prompts > 0 ? from.prompts + 1 : 0,
      lastNumber: prompts > 0 ? end.prompts : 0,
    },
    ...(firstLine !== "" && { firstText: cut(firstLine, SUMMARY_MAX) }),
    ...(lastLine !== "" && { lastText: cut(lastLine, SUMMARY_MAX) }),
  }
}

/**
 * The exact text of one prompt, with no harness blocks and no images.
 *
 * @throws Error when no user record has the id
 */
export function fullText(records: readonly unknown[], id: string, sideband?: TagReader): string {
  let entry = 0
  for (const raw of records) {
    const record = fieldsOf(raw)
    if (record.kind !== "user") continue
    if (idOf(record, entry) === id) return promptText(record.content, sideband)
    entry++
  }
  throw new Error(`The session has no prompt with the id "${id}"`)
}
