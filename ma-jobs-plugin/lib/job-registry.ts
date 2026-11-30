/**
 * The registry of live job handles (PROPOSAL 8).
 *
 * A running job has a stop function in this process: the `stop` of a
 * {@link JobHandle} from `superviseJob`, or the `stop` of a runner handle for a
 * detached job. The job tools find it here by job id. `JobStop` calls it and
 * `JobWait` can wake on `settled`.
 *
 * The registry holds no job record. The store owns the records. A handle
 * that the harness does not hold (a job of another process) has no entry
 * here, and the tools say so.
 *
 * @module lib/job-registry
 */

/** The live part of a running job, as the job tools need it. */
export interface LiveJob {
  /** Ask the work to stop. The job then settles through its own path. */
  stop(reason: string): void
  /** Resolves when the job settles. Optional. `JobWait` wakes on it. */
  readonly settled?: Promise<unknown>
}

/** The live handles of one session, by job id. */
export class JobRegistry {
  private readonly live = new Map<string, LiveJob>()

  /**
   * Track the live handle of a job. A second call for the same id replaces
   * the first.
   *
   * @param id - The job id.
   * @param job - The live handle.
   * @returns A function that removes this handle (and no other one).
   */
  track(id: string, job: LiveJob): () => void {
    this.live.set(id, job)
    return () => {
      if (this.live.get(id) === job) this.live.delete(id)
    }
  }

  /** The live handle of a job, or `undefined`. */
  get(id: string): LiveJob | undefined {
    return this.live.get(id)
  }

  /** True when the registry holds a handle for `id`. */
  has(id: string): boolean {
    return this.live.has(id)
  }

  /** The ids with a live handle, in the order they were tracked. */
  ids(): string[] {
    return [...this.live.keys()]
  }

  /** The count of live handles. */
  get size(): number {
    return this.live.size
  }

  /** Forget the handle of a job. Returns true when there was one. */
  untrack(id: string): boolean {
    return this.live.delete(id)
  }

  /**
   * Call the stop function of a job.
   *
   * @returns false when the registry holds no handle for `id`.
   */
  stop(id: string, reason: string): boolean {
    const job = this.live.get(id)
    if (!job) return false
    job.stop(reason)
    return true
  }
}
