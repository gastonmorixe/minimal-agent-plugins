/**
 * The stop step of `cud stop` and `cud restart`, and the lock check of
 * `cud status`. It is apart from `bin/cud.ts`, so a test can run it with fake
 * effects and no helper.
 *
 * @module lib/stop-daemon
 */

import { isExpectedDaemonPid, readDaemonLockMeta, stopPidWithEscalation } from "./client.ts"
import { daemonLockPathFor } from "./paths.ts"
import { pidAlive } from "./spawn-lock.ts"

/**
 * The live process that `<sock>.lock` names. `refused`: it started after the
 * lock was written, so another process reused the pid of the helper.
 */
export type LockHolder = { kind: "none" } | { kind: "daemon" | "refused"; pid: number }

/** The effects of {@link lockHolder} and {@link stopScopedDaemon}. */
export interface StopDaemonDeps {
  /** The pid that the helper gives in its `/ping`, or undefined with no answer. */
  pingPid?: (sock: string) => Promise<number | undefined>
  /** The start time of a process in epoch ms. Default: from `ps`. */
  readStartTime?: (pid: number) => number | null
  /** Default: `pidAlive`. */
  isPidAlive?: (pid: number) => boolean
  /** Default: `stopPidWithEscalation`. */
  stop?: typeof stopPidWithEscalation
}

/** The result of {@link stopScopedDaemon}. `detail` is the text for the user. */
export interface StopOutcome {
  kind: "not-running" | "stopped" | "failed" | "refused"
  detail: string
}

/** Read which live process `<sock>.lock` names. It changes no file. */
export function lockHolder(sock: string, deps: StopDaemonDeps = {}): LockHolder {
  const meta = readDaemonLockMeta(sock)
  if (meta === undefined || !(deps.isPidAlive ?? pidAlive)(meta.pid)) return { kind: "none" }
  const expected = isExpectedDaemonPid(meta, deps.readStartTime)
  return { kind: expected ? "daemon" : "refused", pid: meta.pid }
}

/** The text for a `refused` lock holder. */
export function refusedText(sock: string, pid: number): string {
  return `the helper does not answer, and pid ${pid} in ${daemonLockPathFor(sock)} started after the lock was written. It is probably another process, so no signal was sent. If a ComputerUseHelper process runs, quit it in Activity Monitor.`
}

/**
 * Stop the daemon of `sock` with `SIGTERM`, then `SIGKILL`. The pid comes from
 * `/ping`, or from `<sock>.lock` when the helper does not answer.
 */
export async function stopScopedDaemon(
  sock: string,
  deps: StopDaemonDeps = {},
): Promise<StopOutcome> {
  let pid = await deps.pingPid?.(sock)
  if (pid === undefined) {
    const holder = lockHolder(sock, deps)
    if (holder.kind === "none") return { kind: "not-running", detail: "not running" }
    if (holder.kind === "refused") {
      return { kind: "refused", detail: refusedText(sock, holder.pid) }
    }
    pid = holder.pid
  }
  const res = await (deps.stop ?? stopPidWithEscalation)(pid)
  return res.stopped
    ? { kind: "stopped", detail: `stopped (pid ${pid})` }
    : { kind: "failed", detail: res.reason }
}
