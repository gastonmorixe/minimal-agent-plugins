/**
 * A small cross-process lock file, made with an exclusive create (`wx`).
 *
 * Ported from `ma-chrome-cdp-plugin/lib/spawn-lock.ts` (the same pattern).
 * The file holds `{pid, time, token}`. A lock is stale when its pid is dead
 * or it is older than `staleMs`. A stale lock is removed and the create is
 * tried once more. Release removes the file only while it still holds this
 * holder's token.
 *
 * `ensureDaemon`, `recover`, and `bin/cud.ts` use it strictly on
 * `<sock>.spawn.lock` (NEVER `<sock>.lock`, which is the Swift daemon's
 * lifetime `flock`), so only one TS caller stops or starts a helper at a time.
 *
 * `DEFAULT_LOCK_STALE_MS` (45 s) exceeds the worst-case `ensureFrom` hold time
 * (~30 s), and `acquireLockWait` fails closed with {@link SpawnLockBusyError}
 * if the wait budget expires while a live holder owns the lock. That prevents
 * a second caller from breaking the lock and spawning a competing daemon.
 *
 * @module lib/spawn-lock
 */

import {
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs"
import { dirname } from "node:path"

/**
 * Default age (ms) after which a lock is stale even if its pid lives.
 * Exceeds worst-case `ensureFrom` hold time (~30 s) so a slow start never
 * gets broken mid-flight by a second caller.
 */
export const DEFAULT_LOCK_STALE_MS = 45_000

/** Default wait budget (ms) for {@link acquireLockWait} before failing closed. */
export const DEFAULT_LOCK_WAIT_MS = DEFAULT_LOCK_STALE_MS + 5_000

/** Releases a held lock. */
export type Release = () => void

/**
 * Error thrown by {@link acquireLockWait} when the wait budget expires while a
 * live process still holds the spawn lock (fail-closed behavior).
 */
export class SpawnLockBusyError extends Error {
  constructor(
    readonly lockPath: string,
    readonly timeoutMs: number,
    readonly holderPid?: number,
  ) {
    const holder = holderPid === undefined ? "" : ` (held by pid ${holderPid})`
    super(`spawn lock ${lockPath} remained busy for ${timeoutMs} ms${holder}`)
    this.name = "SpawnLockBusyError"
  }
}

/**
 * Error thrown by {@link tryAcquireLock} when the lock file cannot be made, for
 * example with no write access. The caller must not start a helper.
 */
export class SpawnLockFileError extends Error {
  constructor(
    readonly lockPath: string,
    cause: unknown,
  ) {
    const code = (cause as NodeJS.ErrnoException).code ?? String(cause)
    super(
      `cannot make the spawn lock file ${lockPath} (${code}), so no helper was started. Make sure that you can write to the folder ${dirname(lockPath)}, then try again.`,
      { cause },
    )
    this.name = "SpawnLockFileError"
  }
}

interface LockBody {
  pid: number
  time: number
  token: string
}

/**
 * True when `pid` names a live process. Signal 0 tests existence only.
 * EPERM means the process exists but belongs to another user.
 * See https://nodejs.org/api/process.html#processkillpid-signal.
 *
 * @param pid - The process id.
 */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"
  }
}

function readBody(path: string): Partial<LockBody> | undefined {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown
    return typeof v === "object" && v !== null ? (v as Partial<LockBody>) : undefined
  } catch {
    return undefined
  }
}

/** Read the holder PID from a spawn lock file, or undefined if missing/unreadable. */
export function readLockHolderPid(path: string): number | undefined {
  const pid = readBody(path)?.pid
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : undefined
}

/**
 * True when the lock at `path` is stale: dead pid, older than `staleMs`, or
 * unreadable and its mtime is older than `staleMs`. A missing file is stale.
 *
 * @param path - The lock file.
 * @param staleMs - Age after which a lock of a live pid is stale.
 * @param now - The time now, in ms.
 * @param alive - The pid check. Tests inject it.
 */
export function isLockStale(
  path: string,
  staleMs: number = DEFAULT_LOCK_STALE_MS,
  now: number = Date.now(),
  alive: (pid: number) => boolean = pidAlive,
): boolean {
  const body = readBody(path)
  if (body && typeof body.pid === "number" && typeof body.time === "number") {
    return !alive(body.pid) || now - body.time > staleMs
  }
  // Half-written or foreign content: judge by the file age.
  try {
    return now - statSync(path).mtimeMs > staleMs
  } catch {
    return true
  }
}

/**
 * Release the lock at `path` only if it still carries `token`. Uses an atomic
 * rename to `${path}.rel.${token}`, verifies the token on the moved file, and
 * restores the file with `linkSync` if another holder replaced it in between.
 *
 * @param path - The lock file.
 * @param token - The token written by the holder.
 * @param beforeRename - Test seam invoked after the initial read and before rename.
 */
