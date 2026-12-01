/**
 * The background port provider of `ma-jobs` (PROPOSAL 7.4, 7.5, 8 and 13).
 *
 * The manifest names {@link default} in `headless.backgroundPort`. Core
 * calls it once per session with the job-result sink of the session. It
 * gives core two things:
 *
 * - `port.adopt(req)`: take a promoted tool call. It writes the job record
 *   before it returns (write-ahead, never a throw for IO), tracks the live
 *   handle, arms the deadline, builds the handle text, and posts the
 *   completion when `req.pending` settles. The job is archived on the
 *   answers `accepted`, `duplicate` and `orphan`. On `retry` (core could
 *   not write the result) the job stays active: the retry beat
 *   ({@link RETRY_POST_MS}) and the next settle post it again. A sink that
 *   throws keeps the job active too, so the next start posts it again.
 * - `jobs`: the {@link JobsClient} over the store and the registry. `start`
 *   runs a detached runner through the spawn queue.
 *
 * At start the provider reconciles the active records of the session (jobs
 * of a dead harness are `lost`) and posts each terminal one. `dispose()`
 * (session close) stops the retry beat. Jobs that run go on.
 *
 * @module lib/provider
 */

import {
  EMPTY_JOBS_CONFIG,
  type JobsConfig,
  loadJobsConfig,
  resolveAdoptTimeout,
} from "./config.ts"
import { formatElapsed, oneLine } from "./format.ts"
import { launchRunner, type RunnerHandle, type RunnerSpawnFn, runnerArgv } from "./launch.ts"
import { readJobLog } from "./log.ts"
import {
  pid as brandPid,
  isTerminal,
  type JobRecord,
  type TerminalState,
  toEndStatus,
} from "./model.ts"
import { defaultSessionsDir } from "./paths.ts"
import { type ReconcileIO, readSidecarFile, realReconcileIO, sidecarState } from "./reconcile.ts"
import { createJobsRuntime, type JobsRuntime, setJobsRuntime } from "./runtime.ts"
import { completionOf, stateText } from "./service.ts"
import { SpawnQueue } from "./spawn-queue.ts"
import { DEFAULT_STOP_REASON } from "./tool-input.ts"
import type {
  AdoptRequest,
  AdoptResult,
  BackgroundProvider,
  BackgroundProviderContext,
  BackgroundProviderFactory,
  JobCompletion,
  JobStartSpec,
  JobStatusView,
  JobsClient,
  ToolResult,
} from "./types.ts"
import { jobLabel, rowText } from "./view.ts"

/** The stop reason of a deadline. */
export const TIMEOUT_REASON = "timeout"

/** The time between two tries of a post that core answered `retry`. */
export const RETRY_POST_MS = 5_000

/** The note of a runner that ended with no terminal sidecar. */
export const RUNNER_GONE_NOTE = "the job runner ended without a final status"

/** The title length of a job, in characters. */
const TITLE_CHARS = 80

/** The input summary length of a job, in characters. */
const SUMMARY_CHARS = 200

/** The input fields that name the work of a call, in the order of use for a title. */
const TITLE_FIELDS: readonly string[] = [
  "description",
  "command",
  "pattern",
  "query",
  "url",
  "file_path",
  "path",
  "prompt",
  "id",
]

/** Arm a one-shot timer. Returns the clear function. */
export type SetTimer = (fn: () => void, ms: number) => () => void

/** The real timer. It does not keep the process alive. */
export const realSetTimer: SetTimer = (fn, ms) => {
  const t = setTimeout(fn, ms)
  t.unref?.()
  return () => clearTimeout(t)
}

