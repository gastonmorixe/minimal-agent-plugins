/**
 * The generic job model of the job service (`ma-jobs`).
 *
 * A job is a unit of background work that the job service owns. It is not
 * only a shell command: a promoted `Grep` or `Fetch` call is a job too. So the
 * record has no Bash-only `command` field at the top level. Each kind keeps
 * its own data in {@link JobRecord.spec}.
 *
 * Design rules (the same as `ma-background-plugin/lib/types.ts`):
 *
 * - Branded ids: {@link JobId}, {@link Pid} and {@link SessionId} cannot be
 *   swapped at a call site.
 * - A tagged union for {@link JobState}: each status carries only the data
 *   that is valid in that status.
 * - {@link Result} for a failure that a caller must handle, not a throw.
 *
 * This module is pure. No IO, no process, no clock.
 *
 * @module lib/model
 */

// ---------------------------------------------------------------------------
// Branded ids
// ---------------------------------------------------------------------------

/** A short job id that the model uses, for example `"j7"`. */
export type JobId = string & { readonly __brand: "JobId" }

/** An OS process id. */
export type Pid = number & { readonly __brand: "Pid" }

/** A minimal-agent session id. */
export type SessionId = string & { readonly __brand: "SessionId" }

/** Brand a string as a {@link JobId}. No check: the store mints the ids. */
export function jobId(s: string): JobId {
  return s as JobId
}

/** Brand a number as a {@link Pid}. */
export function pid(n: number): Pid {
  return n as Pid
}

/** Brand a string as a {@link SessionId}. */
export function sessionId(s: string): SessionId {
  return s as SessionId
}

/** The prefix of every job id. */
export const JOB_ID_PREFIX = "j"

/**
 * The numeric sequence of a job id (`"j10"` gives `10`), or `undefined` when
 * the id does not have the `j<digits>` form.
 */
export function seqOf(id: string): number | undefined {
  const m = /^j(\d+)$/.exec(id)
  if (!m) return undefined
  const n = Number.parseInt(m[1] ?? "", 10)
  return Number.isSafeInteger(n) ? n : undefined
}

/** Make the job id of a sequence number (`10` gives `"j10"`). */
export function idOfSeq(seq: number): JobId {
  return jobId(`${JOB_ID_PREFIX}${seq}`)
}

/**
 * Compare two job ids in numeric order, so `j9` sorts before `j10`. An id
 * without a sequence sorts after every id with one, then by string order.
 */
export function compareJobIds(a: string, b: string): number {
  const sa = seqOf(a)
  const sb = seqOf(b)
  if (sa !== undefined && sb !== undefined) return sa - sb
  if (sa !== undefined) return -1
  if (sb !== undefined) return 1
  return a < b ? -1 : a > b ? 1 : 0
}

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

/** A success or a failure. `E` defaults to a human-readable reason. */
export type Result<T, E = string> = { ok: true; value: T } | { ok: false; error: E }

/** Make a success. */
export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value }
}

