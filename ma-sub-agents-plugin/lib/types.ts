/**
 * Core domain types for the sub-agents plugin.
 *
 * Design posture (see `private/subagent-research-and-plan/research/05-pattern-decisions.md`):
 *
 * - **Discriminated Union State** for {@link SubagentStatus}: a worker's
 *   lifecycle is a tagged union so illegal states are unrepresentable (a
 *   `done` worker carries a result; a `failed` one an error; a `running` one a
 *   live pid). No status-string-plus-nullable-fields soup.
 * - **Branded types** for {@link SubagentId} and {@link SessionId} so a handle
 *   id ("A2") and a session uuid can never be swapped at a call site.
 * - **Result** for fallible operations, so failures are typed values, not
 *   thrown exceptions (no dependency; a 6-line local helper).
 *
 * This module is PURE types + tiny constructors. No I/O, no process, no clock.
 *
 * @module sub-agents/lib/types
 */

// ---------------------------------------------------------------------------
// Branded ids
// ---------------------------------------------------------------------------

/**
 * A short, human-facing worker handle the model uses to address a worker,
 * e.g. `"A2"` or `"W07"`. Branded so it can't be passed where a
 * {@link SessionId} is expected.
 */
export type SubagentId = string & { readonly __brand: "SubagentId" }

/** A minimal-agent session id (uuid v4). Branded; distinct from {@link SubagentId}. */
export type SessionId = string & { readonly __brand: "SessionId" }

/** Brand a raw string as a {@link SubagentId} (no validation; ids are minted internally). */
export function subagentId(s: string): SubagentId {
  return s as SubagentId
}

/** Brand a raw string as a {@link SessionId}. */
export function sessionId(s: string): SessionId {
  return s as SessionId
}

// ---------------------------------------------------------------------------
// Result (typed failure, not exceptions)
// ---------------------------------------------------------------------------

/** A success/failure value. `E` defaults to `string` (a human-readable reason). */
export type Result<T, E = string> = { ok: true; value: T } | { ok: false; error: E }

/** Construct a success. */
export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value }
}

/** Construct a failure. */
export function err<E>(error: E): Result<never, E> {
  return { ok: false, error }
}

// ---------------------------------------------------------------------------
// Spawn knobs
// ---------------------------------------------------------------------------

/**
 * Context isolation tier (a Strategy selector — see `spawn-plan.ts`):
 * - `fresh`: a new session, clean context (task + worker system prompt only).
 * - `fork`: inherit the lead's conversation via `SessionStore.fork`
 *   (cache-sharing, sees the lead's context).
 */
export type Isolation = "fresh" | "fork"

/**
 * Filesystem isolation tier:
 * - `inherit-cwd`: the worker runs in the lead's cwd (disjoint-files discipline).
 * - `scratch`: a dedicated scratch dir quarantines the worker's file output.
 */
export type Workspace = "inherit-cwd" | "scratch"

/**
 * A worker effort/runtime budget. All optional. The supervisor stops a worker
 * that exceeds any of them (checked once per 1 s tick, so a limit can overshoot
 * by what the worker does in that second).
 */
export interface Budget {
  /** Max model responses. The worker is stopped when turn `maxTurns + 1` starts. */
  readonly maxTurns?: number
  /** Wall-clock deadline in seconds from spawn. */
  readonly deadlineSec?: number
  /** Max generated tokens (output, thinking included) summed over all turns. */
  readonly maxTokens?: number
}

// ---------------------------------------------------------------------------
// Live progress + result digest
// ---------------------------------------------------------------------------

/** Live progress for a running worker, refreshed by the supervisor heartbeat. */
export interface Progress {
  /** Tool calls the worker has made so far. */
  readonly tools: number
  /** Last-turn contextSize (input + cacheRead + cacheCreate). Not a billed integral. */
  readonly tokens: number
  /** Output tokens summed over all turns (generated, so a sum is real spend). */
  readonly output?: number
  /** Thinking tokens summed over all turns. A part of {@link output}. */
  readonly thinking?: number
  /** Name of the most recent tool, for the widget's "what's it doing" column. */
  readonly lastTool?: string
  /** A one-line digest of the worker's most recent activity. */
  readonly lastActivity?: string
  // --- stream-json telemetry (absent on transcript-only progress / old records) ---
  /** Model responses so far (`turn_started.turn`). */
  readonly turns?: number
  /** Tool calls that returned an error. */
  readonly toolErrors?: number
  /** What the worker is doing at this instant. */
  readonly phase?: "starting" | "thinking" | "writing" | "tool" | "waiting" | "finished"
  /** Epoch ms the in-flight tool started (only while `phase` is `tool`). */
  readonly toolSince?: number
  /** Epoch ms of the newest stream event (drives the "idle" hint). */
  readonly lastEventAt?: number
  /** The model the worker actually resolved (from `session_started`). */
  readonly model?: string
  /** The effort the worker actually resolved (from `session_started`). */
  readonly effort?: string
}

