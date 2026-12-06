/**
 * The activity probe of the live panel: what each job printed last, and when
 * its log last grew.
 *
 * One {@link ActivityTracker} lives in the heartbeat module, so its memory
 * stays from tick to tick.
 *
 * The IO is sync, and it runs on the heartbeat tick, like the rest of the
 * heartbeat (the reconcile also reads its files sync). The cost of one tick
 * is bounded: one `stat` for each visible job, and one read of at most
 * {@link TAIL_BYTES} bytes for each job whose log changed (size or change
 * time). This is also true for a very fast or a very large log.
 *
 * @module lib/activity
 */

import { closeSync, openSync, readSync, statSync } from "node:fs"

import { decodeTail, summarizeTail, type TailSummary } from "./tail-clean.ts"
import type { JobRecord } from "./types.ts"

/** The max bytes that one probe reads from the end of a log. */
export const TAIL_BYTES = 4096

/** File facts that the probe needs. */
export interface LogStat {
  readonly size: number
  readonly mtimeMs: number
}

/** The IO port of the probe. Tests give a fake. */
export interface ActivityIO {
  /** Size and change time of a file, or undefined when it does not exist. */
  stat(path: string): LogStat | undefined
  /** Read `length` bytes at `position`, or undefined on an error. */
  read(path: string, position: number, length: number): Uint8Array | undefined
}

/** What the panel knows about the output of one job. */
export interface Activity {
  /** Epoch ms of the last log growth (or of the job start when no output came). */
  readonly lastGrowthAt: number
  /** The log size at the last probe, in bytes. */
  readonly size: number
  /** The cleaned tail: the last line and the last failure line. */
  readonly tail: TailSummary
}

/** The real file IO: `statSync` and a bounded `readSync`. */
export function realActivityIO(): ActivityIO {
  return {
    stat(path) {
      try {
        const s = statSync(path)
        return { size: s.size, mtimeMs: s.mtimeMs }
      } catch {
        return undefined
      }
    },
    read(path, position, length) {
      let fd: number | undefined
      try {
        fd = openSync(path, "r")
        const buf = new Uint8Array(length)
        const n = readSync(fd, buf, 0, length, position)
        return buf.subarray(0, n)
      } catch {
        return undefined
      } finally {
        if (fd !== undefined) closeSync(fd)
      }
    },
  }
}

/**
 * Read and clean the last {@link TAIL_BYTES} of a log of `size` bytes.
 * Undefined when the read fails.
 */
function readTail(io: ActivityIO, path: string, size: number): TailSummary | undefined {
  if (size <= 0) return {}
  const start = Math.max(0, size - TAIL_BYTES)
  const bytes = io.read(path, start, size - start)
  if (!bytes) return undefined
  return summarizeTail(decodeTail(bytes, start > 0), start > 0)
}

/** Epoch ms of the job start, or `fallback` when the record has no valid time. */
function startMs(r: JobRecord, fallback: number): number {
  const ms = Date.parse(r.spawnedAt)
  return Number.isFinite(ms) ? ms : fallback
}

/**
 * Keep the activity of each job across ticks. Not pure: it holds the state
 * of the last probe of each job id.
 */
export class ActivityTracker {
  private readonly byId = new Map<string, Activity>()
  /** The log change time at the last good probe of each job id. */
  private readonly mtimeById = new Map<string, number>()

  constructor(private readonly io: ActivityIO = realActivityIO()) {}

  /**
   * Probe the log of one job at `nowMs`. The first probe of a job uses the
   * file change time as the last growth, so a restart does not show an old
   * silent job as active. When the size shrinks (a new log), the state
   * starts again. A change of the size or of the change time causes a new
   * read. When the read fails, the probe keeps the previous state and does
   * not save the new size, so the next tick tries again.
   */
  probe(r: JobRecord, nowMs: number): Activity {
    const prev = this.byId.get(r.id)
    const st = this.io.stat(r.logPath)
    const begin = startMs(r, nowMs)
    if (!st) {
      const none: Activity = prev ?? { lastGrowthAt: begin, size: 0, tail: {} }
      this.byId.set(r.id, none)
      return none
    }
    if (prev && st.size === prev.size && st.mtimeMs === this.mtimeById.get(r.id)) return prev

    let lastGrowthAt: number
    if (!prev) {
      // First probe: no output means "silent since the start".
      lastGrowthAt = st.size > 0 ? Math.max(begin, Math.min(nowMs, st.mtimeMs)) : begin
    } else {
      // The size or the change time changed (new output, or a new log).
      lastGrowthAt = nowMs
    }
    const tail = readTail(this.io, r.logPath, st.size)
    if (tail === undefined) {
      // The read failed: keep the previous state. Do not save the new size.
      return prev ?? { lastGrowthAt, size: 0, tail: {} }
    }
    const next: Activity = { lastGrowthAt, size: st.size, tail }
    this.byId.set(r.id, next)
    this.mtimeById.set(r.id, st.mtimeMs)
    return next
  }

  /** Forget the jobs that are not in `keep`, so the maps do not grow. */
  retain(keep: ReadonlySet<string>): void {
    for (const id of this.byId.keys()) if (!keep.has(id)) this.byId.delete(id)
    for (const id of this.mtimeById.keys()) if (!keep.has(id)) this.mtimeById.delete(id)
  }
}
