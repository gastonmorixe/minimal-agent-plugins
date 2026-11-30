/**
 * Process probes for reconcile: is a pid alive, and when did it start.
 *
 * The start time guards against pid reuse. Records store the spawn epoch
 * (PROPOSAL 9.7, "store the spawn epoch instead of parsing `ps -o lstart=`").
 * The probe reads `ps -o etime=`, whose format is the same on macOS and
 * Linux (`[[dd-]hh:]mm:ss`), and gives `now - etime`. It has a 1 s
 * resolution, so a match uses {@link START_MATCH_TOLERANCE_MS}.
 *
 * @module lib/proc
 */

import { errnoOf } from "./supervise.ts"

/** How far a probed start time can be from a stored start time. */
export const START_MATCH_TOLERANCE_MS = 3_000

/** True when `pid` is a live process (EPERM counts as alive). */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return errnoOf(e) === "EPERM"
  }
}

/** Parse a `ps -o etime=` value to ms, or `undefined`. Pure. */
export function parseEtime(text: string): number | undefined {
  const m = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(text)
  if (!m) return undefined
  const [, d, h, mm, ss] = m
  return (
    ((Number(d ?? 0) * 24 + Number(h ?? 0)) * 3600 + Number(mm ?? 0) * 60 + Number(ss ?? 0)) * 1000
  )
}

/** The epoch ms start of `pid`, from `ps`, or `undefined` when unknown. */
export function processStartedAt(pid: number, now: number = Date.now()): number | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  try {
    const r = Bun.spawnSync(["ps", "-o", "etime=", "-p", String(pid)], {
      stdout: "pipe",
      stderr: "ignore",
    })
    if (r.exitCode !== 0) return undefined
    const ms = parseEtime(r.stdout.toString())
    return ms === undefined ? undefined : now - ms
  } catch {
    return undefined
  }
}

/** True when two start times are the same process start. Pure. */
export function sameStart(a: number, b: number): boolean {
  return Math.abs(a - b) <= START_MATCH_TOLERANCE_MS
}