/** The zero progress value a worker starts with. */
export const ZERO_PROGRESS: Progress = { tools: 0, tokens: 0 }

/**
 * The maximum length (characters) of a worker's distilled final message (the
 * `distilled` done result and the `salvage` text). Larger than a digest line,
 * because a wrap-up message with findings is often long. Longer text is
 * clipped with `…`, and the status then has `salvageClipped`.
 */
export const SALVAGE_MAX_CHARS = 8000

/**
 * The distilled deliverable a worker returns. This is the ONLY worker content
 * that crosses back into the lead's context, and it is bounded.
 */
export interface ResultDigest {
  /** The worker's final synthesis, clipped. */
  readonly short: string
  /** Last-turn contextSize copied from live progress (not a billed integral). */
  readonly tokens: number
  /** Total tool calls the worker made. */
  readonly tools: number
  /** Output tokens summed over all turns, copied from live progress. */
  readonly output?: number
  /** Thinking tokens summed over all turns. A part of {@link output}. */
  readonly thinking?: number
  /** Paths/refs to artifacts the worker wrote (passed by reference, not value). */
  readonly artifacts?: readonly string[]
  /**
   * True when `short` was DISTILLED from the worker's final assistant message
   * rather than read from a structured result sentinel the worker wrote on
   * purpose. The work still counts as `done`, but the lead should know the
   * summary is best-effort (no explicit `artifacts`, counts inferred from
   * progress). Absent/false ⇒ a real sentinel.
   */
  readonly distilled?: boolean
  /**
   * True when the worker itself reported it could NOT finish (via
   * `ReportResult({incomplete:true})`, or a hand-written `INCOMPLETE:` sentinel
   * prefix). The supervisor must route this to an `incomplete` status, never
   * launder it into `done`: the summary is still salvaged for the lead, but the
   * work is unverified and any linked todo is canceled, not ticked green.
   */
  readonly incomplete?: boolean
  /**
   * Ids of the mail that the worker did not see before it reported (S3 M2):
   * the `incomplete: true` path and the bound path of the report gate. Absent
   * means `[]` (an old sentinel has no field).
   */
  readonly unapplied?: readonly string[]
  /** One clause per {@link unapplied} id: `m-1 (lead, note: "...")`, comma joined. */
  readonly unappliedNote?: string
  /** Model responses the worker made (from its event stream). */
  readonly turns?: number
  /** Tool calls that returned an error. */
  readonly toolErrors?: number
  /** Run wall time in ms (the stream's `result.durationMs`). */
  readonly durationMs?: number
}

// ---------------------------------------------------------------------------
// Lifecycle status (discriminated union — illegal states unrepresentable)
// ---------------------------------------------------------------------------

/**
 * A worker's lifecycle state. Tagged by `kind`; each variant carries exactly
 * the data valid in that state.
 *
 * ```
 * queued ──▶ running ──┬─▶ done        (clean finish WITH a real deliverable)
 *                      ├─▶ incomplete  (clean exit but NO deliverable captured)
 *                      ├─▶ failed      (crash / non-zero exit / timeout)
 *                      └─▶ stopped     (lead canceled it)
 * ```
 *
 * `incomplete` is the honest middle ground between `done` and `failed`: the
 * process exited 0 but the deliverable contract was not met — either it produced
 * no result sentinel and no distillable final message, OR a contracted
 * `expectArtifacts` path is missing/empty. It MUST NOT be laundered into `done`:
 * a missing deliverable is a signal the lead has to act on, not a silent success.
 * It carries the counts so the widget can show effort spent, a `reason` the lead
 * can read, and — crucially — any `salvage` synthesis the worker DID produce
 * (its sentinel text or distilled final message) so a contract miss never throws
 * away the work. The lead still re-spawns/verifies, but reads the findings first.
 */
