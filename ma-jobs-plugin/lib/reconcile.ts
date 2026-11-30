/**
 * Reconcile at start (PROPOSAL 8, D1).
 *
 * A pure reducer, {@link reconcile}, and an IO shell, {@link runReconcile}.
 *
 * Rules for each record in `active.jsonl`:
 *
 * - Terminal already (settled, but core did not answer the post): post again.
 * - Owner alive (the same pid and the same start): no change.
 * - Detached process job of a dead owner: the runner saw stdin EOF. A
 *   terminal sidecar gives its status. A missing sidecar, or a `running`
 *   sidecar with a dead runner, gives `lost`. A `running` sidecar with a
 *   live runner waits for the next pass.
 * - In-process job or queued job of a dead owner: `lost` with the note "the
 *   harness stopped before the job finished". When `jobPid` is alive and its
 *   start matches `jobStartedAt`, the group gets SIGTERM, then SIGKILL after
 *   2 s. Else the job is only marked.
 *
 * Every terminal record is in `toPost`. The caller posts each one and
 * archives it on every answer.
 *
 * @module lib/reconcile
 */

import { readFileSync } from "node:fs"

import { KILL_GRACE_MS } from "./limits.ts"
import { isTerminal, type JobRecord, type JobState } from "./model.ts"
import { pidAlive, processStartedAt, sameStart } from "./proc.ts"
import { parseSidecar, type Sidecar } from "./runner-core.ts"
import type { JobStore } from "./store.ts"
import { groupAlive, killGroup } from "./supervise.ts"

/** The note of a job whose harness died. */
export const LOST_NOTE = "the harness stopped before the job finished"

/** What the shell saw about one record. */
export interface JobProbe {
  /** The owner harness is alive and is the same process (start time match). */
  readonly ownerAlive: boolean
  /** The detached runner is alive. */
  readonly runnerAlive?: boolean
  /** The runner sidecar, when present and valid. */
  readonly sidecar?: Sidecar
  /** The job leader is alive and its start matches `jobStartedAt`. */
  readonly jobMatches?: boolean
}

/** The input of {@link reconcile}. */
export interface ReconcileInput {
  readonly records: readonly JobRecord[]
  readonly probes: ReadonlyMap<string, JobProbe>
  readonly now: number
}

/** The output of {@link reconcile}. */
export interface ReconcileOutput {
  /** The records that changed. */
  readonly changed: JobRecord[]
  /** The process groups to kill (leader pids). */
  readonly kill: number[]
  /** Every terminal record, to post to core. */
  readonly toPost: JobRecord[]
}

/** Map a terminal sidecar to a job state. Pure. */
export function sidecarState(s: Sidecar, now: number): JobState | undefined {
  const endedAt = s.endedAt ?? now
  switch (s.phase) {
    case "running":
      return undefined
    case "exited":
      return {
        status: "exited",
        endedAt,
        exitCode: s.exitCode ?? null,
        ...(s.signal ? { signal: s.signal } : {}),
      }
    case "timedout":
      return { status: "timedout", endedAt, timeoutMs: s.timeoutMs ?? 0 }
    case "stopped":
      return { status: "stopped", endedAt, reason: s.reason ?? "stopped" }
    case "failed":
      return { status: "failed", endedAt, error: s.error ?? "spawn failed" }
    default: {
      const exhaustive: never = s.phase
      throw new Error(`unknown sidecar phase: ${String(exhaustive)}`)
    }
  }
}

/** The reconcile reducer. Pure. */
export function reconcile(input: ReconcileInput): ReconcileOutput {
  const changed: JobRecord[] = []
  const kill: number[] = []
  const toPost: JobRecord[] = []
  for (const r of input.records) {
    if (isTerminal(r.state)) {
      toPost.push(r)
      continue
    }
    const p = input.probes.get(r.id)
    if (!p || p.ownerAlive) continue
    let next: JobState | undefined
    const detached = r.spec.kind === "process" && r.spec.host === "detached"
    if (detached && r.state.status === "running") {
      const fromSidecar = p.sidecar ? sidecarState(p.sidecar, input.now) : undefined
      if (fromSidecar) next = fromSidecar
      else if (p.runnerAlive) continue
      else next = { status: "lost", endedAt: input.now, note: LOST_NOTE }
    } else {
      next = { status: "lost", endedAt: input.now, note: LOST_NOTE }
      if (r.jobPid !== undefined && p.jobMatches) kill.push(r.jobPid)
    }
    const nr: JobRecord = { ...r, state: next }
    changed.push(nr)
    toPost.push(nr)
  }
  return { changed, kill, toPost }
}

/** The IO of {@link runReconcile}. */
export interface ReconcileIO {
  /** True when `pid` lives and started at `startedAt` (when given). */
  readonly alive: (pid: number, startedAt?: number) => boolean
  readonly readSidecar: (path: string) => Sidecar | undefined
  /** Kill a group: SIGTERM, then SIGKILL after the grace. */
  readonly killGroup: (pid: number) => void
  readonly now: () => number
}

/** Read and check a sidecar file. */
export function readSidecarFile(path: string): Sidecar | undefined {
  try {
    return parseSidecar(JSON.parse(readFileSync(path, "utf8")))
  } catch {
    return undefined
  }
}

/** SIGTERM to a group, then SIGKILL after 2 s when it still lives. */
export function termThenKill(pid: number): void {
  killGroup(pid, "SIGTERM")
  const t = setTimeout(() => {
    if (groupAlive(pid)) killGroup(pid, "SIGKILL")
  }, KILL_GRACE_MS)
  t.unref?.()
}

/**
 * Probe the active records, apply {@link reconcile}, write the changes to
 * the store and kill the matched groups.
 *
 * @returns The terminal records to post.
 */
export function runReconcile(store: JobStore, io: ReconcileIO): JobRecord[] {
  const records = store.listActive()
  const probes = new Map<string, JobProbe>()
  for (const r of records) {
    if (isTerminal(r.state)) continue
    const ownerAlive = io.alive(r.ownerPid, r.ownerStartedAt)
    if (ownerAlive) {
      probes.set(r.id, { ownerAlive })
      continue
    }
    probes.set(r.id, {
      ownerAlive,
      ...(r.runnerPid !== undefined ? { runnerAlive: io.alive(r.runnerPid) } : {}),
      ...(r.statusPath ? { sidecar: io.readSidecar(r.statusPath) } : {}),
      ...(r.jobPid !== undefined
        ? { jobMatches: r.jobStartedAt !== undefined && io.alive(r.jobPid, r.jobStartedAt) }
        : {}),
    })
  }
  const out = reconcile({ records, probes, now: io.now() })
  for (const r of out.changed) store.put(r)
  for (const pid of out.kill) io.killGroup(pid)
  return out.toPost
}

/**
 * The real {@link ReconcileIO}. A start time check runs `ps` only when the
 * pid is alive. When `ps` gives no answer, a live pid counts as alive for an
 * owner check, but never as a match for a kill.
 */
export function realReconcileIO(): ReconcileIO {
  return {
    alive(pid, startedAt) {
      if (!pidAlive(pid)) return false
      if (startedAt === undefined) return true
      const real = processStartedAt(pid)
      return real !== undefined && sameStart(real, startedAt)
    },
    readSidecar: readSidecarFile,
    killGroup: termThenKill,
    now: Date.now,
  }
}
