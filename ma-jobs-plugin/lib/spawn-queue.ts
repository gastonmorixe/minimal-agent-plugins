/**
 * The spawn retry queue (PROPOSAL 6.5, row "OS refuses a new process").
 *
 * When the OS refuses a new process with `EAGAIN`, `EMFILE`, `ENFILE` or
 * `ENOMEM`, the job is not refused. It waits here with status `queued`. The
 * queue tries again in FIFO order at each {@link SpawnQueue.kick} (call it
 * when a running job settles) and on a backoff timer from 1 s to 60 s. Other
 * spawn errors (`ENOENT`, `EACCES`) fail at once. {@link SpawnQueue.cancel}
 * removes a queued job (`JobStop` gives it `stopped`).
 *
 * There is no count cap: the OS gives the back pressure.
 *
 * @module lib/spawn-queue
 */

import { spawnRetryDelayMs } from "./limits.ts"
import { errnoOf, RETRYABLE_SPAWN_ERRNOS } from "./supervise.ts"

/** The answer of one start try. */
export type StartTry<H> =
  | { readonly ok: true; readonly value: H }
  | { readonly ok: false; readonly errno: string; readonly error: string; readonly retry: boolean }

/** Try to start a job: call `start`, turn a thrown errno into a {@link StartTry}. */
export function tryStart<H>(start: () => H): StartTry<H> {
  try {
    return { ok: true, value: start() }
  } catch (e) {
    const errno = errnoOf(e) ?? "UNKNOWN"
    return {
      ok: false,
      errno,
      error: e instanceof Error ? e.message : String(e),
      retry: RETRYABLE_SPAWN_ERRNOS.has(errno),
    }
  }
}

/** The events of a queued job. */
export interface QueuedJobEvents<H> {
  /** The job started. `waitedMs` counts from the first refusal. */
  started(handle: H, waitedMs: number): void
  /** A retry was refused again. */
  refused?(errno: string, attempts: number): void
  /** A retry failed with an error that does not retry (for example ENOENT). */
  failed(errno: string, error: string): void
}

interface Entry<H> {
  readonly id: string
  readonly start: () => H
  readonly events: QueuedJobEvents<H>
  readonly since: number
  attempts: number
  errno: string
}

/** Options of {@link SpawnQueue}. */
export interface SpawnQueueOptions {
  readonly now?: () => number
  /** The backoff delay after `attempts` refusals. Default 1 s doubling to 60 s. */
  readonly delayMs?: (attempts: number) => number
  /** Use a timer. Default true. Tests call {@link SpawnQueue.kick} instead. */
  readonly timer?: boolean
}

/** A view of one queued job. */
export interface QueuedView {
  readonly id: string
  readonly since: number
  readonly attempts: number
  readonly errno: string
}

/** The FIFO queue of jobs that wait for the OS to accept a new process. */
export class SpawnQueue<H> {
  private readonly entries: Entry<H>[] = []
  private readonly now: () => number
  private readonly delayMs: (attempts: number) => number
  private readonly useTimer: boolean
  private timer: ReturnType<typeof setTimeout> | undefined
  private draining = false

  /**
   * Make a queue.
   *
   * @param opts - Options.
   */
  constructor(opts: SpawnQueueOptions = {}) {
    this.now = opts.now ?? Date.now
    this.delayMs = opts.delayMs ?? spawnRetryDelayMs
    this.useTimer = opts.timer ?? true
  }

  /** The count of queued jobs. */
  get size(): number {
    return this.entries.length
  }

  /** The queued jobs, oldest first. */
  list(): QueuedView[] {
    return this.entries.map((e) => ({
      id: e.id,
      since: e.since,
      attempts: e.attempts,
      errno: e.errno,
    }))
  }

  /** True when `id` waits in the queue. */
  has(id: string): boolean {
    return this.entries.some((e) => e.id === id)
  }

  /**
   * Try to start a job now. When the OS refuses with a retryable errno, the
   * job joins the queue and the answer is `queued`. Another error is
   * `failed`. A queued job never starts before an older queued job.
   */
  submit(
    id: string,
    start: () => H,
    events: QueuedJobEvents<H>,
  ):
    | { readonly status: "started"; readonly handle: H }
    | { readonly status: "queued"; readonly errno: string }
    | { readonly status: "failed"; readonly errno: string; readonly error: string } {
    if (this.entries.length === 0) {
      const t = tryStart(start)
      if (t.ok) return { status: "started", handle: t.value }
      if (!t.retry) return { status: "failed", errno: t.errno, error: t.error }
      this.entries.push({ id, start, events, since: this.now(), attempts: 1, errno: t.errno })
      this.arm()
      return { status: "queued", errno: t.errno }
    }
    this.entries.push({ id, start, events, since: this.now(), attempts: 0, errno: "QUEUED" })
    this.arm()
    return { status: "queued", errno: this.entries[0]?.errno ?? "EAGAIN" }
  }

  /** Remove a queued job. Returns true when it was in the queue. */
  cancel(id: string): boolean {
    const i = this.entries.findIndex((e) => e.id === id)
    if (i < 0) return false
    this.entries.splice(i, 1)
    if (this.entries.length === 0) this.disarm()
    return true
  }

  /**
   * Try the queued jobs in FIFO order until the OS refuses again. Call it
   * when a running job settles. Returns the count of started jobs.
   */
  kick(): number {
    if (this.draining) return 0
    this.draining = true
    let started = 0
    try {
      while (this.entries.length > 0) {
        const e = this.entries[0]
        if (!e) break
        const t = tryStart(e.start)
        if (t.ok) {
          this.entries.shift()
          started++
          e.events.started(t.value, this.now() - e.since)
          continue
        }
        if (!t.retry) {
          this.entries.shift()
          e.events.failed(t.errno, t.error)
          continue
        }
        e.attempts++
        e.errno = t.errno
        e.events.refused?.(t.errno, e.attempts)
        break
      }
    } finally {
      this.draining = false
    }
    this.disarm()
    this.arm()
    return started
  }

  /** Stop the timer. The queued jobs stay. */
  dispose(): void {
    this.disarm()
  }

  private arm(): void {
    if (!this.useTimer || this.timer || this.entries.length === 0) return
    const head = this.entries[0]
    this.timer = setTimeout(
      () => {
        this.timer = undefined
        this.kick()
      },
      this.delayMs(Math.max(1, head?.attempts ?? 1)),
    )
    this.timer.unref?.()
  }

  private disarm(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }
}