export type SubagentStatus =
  | { readonly kind: "queued" }
  | {
      readonly kind: "running"
      readonly pid: number
      readonly startedAt: string
      readonly progress: Progress
      /**
       * Set when the supervisor sent SIGTERM at a limit (deadline, maxTurns or
       * maxTokens) and gives the worker a grace period to report. The worker
       * stays `running` until `until`; then the supervisor sends SIGKILL and
       * records `failed` with `error`. Absent on a normal running worker.
       */
      readonly grace?: {
        /** ISO time when the grace ends. */
        readonly until: string
        /** The failure text if the worker does not report in the grace. */
        readonly error: string
      }
    }
  | { readonly kind: "done"; readonly endedAt: string; readonly result: ResultDigest }
  | {
      readonly kind: "incomplete"
      readonly endedAt: string
      /** Why no deliverable was captured (e.g. "exited without result sentinel"). */
      readonly reason: string
      /** Last-turn contextSize before the worker exited (from live progress). */
      readonly tokens: number
      /** Tool calls made before the worker exited. */
      readonly tools: number
      /** Output tokens summed over all turns. */
      readonly output?: number
      /** Thinking tokens summed over all turns. A part of `output`. */
      readonly thinking?: number
      /** Model responses made before the worker exited. */
      readonly turns?: number
      /** Tool calls that returned an error. */
      readonly toolErrors?: number
      /**
       * Best-effort synthesis SALVAGED from the worker even though the
       * deliverable contract was not met — the text of its result sentinel or,
       * failing that, its distilled final assistant message. Present when the
       * worker DID produce findings but failed to materialize a contracted
       * `expectArtifacts` path: the status is still `incomplete` (the file
       * contract is a hard gate), but the lead gets the work back via
       * `AgentResult` instead of being forced to mine the worker's transcript.
       * Absent when the worker was truly silent (no sentinel, no final text).
       */
      readonly salvage?: string
      /** True when `salvage` was clipped at {@link SALVAGE_MAX_CHARS}. */
      readonly salvageClipped?: boolean
      /** Artifact paths the worker's sentinel CLAIMED, if any (for the lead to verify/locate). */
      readonly artifacts?: readonly string[]
      /** Copied from the sentinel: see {@link ResultDigest.unapplied}. */
      readonly unapplied?: readonly string[]
      /** Copied from the sentinel: see {@link ResultDigest.unappliedNote}. */
      readonly unappliedNote?: string
    }
  | ({
      readonly kind: "failed"
      readonly endedAt: string
      readonly error: string
      readonly exitCode?: number
      /**
       * The distilled final message of a worker that the grace phase failed
       * (a limit, then a run end with no sentinel). The status stays `failed`
       * with the limit text, but the lead still gets the text in `AgentResult`.
       */
      readonly salvage?: string
      /** True when `salvage` was clipped at {@link SALVAGE_MAX_CHARS}. */
      readonly salvageClipped?: boolean
    } & EndSpend)
  | ({ readonly kind: "stopped"; readonly endedAt: string; readonly reason?: string } & EndSpend)

/**
 * The spend of the last progress of a worker that failed or stopped. All
 * optional: a worker that never ran has none, and old records have none.
 */
export interface EndSpend {
  /** Last-turn contextSize before the worker ended (from live progress). */
  readonly tokens?: number
  /** Tool calls made before the worker ended. */
  readonly tools?: number
  /** Output tokens summed over all turns. */
  readonly output?: number
  /** Thinking tokens summed over all turns. A part of `output`. */
  readonly thinking?: number
  /** Model responses made before the worker ended. */
  readonly turns?: number
  /** Tool calls that returned an error. */
  readonly toolErrors?: number
}

/** All terminal status kinds (no further transitions). */
export type TerminalKind = "done" | "incomplete" | "failed" | "stopped"

/** True when a status is terminal (worker finished, one way or another). */
export function isTerminal(s: SubagentStatus): boolean {
  switch (s.kind) {
    case "done":
    case "incomplete":
    case "failed":
    case "stopped":
      return true
    case "queued":
    case "running":
      return false
    default: {
      throw new Error(`unhandled status kind: ${String(s satisfies never)}`)
    }
  }
}

/** True when a worker is still consuming resources (queued or running). */
export function isActive(s: SubagentStatus): boolean {
  return !isTerminal(s)
}

/**
 * True when an `incomplete` reason is a deliverable contract miss (a required
 * file is missing or empty). Both contract reasons start with "missing "
 * (supervisor `classifyExit` and the live sentinel path of `agent_result`).
 * Any other reason, for example "worker reported it could not finish", is not
 * a contract miss, and the text must not say that a required file is absent.
 */
export function isContractMiss(reason: string): boolean {
  return reason.startsWith("missing ")
}

/** The `incomplete` reason of a worker that reported `incomplete: true`. */
export const SELF_REPORTED_INCOMPLETE = "worker reported it could not finish"

// ---------------------------------------------------------------------------
// The durable handle (one record per worker)
// ---------------------------------------------------------------------------

/**
 * A worker handle, persisted append-only in `<leadSid>.subagents.jsonl`. This
 * is the supervisor's source of truth; the model addresses workers by
 * {@link SubagentRecord.id}.
 */