/** Make a failure. */
export function err<E>(error: E): Result<never, E> {
  return { ok: false, error }
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

/** Where the work of a job runs. */
export type JobKind = "process" | "in-process"

/** Every status of a job record. */
export type JobRecordStatus =
  | "running"
  | "queued"
  | "exited"
  | "failed"
  | "timedout"
  | "stopped"
  | "lost"

/** The statuses after which nothing changes. */
export type TerminalStatus = Exclude<JobRecordStatus, "running" | "queued">

/**
 * The state of a job, tagged by `status`.
 *
 * ```
 * queued ──▶ running ──┬─▶ exited    (the work ended by itself, with an exit code)
 *    │                 ├─▶ failed    (the spawn or the in-process promise failed)
 *    │                 ├─▶ timedout  (the deadline came first)
 *    │                 ├─▶ stopped   (JobStop, the user, or harness exit for a runner)
 *    └─────────────────┴─▶ lost      (the harness stopped before the job ended)
 * ```
 */
export type JobState =
  | {
      readonly status: "queued"
      /** Epoch ms of the first refused spawn. */
      readonly since: number
      /** The errno of the last refused spawn, for example `"EAGAIN"`. */
      readonly errno: string
      /** How many spawn tries failed. */
      readonly attempts: number
    }
  | { readonly status: "running" }
  | {
      readonly status: "exited"
      readonly endedAt: number
      /** The exit code. `null` when only a signal is known. */
      readonly exitCode: number | null
      /** The signal name when a signal ended the process. */
      readonly signal?: string
    }
  | { readonly status: "failed"; readonly endedAt: number; readonly error: string }
  | { readonly status: "timedout"; readonly endedAt: number; readonly timeoutMs: number }
  | { readonly status: "stopped"; readonly endedAt: number; readonly reason: string }
  | { readonly status: "lost"; readonly endedAt: number; readonly note: string }

/** A terminal {@link JobState}. */
export type TerminalState = Extract<JobState, { status: TerminalStatus }>

/** True when the state does not change again. */
export function isTerminal(s: JobState): s is TerminalState {
  switch (s.status) {
    case "queued":
    case "running":
      return false
    case "exited":
    case "failed":
    case "timedout":
    case "stopped":
    case "lost":
      return true
    default: {
      const exhaustive: never = s
      throw new Error(`unknown job status: ${String(exhaustive)}`)
    }
  }
}

/**
 * The end status that the core port uses (`JobEndStatus` of PROPOSAL 7.5).
 * An `exited` record with exit code 0 is `done`, with another code it is
 * `failed`.
 */
export function toEndStatus(s: TerminalState): "done" | "failed" | "timedout" | "stopped" | "lost" {
  switch (s.status) {
    case "exited":
      return s.exitCode === 0 ? "done" : "failed"
    case "failed":
      return "failed"
    case "timedout":
      return "timedout"
    case "stopped":
      return "stopped"
    case "lost":
      return "lost"
    default: {
      const exhaustive: never = s
      throw new Error(`unknown job status: ${String(exhaustive)}`)
    }
  }
}

// ---------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------

/** Where a process job is supervised. */
export type ProcessHost = "in-process" | "detached"

/** The kind data of a process job. */
export interface ProcessJobRecordSpec {
  readonly kind: "process"
  /** The argv of the job, for example `["bash", "-c", "npm test"]`. */
  readonly argv: readonly string[]
  /** The supervisor host. `detached` means a runner process owns the job. */
  readonly host: ProcessHost
}

/** The kind data of an in-process job (a promoted tool promise). */
export interface InProcessJobRecordSpec {
  readonly kind: "in-process"
}

/** The kind data of a job. */
export type JobRecordSpec = ProcessJobRecordSpec | InProcessJobRecordSpec

/**
 * One job, persisted as one JSON line. The store writes it to `active.jsonl`
 * while the job runs or its completion waits, then moves it to the archive.
 */
export interface JobRecord {
  /** The job id, for example `"j7"`. Never reused in a session. */
  readonly id: JobId
  /** Where the work runs. Equal to `spec.kind`. */
  readonly kind: JobKind
  /** The canonical tool name, for example `"Bash"` or `"Grep"`. */
  readonly tool: string
  /** A short title for hosts, for example `"npm test"`. */
  readonly title: string
  /** The tool call id. Absent for a job that no tool call owns. */
  readonly callId?: string
  /** A short summary of the tool input. */
  readonly inputSummary: string
  /** The work directory of the job. */
  readonly cwd: string
  /** The harness pid that owns the job. */
  readonly ownerPid: Pid
  /** The epoch ms start of the owner harness. Guards against pid reuse. */
  readonly ownerStartedAt: number
  /** The detached runner pid, for a detached process job. */
  readonly runnerPid?: Pid
  /** The pid of the job process (the leader of its process group). */
  readonly jobPid?: Pid
  /** Epoch ms of the real spawn, for the start-time check of reconcile. */
  readonly jobStartedAt?: number
  /** The deadline in ms, counted from the promote or the real spawn. `null` = none. */
  readonly timeoutMs: number | null
  /** Epoch ms when the record was made. */
  readonly spawnedAt: number
  /** The kind data. */
  readonly spec: JobRecordSpec
  /** The status and its data. */
  readonly state: JobState
  /** The log file, when the job has a log. */
  readonly logPath?: string
  /** The runner status sidecar, for a detached job. */
  readonly statusPath?: string
  /** The durable result file. */
  readonly resultPath?: string
}

/** The body of `<id>.result.json`, written once when a job settles. */
export interface JobResultFile {
  /** Format version. */
  readonly v: 1
  readonly id: string
  readonly tool: string
  readonly title: string
  readonly callId?: string
  /** The terminal state. */
  readonly state: TerminalState
  /** The raw final body of the job (not clamped). */
  readonly content: string
  /** True when the tool result is an error. */
  readonly isError: boolean
  readonly startedAt: number
  readonly settledAt: number
  /** The log files that hold the head and the tail, when the job had a log. */
  readonly logFiles?: readonly string[]
}