/** Options of {@link createJobsProvider}. Tests set them. The factory uses the defaults. */
export interface JobsProviderOptions {
  /** Default: the sessions dir of `MINIMAL_AGENT_HOME`. */
  readonly sessionsDir?: string
  /** Default: `plugins["ma-jobs"]` of the agent config file. */
  readonly config?: JobsConfig
  /** Default: `Date.now`. */
  readonly now?: () => number
  /** Default: {@link realSetTimer}. */
  readonly setTimer?: SetTimer
  /** The IO of the start reconcile. Default: {@link realReconcileIO}. */
  readonly reconcileIO?: ReconcileIO
  /** The argv that starts the runner. Default: {@link runnerArgv} of the package dir. */
  readonly runnerArgv?: readonly string[]
  /** The spawn of a runner. Default: the real detached spawn. */
  readonly runnerSpawn?: RunnerSpawnFn
  /** The spawn queue of `start`. Default: a new queue with a timer. */
  readonly queue?: SpawnQueue<RunnerHandle>
}

/** What {@link createJobsProvider} gives: the provider and the runtime that it shares with the tools. */
export interface JobsProvider extends BackgroundProvider {
  readonly runtime: JobsRuntime
  /** The ids of the completions that core answered `retry`, in post order. */
  retryIds(): readonly string[]
  /** Stop the retry beat (session close). */
  dispose(): void
}

/** A short title from a tool input: the first string field that names the work. Pure. */
export function titleOf(input: unknown): string {
  if (!input || typeof input !== "object")
    return typeof input === "string" ? oneLine(input, TITLE_CHARS) : ""
  const rec = input as Record<string, unknown>
  for (const k of TITLE_FIELDS) {
    const v = rec[k]
    if (typeof v === "string" && v.trim().length > 0) return oneLine(v, TITLE_CHARS)
  }
  return ""
}

/** A one-line summary of a tool input. Pure. */
export function summaryOf(input: unknown): string {
  let text: string
  try {
    text = typeof input === "string" ? input : (JSON.stringify(input) ?? "")
  } catch {
    text = String(input)
  }
  return oneLine(text, SUMMARY_CHARS)
}

/**
 * The handle text of a promoted call (PROPOSAL 12). The first line names who
 * moved the call and the job id. The next lines say that the result arrives
 * by itself. The text of `describe` (from `req.describeHandle`) comes last.
 * Pure.
 *
 * @param r - The job record.
 * @param req - The trigger and the start of the call.
 * @param now - Epoch ms of the promote.
 * @param describe - The text of the tool, or `undefined`.
 */
export function handleText(
  r: JobRecord,
  req: Pick<AdoptRequest, "trigger" | "startedAt">,
  now: number,
  describe?: string,
): string {
  const label = jobLabel(r)
  let first: string
  switch (req.trigger) {
    case "user":
      first = `The user moved this call to the background as job ${r.id} (${label}).`
      break
    case "policy":
      first =
        `This call ran longer than ${formatElapsed(Math.max(0, now - req.startedAt))}, ` +
        `so it moved to the background as job ${r.id} (${label}).`
      break
    case "model":
      first = `Started in the background as job ${r.id} (${label}), as you asked.`
      break
    default: {
      const exhaustive: never = req.trigger
      first = `This call moved to the background as job ${r.id} (${String(exhaustive)}).`
    }
  }
  const lines = [
    first,
    `The final result will arrive by itself as a job-result block for job ${r.id}.`,
    `Do not run it again. Do not poll. Use JobWait ${r.id} only if you cannot go on without it.`,
  ]
  const extra = describe?.trim()
  return extra ? `${lines.join("\n")}\n\n${extra}` : lines.join("\n")
}

/** The status view of a record. Pure. */
export function statusViewOf(r: JobRecord, now: number): JobStatusView {
  const s = r.state
  return {
    jobId: r.id,
    tool: r.tool,
    ...(r.callId !== undefined ? { callId: r.callId } : {}),
    status: isTerminal(s) ? toEndStatus(s) : s.status,
    startedAt: r.jobStartedAt ?? r.spawnedAt,
    ...(isTerminal(s) ? { settledAt: s.endedAt } : {}),
    summary: rowText(r, now),
  }
}

/** Call `describe` and keep its text. A throw gives `undefined`. */
function safeDescribe(describe: (() => string) | undefined): string | undefined {
  if (!describe) return undefined
  try {
    const t = describe()
    return typeof t === "string" ? t : undefined
  } catch {
    return undefined
  }
}

