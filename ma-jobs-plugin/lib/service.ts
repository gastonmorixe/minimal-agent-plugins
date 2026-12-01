/**
 * The job service core: the record lifecycle over the store (PROPOSAL 8).
 *
 * It is the only writer of job records. It does not know core: it speaks
 * the local port types of `lib/types.ts`. The core wiring (the
 * `BackgroundPort.adopt` handler, `ctx.agent.jobResults`, `JobsClient`)
 * comes in a later phase and calls these methods.
 *
 * - {@link JobService.create} mints the id and writes the record before it
 *   returns (write-ahead). A failed write keeps the record in memory and
 *   never throws.
 * - {@link JobService.settle} writes `<id>.result.json` once and marks the
 *   record terminal. It returns the {@link JobCompletion} to post.
 * - {@link JobService.post} posts a completion and archives the job on the
 *   answers `accepted`, `duplicate` and `orphan`. On `retry` (core could not
 *   write the result) the job stays active, and the provider posts it again.
 * - {@link JobService.startQueued} runs a spawn through the
 *   {@link SpawnQueue}: a refused spawn gives a `queued` record, which goes
 *   to `running` when a retry works.
 *
 * @module lib/service
 */

import {
  pid as brandPid,
  isTerminal,
  type JobRecord,
  type JobRecordSpec,
  type JobState,
  type Pid,
  type TerminalState,
  toEndStatus,
} from "./model.ts"
import { type ReconcileIO, runReconcile } from "./reconcile.ts"
import { SpawnQueue } from "./spawn-queue.ts"
import type { JobStore } from "./store.ts"
import type { JobCompletion, JobResultSink, PostAnswer, ToolResult } from "./types.ts"

/** The input of {@link JobService.create}. */
export interface CreateJobInput {
  readonly tool: string
  readonly title: string
  readonly callId?: string
  readonly inputSummary: string
  readonly cwd: string
  readonly timeoutMs: number | null
  readonly spec: JobRecordSpec
  /** Default `running`. */
  readonly state?: JobState
  /** Give the job a log path. Default true. */
  readonly withLog?: boolean
}

/** Options of {@link JobService}. */
export interface JobServiceOptions {
  readonly ownerPid?: number
  /** Epoch ms start of the owner harness. */
  readonly ownerStartedAt?: number
  readonly now?: () => number
}

/** The job service of one session. */
export class JobService {
  /** The store. */
  readonly store: JobStore
  private readonly ownerPid: Pid
  private readonly ownerStartedAt: number
  private readonly now: () => number

  /**
   * Make a service over an opened store.
   *
   * @param store - The store, after `open()`.
   * @param opts - Options.
   */
  constructor(store: JobStore, opts: JobServiceOptions = {}) {
    this.store = store
    this.ownerPid = brandPid(opts.ownerPid ?? process.pid)
    this.now = opts.now ?? Date.now
    this.ownerStartedAt = opts.ownerStartedAt ?? Math.round(Date.now() - process.uptime() * 1000)
  }

  /** Mint an id and write a new record (write-ahead). Never throws for IO. */
  create(input: CreateJobInput): JobRecord {
    const id = this.store.mint()
    const p = this.store.paths
    const isDetached = input.spec.kind === "process" && input.spec.host === "detached"
    const record: JobRecord = {
      id,
      kind: input.spec.kind,
      tool: input.tool,
      title: input.title,
      ...(input.callId !== undefined ? { callId: input.callId } : {}),
      inputSummary: input.inputSummary,
      cwd: input.cwd,
      ownerPid: this.ownerPid,
      ownerStartedAt: this.ownerStartedAt,
      timeoutMs: input.timeoutMs,
      spawnedAt: this.now(),
      spec: input.spec,
      state: input.state ?? { status: "running" },
      ...(input.withLog === false ? {} : { logPath: p.log(id) }),
      ...(isDetached ? { statusPath: p.status(id) } : {}),
      resultPath: p.result(id),
    }
    this.store.put(record)
    return record
  }

