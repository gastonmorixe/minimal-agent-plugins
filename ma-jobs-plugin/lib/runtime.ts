/**
 * The job runtime of one session: what the job tools share (PROPOSAL 8).
 *
 * The runtime holds the {@link JobService} (and through it the store), the
 * {@link JobRegistry} of live handles, the optional spawn queue, and the byte
 * budget of a read. The tool handlers get it from {@link jobsRuntimeFor}. The
 * job service wiring (a later phase) makes the same runtime for the session
 * and puts its live handles in `registry`. Because the harness loads a
 * handler module once and reuses it, the runtime of a session lives in a
 * module-level map, as the registry of `ma-background-plugin` does.
 *
 * @module lib/runtime
 */

import type { ToolContext } from "./host-types.ts"
import { JobRegistry } from "./job-registry.ts"
import { KILL_GRACE_MS, resolveReadBytes } from "./limits.ts"
import { defaultSessionsDir } from "./paths.ts"
import { JobService } from "./service.ts"
import type { SpawnQueue } from "./spawn-queue.ts"
import { JobStore } from "./store.ts"
import type { JobCompletion } from "./types.ts"

/** The default ms between two checks of `JobWait`. */
export const DEFAULT_POLL_MS = 100

/** How long `JobStop` waits for the end of a stopped job: the kill grace and a margin. */
export const DEFAULT_STOP_WAIT_MS = KILL_GRACE_MS + 500

/** What the job tools share for one session. */
export interface JobsRuntime {
  /** The job service. The store is `service.store`. */
  readonly service: JobService
  /** The live handles. */
  readonly registry: JobRegistry
  /** The spawn queue of queued jobs. Absent: no job is queued by this host. */
  readonly queue?: SpawnQueue<unknown>
  /** The byte budget of one `JobOutput` read and one `JobWait` result. */
  readonly maxReadBytes: number
  /** Epoch ms clock. */
  readonly now: () => number
  /** The ms between two checks of `JobWait`. Default 100. */
  readonly pollMs: number
  /** How long `JobStop` waits for a stopped job to settle, in ms. */
  readonly stopWaitMs: number
  /**
   * Called before each check of `JobWait` and before a status read. The
   * wiring can reconcile the sidecar of a detached job here.
   */
  readonly refresh?: () => void
  /**
   * Called with each completion that a tool settles itself (a queued job that
   * `JobStop` cancels). The wiring posts it to core and archives the job.
   */
  readonly onCompletion?: (c: JobCompletion) => void
}

/** Options of {@link createJobsRuntime}. */
export interface CreateJobsRuntimeOptions {
  readonly sessionsDir: string
  readonly sessionId: string
  readonly queue?: SpawnQueue<unknown>
  readonly maxReadBytes?: number
  readonly now?: () => number
  readonly pollMs?: number
  readonly stopWaitMs?: number
  readonly refresh?: () => void
  readonly onCompletion?: (c: JobCompletion) => void
  readonly registry?: JobRegistry
}

/**
 * Make a runtime over `<sessionsDir>/<sid>.jobs/`. It opens the store.
 *
 * @param opts - Options.
 */
export function createJobsRuntime(opts: CreateJobsRuntimeOptions): JobsRuntime {
  const now = opts.now ?? Date.now
  const store = new JobStore(opts.sessionsDir, opts.sessionId).open()
  return {
    service: new JobService(store, { now }),
    registry: opts.registry ?? new JobRegistry(),
    ...(opts.queue ? { queue: opts.queue } : {}),
    maxReadBytes: resolveReadBytes(opts.maxReadBytes),
    now,
    pollMs: Math.max(1, Math.floor(opts.pollMs ?? DEFAULT_POLL_MS)),
    stopWaitMs: Math.max(0, Math.floor(opts.stopWaitMs ?? DEFAULT_STOP_WAIT_MS)),
    ...(opts.refresh ? { refresh: opts.refresh } : {}),
    ...(opts.onCompletion ? { onCompletion: opts.onCompletion } : {}),
  }
}

const runtimes = new Map<string, JobsRuntime>()

/** The key of a runtime: the sessions dir and the session id. */
function keyOf(sessionsDir: string, sessionId: string): string {
  return `${sessionsDir}\u0000${sessionId}`
}

/**
 * Give the runtime of a session to the handlers. The service wiring calls it
 * once at start. A second call for the same session replaces the first.
 */
export function setJobsRuntime(sessionsDir: string, sessionId: string, rt: JobsRuntime): void {
  runtimes.set(keyOf(sessionsDir, sessionId), rt)
}

/**
 * The runtime of a session. When the wiring did not set one, the first call
 * makes a runtime with no live handles and no queue. Then a running job that
 * this process does not hold can be read, but not stopped.
 */
export function jobsRuntimeFor(sessionsDir: string, sessionId: string): JobsRuntime {
  const key = keyOf(sessionsDir, sessionId)
  let rt = runtimes.get(key)
  if (!rt) {
    rt = createJobsRuntime({ sessionsDir, sessionId })
    runtimes.set(key, rt)
  }
  return rt
}

/**
 * The runtime for a tool call, or `undefined` when the context has no
 * session id. The sessions dir comes from the plugin env
 * (`MINIMAL_AGENT_HOME`).
 */
export function runtimeFromCtx(ctx: ToolContext): JobsRuntime | undefined {
  const sid = ctx.agent?.sessionId
  if (!sid) return undefined
  return jobsRuntimeFor(defaultSessionsDir(ctx.env as NodeJS.ProcessEnv), sid)
}

/** Test seam: forget every runtime, so a test starts clean. */
export function resetJobsRuntimes(): void {
  runtimes.clear()
}