/**
 * Make the provider of one session. The factory export calls it with the
 * defaults. It reconciles the active records and posts each terminal one
 * before it returns.
 *
 * @param ctx - The provider context from core.
 * @param opts - Options.
 */
export function createJobsProvider(
  ctx: BackgroundProviderContext,
  opts: JobsProviderOptions = {},
): JobsProvider {
  const sink = ctx.agent.jobResults
  const now = opts.now ?? Date.now
  const setTimer = opts.setTimer ?? realSetTimer
  const config = opts.config ?? EMPTY_JOBS_CONFIG
  const sessionsDir = opts.sessionsDir ?? defaultSessionsDir()
  const queue = opts.queue ?? new SpawnQueue<RunnerHandle>({ now })
  /** Completions that core answered `retry`: posted again on the beat and at each settle. */
  const retry = new Map<string, JobCompletion>()
  let clearBeat: (() => void) | undefined
  let disposed = false
  const send = (c: JobCompletion): void => {
    if (runtime.service.post(c, sink) === "retry") retry.set(c.jobId, c)
    else retry.delete(c.jobId)
  }
  const retryAll = (): void => {
    clearBeat = undefined
    for (const c of [...retry.values()]) send(c)
    armBeat()
  }
  function armBeat(): void {
    if (disposed || clearBeat || retry.size === 0) return
    clearBeat = setTimer(retryAll, RETRY_POST_MS)
  }
  const post = (c: JobCompletion): void => {
    // A new settle is a good time to try the waiting ones again.
    for (const old of [...retry.values()]) if (old.jobId !== c.jobId) send(old)
    send(c)
    armBeat()
  }
  const runtime = createJobsRuntime({
    sessionsDir,
    sessionId: ctx.agent.sessionId,
    queue: queue as SpawnQueue<unknown>,
    now,
    onCompletion: post,
  })
  setJobsRuntime(sessionsDir, ctx.agent.sessionId, runtime)
  const { service, registry } = runtime
  const store = service.store

  async function adopt(req: AdoptRequest): Promise<AdoptResult> {
    const timeoutMs = resolveAdoptTimeout(req.tool, req.background, config)
    const record = service.create({
      tool: req.tool,
      title: titleOf(req.input),
      callId: req.callId,
      inputSummary: summaryOf(req.input),
      cwd: ctx.cwd,
      timeoutMs,
      spec: { kind: "in-process" },
    })
    const id = record.id
    let timedOut = false
    let stopReason: string | undefined
    const clearDeadline =
      timeoutMs === null
        ? () => {}
        : setTimer(() => {
            timedOut = true
            req.control.abort(TIMEOUT_REASON)
          }, timeoutMs)
    const stateOf = (_res: ToolResult, endedAt: number): TerminalState | undefined => {
      if (timedOut) return { status: "timedout", endedAt, timeoutMs: timeoutMs ?? 0 }
      if (stopReason !== undefined) return { status: "stopped", endedAt, reason: stopReason }
      if (req.control.signal.aborted) {
        const why = req.control.signal.reason
        return { status: "stopped", endedAt, reason: typeof why === "string" ? why : "stopped" }
      }
      return undefined
    }
    const settled = service
      .settleWhen(id, req.pending, stateOf)
      .then((c) => {
        clearDeadline()
        untrack()
        if (c) post(c)
      })
      .catch(() => {
        // A failed settle keeps the record active. The next reconcile posts it.
        clearDeadline()
        untrack()
      })
    const untrack = registry.track(id, {
      stop(reason) {
        stopReason ??= reason
        req.control.abort(reason)
      },
      settled,
    })
    const content = handleText(record, req, now(), safeDescribe(req.describeHandle))
    return {
      ok: true,
      jobId: id,
      logPath: record.logPath ?? store.paths.log(id),
      handle: { content, isError: false },
    }
  }

  /** Settle a runner job from its sidecar when the runner exits. */
  function finishRunner(id: string, h: RunnerHandle): void {
    h.closeStdin()
    const r = store.get(id)
    if (!r || isTerminal(r.state)) return
    const sc = r.statusPath ? readSidecarFile(r.statusPath) : undefined
    const at = now()
    const fromSidecar = sc ? sidecarState(sc, at) : undefined
    const state: TerminalState =
      fromSidecar && isTerminal(fromSidecar)
        ? fromSidecar
        : { status: "lost", endedAt: at, note: RUNNER_GONE_NOTE }
    if (sc?.jobPid !== undefined) service.update(id, { jobPid: brandPid(sc.jobPid) })
    const log = r.logPath ? readJobLog(r.logPath) : undefined
    const head = stateText(state)
    const body = log && log.trim().length > 0 ? `${head}\n\n${log}` : head
    const c = service.settle(id, state, { content: body, isError: toEndStatus(state) !== "done" })
    if (c) post(c)
  }

  const jobs: JobsClient = {
    start(spec: JobStartSpec) {
      const record = service.create({
        tool: spec.tool,
        title: oneLine(spec.description ?? spec.argv.join(" "), TITLE_CHARS),
        inputSummary: oneLine(spec.argv.join(" "), SUMMARY_CHARS),
        cwd: spec.cwd,
        timeoutMs: spec.timeoutMs,
        spec: { kind: "process", argv: [...spec.argv], host: "detached" },
      })
      const id = record.id
      const argv = opts.runnerArgv ?? runnerArgv(ctx.packageDir)
      const launch = (): RunnerHandle =>
        launchRunner(
          {
            id,
            argv: spec.argv,
            cwd: spec.cwd,
            env: spec.env,
            logPath: record.logPath ?? store.paths.log(id),
            statusPath: record.statusPath ?? store.paths.status(id),
            timeoutMs: spec.timeoutMs,
          },
          { argv, ...(opts.runnerSpawn ? { spawn: opts.runnerSpawn } : {}) },
        )
      service.startQueued(queue, record, launch, {
        onStarted(h) {
          service.update(id, { runnerPid: brandPid(h.pid), jobStartedAt: now() })
          const settled = h.exited.then(
            () => finishRunner(id, h),
            () => finishRunner(id, h),
          )
          const untrack = registry.track(id, { stop: (reason) => h.stop(reason), settled })
          void settled.finally(() => {
            untrack()
            queue.kick()
          })
        },
        onFailed(r) {
          if (!isTerminal(r.state)) return
          const stored = store.readResult(r.id)
          const result: ToolResult = stored
            ? { content: stored.content, isError: stored.isError }
            : { content: stateText(r.state), isError: true }
          post(completionOf(r, result))
        },
      })
      return Promise.resolve({ jobId: id })
    },
    status(jobId) {
      const r = store.get(jobId)
      return Promise.resolve(r ? statusViewOf(r, now()) : undefined)
    },
    stop(jobId, reason = DEFAULT_STOP_REASON) {
      const c = service.stopQueued(queue, jobId, reason)
      if (c) {
        post(c)
        return Promise.resolve(true)
      }
      return Promise.resolve(registry.stop(jobId, reason))
    },
    list() {
      const at = now()
      return Promise.resolve(store.listActive().map((r) => statusViewOf(r, at)))
    },
  }

  try {
    const answers = service.reconcileAndPost(sink, opts.reconcileIO ?? realReconcileIO())
    for (const [id, answer] of answers) {
      if (answer !== "retry") continue
      const r = store.get(id)
      const stored = store.readResult(id)
      if (r && stored && isTerminal(r.state)) {
        retry.set(id, completionOf(r, { content: stored.content, isError: stored.isError }))
      }
    }
    armBeat()
  } catch {
    // Reconcile is best effort. A record it cannot read stays for the next start.
  }

  return {
    port: { adopt },
    jobs,
    runtime,
    retryIds: () => [...retry.keys()],
    dispose() {
      disposed = true
      clearBeat?.()
      clearBeat = undefined
    },
  }
}

/**
 * The `headless.backgroundPort` export: one provider per session, with the
 * user config of `plugins["ma-jobs"]`.
 */
const factory: BackgroundProviderFactory = (ctx) =>
  createJobsProvider(ctx, { config: loadJobsConfig() })

export default factory