export interface SubagentRecord {
  /** Short handle, e.g. `"A2"`. Unique within a lead's fleet. */
  readonly id: SubagentId
  /** The worker's own minimal-agent session id (its `<sid>.jsonl`). */
  readonly sid: SessionId
  /** Short display name for the widget/transcript (defaults to `type`). */
  readonly label: string
  /** Definition name (e.g. `"reviewer"`) or `"inline"`. */
  readonly type: string
  /** Resolved model id the worker runs on. */
  readonly model: string
  /** Reasoning effort the worker runs with. Unset: the model default applies. */
  readonly effort?: string
  /** The delegation prompt (objective + boundaries). */
  readonly task: string
  /** Context isolation tier used at spawn. */
  readonly isolation: Isolation
  /** Filesystem isolation tier used at spawn. */
  readonly workspace: Workspace
  /** ISO timestamp the worker was spawned. */
  readonly spawnedAt: string
  /** Current lifecycle state. */
  readonly status: SubagentStatus
  /**
   * Last known OS pid. Set at spawn from `running.pid` and KEPT when the
   * supervisor finalizes to `done`/`incomplete`/`failed`/`stopped`.
   *
   * `done` has no pid field (the status is a result digest), but after
   * ReportResult the bun process can still be alive with an open
   * `obscura-worker` child. Lead `agent.willStop` reaps leftovers via this
   * field. Absent on queued-never-launched records and on fleets persisted
   * before this field existed.
   */
  readonly lastPid?: number
  /** Optional runtime budget. */
  readonly budget?: Budget
  /** Linked tasks-plugin task hash, when the worker owns a task. */
  readonly taskId?: string
  /**
   * Absolute paths this worker MUST produce to count as `done` (FIX 4).
   * Persisted on the handle so the supervisor's async probe (a later tick than
   * the spawn) can stat them at terminal time. Empty/absent ⇒ no contract.
   */
  readonly expectArtifacts?: readonly string[]
  /** Nesting depth (the lead is depth 0; its direct workers are depth 1). */
  readonly depth: number
  /** The lead session that spawned this worker (lineage). */
  readonly leadSid: SessionId
  /** Short form of the settings the worker inherited (SPEC R12), e.g. `inherit: agents-md:off tools:lead mode:ask`. */
  readonly inherit?: string
  /**
   * The `--tools` list sent to the worker (the clamp output, with the result
   * tools). Absent when no list was sent: the worker has all tools.
   */
  readonly tools?: readonly string[]
  /** Set only when the mode clamp lowered the role mode to the lead mode (SPEC R13). */
  readonly modeLowered?: { readonly from: string; readonly to: string }
  /**
   * Set when the lead credential name was stale (a failed worker of this fleet
   * showed that the store does not have it), so the worker got the provider
   * default credential and no `--credential-name`.
   */
  readonly credentialFallback?: { readonly from: string; readonly provider: string }
  /** Set when the worker got a provider-derived profile (SPEC 6.4): the two provider ids. */
  readonly profileProvider?: { readonly lead: string; readonly worker: string }
  /**
   * Public id of the lead secret that made this worker's control key
   * (`target-control-lead.ts`). The lead can send a target switch only to a
   * worker with its own id. Absent on a worker of an older build.
   */
  readonly controlKeyId?: string
  /**
   * True when the supervisor finalized this worker (`done` or `incomplete`)
   * and the lead has not yet pulled it with `SubAgentsAgentResult`. Keeps
   * `SubagentsAttachment` visible even after the last active worker exits so a
   * lost completion digest cannot leave the lead blind.
   */
  readonly uncollected?: boolean
}

/** Per-status counts across a fleet. */
export interface FleetStats {
  readonly total: number
  readonly queued: number
  readonly running: number
  readonly done: number
  readonly incomplete: number
  readonly failed: number
  readonly stopped: number
  /** Sum of last-turn contextSize across workers (every kind but queued). */
  readonly tokens: number
  /** Output tokens summed across workers. Real generated spend. */
  readonly output: number
  /** Thinking tokens summed across workers. A part of {@link output}. */
  readonly thinking: number
}

/** Compute {@link FleetStats} over a set of records. Pure. */
export function fleetStats(records: readonly SubagentRecord[]): FleetStats {
  let queued = 0
  let running = 0
  let done = 0
  let incomplete = 0
  let failed = 0
  let stopped = 0
  let tokens = 0
  let output = 0
  let thinking = 0
  const add = (c: { tokens?: number; output?: number; thinking?: number }) => {
    tokens += c.tokens ?? 0
    output += c.output ?? 0
    thinking += c.thinking ?? 0
  }
  for (const r of records) {
    switch (r.status.kind) {
      case "queued":
        queued++
        break
      case "running":
        running++
        add(r.status.progress)
        break
      case "done":
        done++
        add(r.status.result)
        break
      case "incomplete":
        incomplete++
        add(r.status)
        break
      case "failed":
        failed++
        add(r.status)
        break
      case "stopped":
        stopped++
        add(r.status)
        break
      default: {
        throw new Error(`unhandled status kind: ${String(r.status satisfies never)}`)
      }
    }
  }
  return {
    total: records.length,
    queued,
    running,
    done,
    incomplete,
    failed,
    stopped,
    tokens,
    output,
    thinking,
  }
}