export function releaseLock(path: string, token: string, beforeRename?: () => void): void {
  if (readBody(path)?.token !== token) return
  beforeRename?.()
  const moved = `${path}.rel.${token}`
  try {
    renameSync(path, moved)
  } catch {
    // already gone or moved by another caller
    return
  }
  if (readBody(moved)?.token !== token) {
    try {
      linkSync(moved, path)
    } catch {
      // a third caller holds the path now
    }
  }
  try {
    unlinkSync(moved)
  } catch {
    // already gone
  }
}

function readRaw(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

/**
 * Break the stale lock at `path` whose content was `staleRaw` when it was
 * judged stale. `renameSync` is atomic, so only one breaker moves a given
 * file. The mover then checks that it moved the stale file and not a fresh
 * lock that another breaker made in the meantime. A fresh lock is put back
 * with `linkSync` (fails with EEXIST, never overwrites), then the moved name
 * is removed.
 */
function breakStaleLock(path: string, staleRaw: string | undefined, token: string): void {
  const moved = `${path}.stale.${token}`
  try {
    renameSync(path, moved)
  } catch {
    // another breaker moved it first
    return
  }
  if (readRaw(moved) !== staleRaw) {
    try {
      linkSync(moved, path)
    } catch {
      // a third caller holds the path now
    }
  }
  try {
    unlinkSync(moved)
  } catch {
    // already gone
  }
}

/** Make the parent dir of `path`. True when the create can be tried again. */
function makeParent(path: string): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true })
    return true
  } catch {
    return false
  }
}

/** Convert an aborted AbortSignal's reason into an Error. */
function abortReasonError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  const err = new Error(reason === undefined ? "Aborted" : String(reason))
  err.name = "AbortError"
  return err
}

/** Sleep up to `ms`, settling immediately with rejection if `signal` aborts. */
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReasonError(signal))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortReasonError(signal as AbortSignal))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * Try once to take the lock. Returns a release fn, or undefined when a live
 * holder has it. A stale lock is broken (see `breakStaleLock`) and the
 * create is tried again. Throws {@link SpawnLockFileError} when the file cannot
 * be made.
 *
 * @param path - The lock file.
 * @param staleMs - Age after which a lock of a live pid is stale.
 * @param onStale - Test seam: runs after the lock is judged stale and before
 *   it is broken, so a test can interleave a second breaker.
 */
export function tryAcquireLock(
  path: string,
  staleMs: number = DEFAULT_LOCK_STALE_MS,
  onStale?: () => void,
): Release | undefined {
  let madeParent = false
  for (let i = 0; i < 3; i++) {
    const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
    let fd: number
    try {
      fd = openSync(path, "wx")
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === "ENOENT" && !madeParent) {
        madeParent = true
        if (makeParent(path)) continue
      }
      if (code !== "EEXIST") throw new SpawnLockFileError(path, e)
      const staleRaw = readRaw(path)
      if (!isLockStale(path, staleMs)) return undefined
      // isLockStale read the file again: keep its view only if it did not change.
      if (readRaw(path) !== staleRaw) continue
      onStale?.()
      breakStaleLock(path, staleRaw, token)
      continue
    }
    try {
      writeSync(fd, JSON.stringify({ pid: process.pid, time: Date.now(), token }))
    } finally {
      closeSync(fd)
    }
    return () => releaseLock(path, token)
  }
  return undefined
}

/**
 * Take the lock, polling every `pollMs` until `timeoutMs`. Fails closed by
 * throwing {@link SpawnLockBusyError} if `timeoutMs` expires while a live
 * holder still owns the lock, so two callers never spawn competing daemons.
 *
 * @param path - The lock file (`<sock>.spawn.lock`).
 * @param timeoutMs - The longest wait for a live holder.
 * @param pollMs - The time between tries.
 * @param staleMs - Age after which a lock of a live pid is stale.
 * @param signal - Optional abort signal that cancels waiting immediately.
 */
export async function acquireLockWait(
  path: string,
  timeoutMs: number = DEFAULT_LOCK_WAIT_MS,
  pollMs = 50,
  staleMs: number = DEFAULT_LOCK_STALE_MS,
  signal?: AbortSignal,
): Promise<Release> {
  const end = Date.now() + timeoutMs
  for (;;) {
    if (signal?.aborted) throw abortReasonError(signal)
    const r = tryAcquireLock(path, staleMs)
    if (r) return r
    const remaining = end - Date.now()
    if (remaining <= 0) {
      throw new SpawnLockBusyError(path, timeoutMs, readLockHolderPid(path))
    }
    await sleepAbortable(Math.min(pollMs, remaining), signal)
  }
}