  /** Change fields of an active record. Returns the new record. */
  update(id: string, patch: Partial<Omit<JobRecord, "id">>): JobRecord | undefined {
    const r = this.store.get(id)
    if (!r) return undefined
    const next = { ...r, ...patch } as JobRecord
    this.store.put(next)
    return next
  }

  /**
   * Settle a job: write `<id>.result.json` once, mark the record terminal,
   * and give the completion to post. A second settle of the same id does
   * nothing and returns `undefined` (first settle wins).
   */
  settle(id: string, state: TerminalState, result: ToolResult): JobCompletion | undefined {
    const r = this.store.get(id)
    if (!r || isTerminal(r.state)) return undefined
    const logFiles = r.logPath ? [r.logPath, `${r.logPath}.1`, `${r.logPath}.2`] : undefined
    this.store.writeResult({
      v: 1,
      id: r.id,
      tool: r.tool,
      title: r.title,
      ...(r.callId !== undefined ? { callId: r.callId } : {}),
      state,
      content: result.content,
      isError: result.isError,
      startedAt: r.jobStartedAt ?? r.spawnedAt,
      settledAt: state.endedAt,
      ...(logFiles ? { logFiles } : {}),
    })
    const next: JobRecord = { ...r, state }
    this.store.put(next)
    return completionOf(next, result)
  }

  /**
   * The in-process adapter: settle the job when `pending` settles. A
   * resolved result gives `exited` (exit code 0, or 1 when `isError`), a
   * rejection gives `failed`. `stateOf` can map a result to another state
   * (for example `timedout` after the deadline aborted the call). Resolves
   * with the completion, or `undefined` when the job was settled before.
   */
  settleWhen(
    id: string,
    pending: Promise<ToolResult>,
    stateOf?: (result: ToolResult, endedAt: number) => TerminalState | undefined,
  ): Promise<JobCompletion | undefined> {
    return pending.then(
      (result) => {
        const endedAt = this.now()
        const state: TerminalState = stateOf?.(result, endedAt) ?? {
          status: "exited",
          endedAt,
          exitCode: result.isError ? 1 : 0,
        }
        return this.settle(id, state, result)
      },
      (e: unknown) => {
        const error = e instanceof Error ? e.message : String(e)
        return this.settle(
          id,
          { status: "failed", endedAt: this.now(), error },
          { content: `The job failed: ${error}`, isError: true },
        )
      },
    )
  }

  /**
   * Post a completion to core. Archive the job on `accepted`, `duplicate`
   * and `orphan`. On `retry`, or when an older sink throws, the job stays
   * active, and a later post (the retry beat, the next settle, or the next
   * start) sends it again.
   *
   * @returns The answer, or undefined when the sink threw.
   */
  post(c: JobCompletion, sink: JobResultSink): PostAnswer | undefined {
    let answer: PostAnswer
    try {
      answer = sink.post(c)
    } catch {
      return undefined
    }
    if (answer !== "retry") this.store.archive(c.jobId)
    return answer
  }

  /**
   * Reconcile the active records (lost jobs of a dead harness, terminal
   * sidecars of detached jobs) and post each terminal one.
   *
   * @returns The answer per job id.
   */
  reconcileAndPost(sink: JobResultSink, io: ReconcileIO): Map<string, PostAnswer | undefined> {
    const out = new Map<string, PostAnswer | undefined>()
    for (const r of runReconcile(this.store, io)) {
      if (!isTerminal(r.state)) continue
      const stored = this.store.readResult(r.id)
      const result: ToolResult = stored
        ? { content: stored.content, isError: stored.isError }
        : { content: stateText(r.state), isError: r.state.status !== "exited" }
      if (!stored) this.writeResultOf(r, result)
      out.set(r.id, this.post(completionOf(r, result), sink))
    }
    return out
  }

