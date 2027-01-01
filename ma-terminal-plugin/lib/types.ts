/**
 * Types of the terminal status logic. They have no dependency on a host, a
 * bus or a terminal protocol.
 *
 * @module lib/types
 */

/** What the terminal shows for the agent. */
export type StatusState = "idle" | "working" | "blocked" | "done" | "error"

/** Why the agent waits for the user. */
export type BlockedKind = "question" | "permission" | "auth"

/** One full status: the state and its fixed text. */
export interface StatusView {
  readonly state: StatusState
  /** Only with `blocked`, and only for a kind that we know. */
  readonly kind?: BlockedKind
  readonly msg: string
}

/** An end of a turn that is not shown yet. */
export interface PendingEnd {
  readonly view: StatusView
  /** True for a user stop: it gets the short hold. */
  readonly quick: boolean
}

/** All that the state machine knows. `step` never changes an input object. */
export interface Facts {
  /** The active work, or null. */
  readonly workId: number | null
  /** The user submitted a line during this work. */
  readonly submitted: boolean
  /** The open waits of this work: wait id to kind, in the order of the opens. */
  readonly waits: ReadonlyMap<string, string>
  /** Running background items for each source. A source with 0 is not here. */
  readonly waking: ReadonlyMap<string, number>
  readonly pending: PendingEnd | null
  /**
   * The last rest state. Each turn end makes a new object, so the identity
   * of this object tells two results with equal texts apart.
   */
  readonly resting: StatusView
  /** End of the hold, or null. The caller sends a `tick` at this time. */
  readonly holdUntil: number | null
}

/** An input of the state machine. */
export type MachineEvent =
  | { readonly type: "work"; readonly state: "active" | "idle"; readonly workId: number }
  | {
      readonly type: "wait"
      readonly state: "open" | "closed"
      readonly waitId: string
      readonly kind: string
    }
  /** The full count of one source, not a difference. */
  | { readonly type: "background"; readonly source: string; readonly waking: number }
  | { readonly type: "turnEnd"; readonly payload: unknown }
  /** The user changed the text in the editor. */
  | { readonly type: "edit" }
  /** The user submitted a line. */
  | { readonly type: "submit" }
  | { readonly type: "tick" }
