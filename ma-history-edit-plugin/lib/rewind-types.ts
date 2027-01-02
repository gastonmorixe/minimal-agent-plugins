/**
 * The types inside the new rewind flow: the state machine, the session index
 * and the effects. The state of the old flow stays in `state.ts`.
 *
 * The first block has the shape of the core types of the `sessionsWrite`
 * capability. This plugin keeps its own structural copy, as `host-types.ts`
 * does, because the public capability types do not have them yet.
 */

/** What the caller saw in the session file. Core refuses the act when it changed. */
export interface RewindExpect {
  tailRecords: number
  lastTs: string | null
}

/** The size of a removed part of the chat. */
export interface RemovedCounts {
  prompts: number
  replies: number
  toolCalls: number
  firstTs: string
  lastTs: string
  firstNumber: number
  lastNumber: number
}

/** The counts of a removed part, with its first and last text (200 characters maximum). */
export interface RemovedSummary {
  counts: RemovedCounts
  firstText?: string
  lastText?: string
}

/** The note for the model after the act. */
export interface RewindNote {
  firstRemoved: number
  lastRemoved: number
  filesThatStay: readonly string[]
  text?: string
}

/** One removed chat that an undo can bring back. */
export interface RemovedChatInfo extends RemovedCounts {
  removedChatId: string
  by: "rewind" | "undo"
  at: string
  firstText?: string
  lastText?: string
  bytes?: number
  backupSid: string
  backupOfSid: string
  /** True when the 7 count fields are empty, because nobody counted. */
  noCounts?: true
}

export type RewindFailureCode =
  | "busy"
  | "compacting"
  | "changed"
  | "target_not_found"
  | "save_failed"
  | "write_failed"
  | "locked"
  | "handler_unavailable"
  | "copy_missing"
  | "not_found"
  | "invalid_input"

export interface RewindFailure {
  ok: false
  code: RewindFailureCode
  message: string
  now?: RewindExpect
}

export type RewindResult =
  | { ok: true; removedChatId: string; removedRecords: number; liveCut: boolean }
  | RewindFailure

/** The error that the title row shows. `gone` turns `Enter` off. */
export type CommitError = "changed" | "gone" | "save" | "busy"

/** The draft of the user, with its cursor. The CLI keeps the same copy. */
export interface Draft {
  text: string
  cursor: number
}

/** The edited text of each prompt id. It lives until a send or the end of the process. */
export type KeptEdits = ReadonlyMap<string, string>

export interface ClosedState {
  kind: "closed"
  kept: KeptEdits
}

export interface LoadingState {
  kind: "loading"
  draft: Draft
  token: number
  /** The keys that came before the list. They act after the read. */
  keys: string[]
  openOn: "newest" | "removed"
  openedAt: number
  kept: KeptEdits
}

/** The `selectedId` of the row "N older removed chats". */
export const OLDER_ROW_ID = "older"

export interface ListState {
  kind: "list"
  draft: Draft
  index: SessionIndex
  /** A prompt id, a `removedChatId`, or `OLDER_ROW_ID`. */
  selectedId: string
  filter: string
  /** The index of the first visible list row. Absent: the view finds it from the selection. */
  top?: number
  showAll: boolean
  /** True while the group of the older removed chats is open. */
  olderOpen: boolean
  openedAt: number
  kept: KeptEdits
  question: null | "undo-turn"
  error: null | CommitError
}

export interface ActionsState {
  kind: "actions"
  from: ListState
  action: 0 | 1 | 2 | 3
  question: null | "turn" | "many"
  error: null | CommitError
}

export interface StagedState {
  kind: "staged"
  from: ListState
  targetId: string
  original: string
  /** `empty`: `Enter` with no text. It is a hint and not a question. */
  question: null | "same" | "turn" | "many" | "empty"
  error: null | CommitError
  mode: "send" | "stop"
}

/** The act can start in the list (undo), the actions (stop) or the staged editor (send). */
export interface CommittingState {
  kind: "committing"
  from: ListState | ActionsState | StagedState
  act: "send" | "stop" | "undo"
  token: number
  text: string
  stopping: boolean
}

/** After "Rewind and stop": the old prompt is in the editor, the draft waits. */
export interface WaitingState {
  kind: "waiting"
  draft: Draft
  kept: KeptEdits
  /** The number of the prompt that waits in the editor. Absent when nobody typed it. */
  number?: number
}

export type State =
  | ClosedState
  | LoadingState
  | ListState
  | ActionsState
  | StagedState
  | CommittingState
  | WaitingState

/** What the host tells with each key. */
export interface Facts {
  turnRunning: boolean
  compacting: boolean
  queued: number
  columns: number
  rows: number
}

/** One user record of the session. */
export interface IndexEntry {
  id: string
  ts: string
  typed: boolean
  /** Null for a typed prompt. */
  origin: "agent" | "peer" | "timer" | "note" | null
  /** The number of a typed prompt, else null. */
  number: number | null
  text: string
  tools: number
  plus: number
}

/** What a rewind to one entry removes, and what stays. */
export interface StripData {
  laterPrompts: number
  replies: number
  toolCalls: number
  notTyped: number
  firstLine: string
  lastLine: string
  files: readonly string[]
  bash: number
  agents: number
  jobs: number
  tasks: number
  timers: number
  peerMessages: number
  compactionInRange: boolean
  contextBefore?: number
  contextAfter?: number
  contextIsEstimate: boolean
  imagesLost: number
}

export interface SessionIndex {
  entries: readonly IndexEntry[]
  promptCount: number
  compactions: readonly { ts: string; beforeEntry: number }[]
  /** Newest first. */
  removed: readonly RemovedChatInfo[]
  /** The data behind `stripFor`, `expectFor` and `summaryFor`. Only `index.ts` reads it. */
  readonly sums?: unknown
}

/** One input of the state machine. */
export type Event =
  | { type: "key"; key: string; buffer: string; text?: string }
  | { type: "command"; name: "rewind" | "undo" }
  | { type: "loaded"; index: SessionIndex }
  | { type: "timer150" }
  | { type: "refresh"; index: SessionIndex }
  | { type: "result"; result: RewindResult | null }
  | { type: "bufferEmpty" }

/** One output of the state machine. The flow does it. */
export type Effect =
  | { do: "overlay"; keys: "panel" | "editor" | "none" }
  | { do: "close"; draft: "restore" | "keep" }
  | { do: "paint" }
  | { do: "buffer"; text: string }
  | { do: "read" }
  | { do: "run"; line: string }
  | { do: "hint"; text: string; ms: number }
  | { do: "halt" }