  /**
   * Start a job through a spawn queue. On a refused spawn the record turns
   * `queued`, and turns `running` when a retry works. `onStarted` gets the
   * handle of the real start.
   */
  startQueued<H>(
    queue: SpawnQueue<H>,
    record: JobRecord,
    start: () => H,
    hooks: {
      onStarted(handle: H, record: JobRecord): void
      onFailed?(record: JobRecord): void
    },
  ): "started" | "queued" | "failed" {
    const id = record.id
    const failed = (errno: string, error: string): void => {
      const c = this.settle(
        id,
        { status: "failed", endedAt: this.now(), error: `${errno}: ${error}` },
        { content: `Job ${id} could not start: ${error}`, isError: true },
      )
      const r = this.store.get(id)
      if (c && r) hooks.onFailed?.(r)
    }
    const r = queue.submit(id, start, {
      started: (h) => {
        const next = this.update(id, { state: { status: "running" }, spawnedAt: this.now() })
        if (next) hooks.onStarted(h, next)
      },
      refused: (errno, attempts) => {
        const cur = this.store.get(id)
        if (cur?.state.status === "queued") {
          this.update(id, { state: { ...cur.state, errno, attempts } })
        }
      },
      failed,
    })
    if (r.status === "started") {
      hooks.onStarted(r.handle, record)
      return "started"
    }
    if (r.status === "failed") {
      failed(r.errno, r.error)
      return "failed"
    }
    this.update(id, { state: { status: "queued", since: this.now(), errno: r.errno, attempts: 1 } })
    return "queued"
  }

  /**
   * Stop a queued job: remove it from the queue and settle it `stopped`.
   * Returns the completion, or `undefined` when the job was not queued.
   */
  stopQueued<H>(queue: SpawnQueue<H>, id: string, reason: string): JobCompletion | undefined {
    if (!queue.cancel(id)) return undefined
    return this.settle(
      id,
      { status: "stopped", endedAt: this.now(), reason },
      { content: `Job ${id} was stopped before it started: ${reason}`, isError: true },
    )
  }

  private writeResultOf(r: JobRecord, result: ToolResult): void {
    if (!isTerminal(r.state)) return
    this.store.writeResult({
      v: 1,
      id: r.id,
      tool: r.tool,
      title: r.title,
      ...(r.callId !== undefined ? { callId: r.callId } : {}),
      state: r.state,
      content: result.content,
      isError: result.isError,
      startedAt: r.jobStartedAt ?? r.spawnedAt,
      settledAt: r.state.endedAt,
    })
  }
}

/** A short text of a terminal state, for a result with no body. Pure. */
export function stateText(s: TerminalState): string {
  switch (s.status) {
    case "exited":
      return s.exitCode === null
        ? `The job ended with signal ${s.signal ?? "unknown"}.`
        : `The job ended with exit code ${s.exitCode}.`
    case "failed":
      return `The job failed: ${s.error}`
    case "timedout":
      return `The job timed out after ${s.timeoutMs} ms.`
    case "stopped":
      return `The job was stopped: ${s.reason}`
    case "lost":
      return `The job was lost: ${s.note}.`
    default: {
      const exhaustive: never = s
      throw new Error(`unknown state: ${String(exhaustive)}`)
    }
  }
}

/** Build the completion of a terminal record. Pure. */
export function completionOf(r: JobRecord, result: ToolResult): JobCompletion {
  if (!isTerminal(r.state)) throw new Error(`job ${r.id} is not terminal`)
  const s = r.state
  return {
    jobId: r.id,
    ...(r.callId !== undefined ? { callId: r.callId } : {}),
    tool: r.tool,
    title: r.title,
    status: toEndStatus(s),
    result,
    ...(s.status === "exited" && s.exitCode !== null ? { exitCode: s.exitCode } : {}),
    startedAt: r.jobStartedAt ?? r.spawnedAt,
    settledAt: s.endedAt,
    ...(s.status === "lost" ? { note: s.note } : {}),
  }
}
