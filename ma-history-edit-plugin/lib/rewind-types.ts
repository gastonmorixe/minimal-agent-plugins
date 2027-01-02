/**
 * The types inside the new rewind flow: the state machine, the session index
 * and the effects. The state of the old flow stays in `state.ts`.
 *
 * The shapes of the `sessionsWrite` capability come from the plugin API.
 */
import type {
  RemovedChatInfo,
  RewindResult,
} from "@minimal-agent/core/plugin-api/types/host-capabilities"

export type {
  RemovedChatInfo,
  RemovedCounts,
  RemovedSummary,
  RewindExpect,
  RewindFailure,
  RewindFailureCode,
  RewindNote,
  RewindResult,
} from "@minimal-agent/core/plugin-api/types/host-capabilities"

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
  /** `unread`: `/undo` opened the list, but the removed chats could not be read. */
  error: null | CommitError | "unread"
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

/** What each state has. Only `step` in `machine.ts` sets it. */
export interface EnterClock {
  /**
   * The time of the last `Enter`, also of one that did nothing. The command that
   * opens the list and the first view of the list count as an `Enter`.
   */
  enterAt?: number
}

export type State = EnterClock &
  (
    | ClosedState
    | LoadingState
    | ListState
    | ActionsState
    | StagedState
    | CommittingState
    | WaitingState
  )

/** What the host tells with each key. */
export interface Facts {
  turnRunning: boolean
  compacting: boolean
  queued: number
  columns: number
  rows: number
  /** The names of the registered commands. Absent when the host did not give them. */
  commands?: readonly string[]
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
  /** True when the host did not give the removed chats. Then `removed` is not the truth. */
  removedUnread?: true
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
