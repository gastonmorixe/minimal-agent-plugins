/**
 * file-lock.ts : Cooperative file locking for concurrent agents.
 *
 * When multiple cooperating agents share a worktree (the same directory tree
 * mounted into multiple sessions / processes / hosts), concurrent Edit/Write
 * to the same file produces lost-write races: agent A reads C0, agent B reads
 * C0, both compute new content, both write : last writer wins, the first
 * edit is silently lost.
 *
 * This module provides a sibling-lock-file mechanism that gives every cooperating
 * Edit/Write a brief exclusive section around its read-modify-write. The lock
 * is a sibling file `<filePath>.locked` containing JSON metadata about the
 * holder; concurrent acquirers wait with backoff up to a deadline.
 *
 * **Design properties:**
 *
 * - **Atomic creation** via `O_CREAT | O_EXCL` (`openSync(path, "wx")`). POSIX
 *   primitive that succeeds on exactly one of N concurrent creators.
 * - **Held briefly.** The lock spans the body of `execEdit` / `execWrite` only
 *   : typically under 100ms. There is no notion of "lock for the whole turn".
 * - **Self-healing.** Stale locks (holder PID dead OR holder lock older than
 *   `staleAfterMs`) are auto-broken on the next acquire attempt. Three crash
 *   safety layers: (a) `try/finally` always releases on tool exit, (b) a
 *   process exit hook unlinks any locks we still hold on graceful shutdown,
 *   (c) PID-based stale detection breaks locks left by SIGKILL'd processes.
 * - **Cooperative, not enforcing.** Agents that bypass Edit/Write (e.g. raw
 *   Bash `sed -i`) are not protected. The lock is a coordination token among
 *   peers who agree to honor it.
 * - **Test seams.** Time, PID-aliveness, hostname, and sleep are all
 *   injectable so unit tests can simulate contention, stale locks, and time
 *   passing without real wall-clock waits.
 *
 * **Two parts, two states.** `LockStatus` uses the record format, the stale
 * rules, {@link inspectLockFile}, {@link removeIfUnchanged}, and
 * {@link listLocksUnder}. They follow the core lock
 * (`plugin-api/src/utils/file-lock.ts` in core). The acquire and release code
 * has no caller in this plugin and is older than the core code: do not use it.
 *
 * **Lock file format** (single-line JSON, UTF-8). An empty file, or the cut start
 * of a record ({@link isCutRecord}), counts as held until its mtime is older than
 * the stale limit, because an owner can be between the create and the write. After
 * that, only a cut record is stale: an empty file can be a file of the user. A
 * file with any other content, or above {@link MAX_LOCK_BYTES}, is a file of the
 * user: no code here removes or changes it.
 *
 * ```json
 * {"v":1,"harness":"minimal-agent","sessionId":"18e1e9e6-...",
 *  "pid":12345,"host":"devbox.local","tool":"Edit",
 *  "callId":"toolu_01abc","filePath":"/abs/foo.ts",
 *  "acquiredAt":"2026-05-10T05:45:30-04:00","acquiredAtMs":1715332530123,
 *  "token":"5f0c...","pidStartMs":1715330000000}
 * ```
 *
 * **Companion plugin**: `plugins/file-lock/` ships a `LockStatus` tool and
 * CLI for human-and-model inspection, plus opt-out via
 * `plugins["file-lock"].enabled = false` in `~/.minimal-agent/config.jsonc`.
 *
 * @module file-lock
 */

import { spawnSync } from "node:child_process"
import {
  type BigIntStats,
  closeSync,
  constants,
  type Dirent,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { hostname } from "node:os"
import { dirname, join } from "node:path"

import { readProcessStartTimeMs } from "@minimal-agent/core/plugin-api/utils/daemon-lease"

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Lock file format version. Bump on any incompatible change to the holder shape. */
export const LOCK_FORMAT_VERSION = 1

/** Suffix appended to the locked file's path. `<file>.locked`. */
export const LOCK_SUFFIX = ".locked"

/** Default acquire deadline (30 s). */
export const DEFAULT_TIMEOUT_MS = 30_000

/** Default age beyond which a lock is treated as stale (5 min). */
export const DEFAULT_STALE_AFTER_MS = 5 * 60_000

/** Default backoff schedule for retrying contended acquires. Last entry repeats. */
export const DEFAULT_BACKOFF_MS: readonly number[] = [50, 100, 200, 400, 800, 1000]

/** Identifies us in the holder's `harness` field. */
export const HARNESS_NAME = "minimal-agent"

/**
 * The largest lock file that we read. A larger one is a file of the user. Our
 * records stay below 26 KiB: the only long value is the path, the OS limits it
 * to 4096 bytes (Linux) or 1024 bytes (macOS), and JSON writes at most 6 bytes
 * for each one. The session id is a UUID, and the host name is short.
 */
const MAX_LOCK_BYTES = 256 * 1024

/** `ps` rounds a start time to 1 second. Same tolerance as the core lock. */
const START_TIME_TOLERANCE_MS = 2_000

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Metadata serialized into the lock file. Single-line JSON keeps the read
 * side reasonably atomic on local filesystems (one inode, one buffer).
 */
export interface LockHolder {
  /** Format version. Currently 1. */
  v: number
  /** Always {@link HARNESS_NAME}. A file with a different value is not a lock of ours. */
  harness: string
  /** The agent's session id (UUID). Same as `getSessionId()`. */
  sessionId: string
  /** OS process id of the holder. Combined with `host` it uniquely identifies a process. */
  pid: number
  /** The holder's hostname. Lets stale-detection skip PID probes across hosts. */
  host: string
  /** Tool that acquired the lock, e.g. `"Edit"` or `"Write"`. */
  tool: string
  /** Optional API tool_use id; surfaces in error messages and "stolen lock" diagnostics. */
  callId?: string
  /** Absolute path of the locked file (the lock file itself is `<filePath>.locked`). */
  filePath: string
  /** ISO timestamp at acquire time. Human-readable diagnostic. */
  acquiredAt: string
  /** Milliseconds since epoch at acquire time. Authoritative for age math. */
  acquiredAtMs: number
  /** Random, unique for each acquire: the proof of ownership. Absent in old records. */
  token?: string
  /**
   * Start time of the owner process (epoch ms), which tells a live owner from a
   * reused PID. `null` when the owner could not read it. Absent in old records.
   */
  pidStartMs?: number | null
}

/** Tunables for {@link acquireLock}. Most callers use the defaults. */
export interface LockOpts {
  /** Total wait deadline before giving up. Default {@link DEFAULT_TIMEOUT_MS}. */
  timeoutMs?: number
  /** Locks older than this are stale by time. Default {@link DEFAULT_STALE_AFTER_MS}. */
  staleAfterMs?: number
  /** Backoff schedule for retries. Last value repeats. Default {@link DEFAULT_BACKOFF_MS}. */
  backoffMs?: readonly number[]
  /** Aborts a pending acquire. Throws {@link LockAbortedError}. */
  signal?: AbortSignal
  /** Test seam: time provider. Default `Date.now`. */
  now?: () => number
  /** Test seam: PID liveness probe. Default uses `process.kill(pid, 0)`. */
  pidAlive?: (pid: number) => boolean
  /** Test seam: hostname source. Default `os.hostname()`. */
  hostname?: () => string
  /** Test seam: sleep with abort. Default `setTimeout` + AbortSignal. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/** Returned from a successful {@link acquireLock}. `release()` is idempotent. */
export interface LockHandle {
  /** The protected file. */
  filePath: string
  /** The lock sibling (`<filePath>.locked`). */
  lockPath: string
  /** Holder metadata that was written to disk. */
  holder: LockHolder
  /**
   * Release the lock. Idempotent and best-effort: no-op when the lock file
   * is already gone, refuses to unlink when the file's holder no longer
   * matches us (someone broke the lock and now owns it).
   */
  release: () => void
  /**
   * Disposable support for `using` syntax.
   */
  [Symbol.dispose]: () => void
}

/**
 * Thrown by {@link acquireLock} when the deadline is reached without a
 * successful create. The error message is human-readable and lists the
 * holder's session/pid/host so the model or user can decide to retry,
 * inspect, or break the lock.
 */
export class LockTimeoutError extends Error {
  constructor(
    public filePath: string,
    public lockPath: string,
    public holder: LockHolder | null,
    public waitedMs: number,
    public ourNow: () => number,
    seen?: LockFileState,
  ) {
    const unknown = unknownHolderText(filePath, lockPath, seen)
    super(formatTimeoutMessage(filePath, holder, waitedMs, ourNow, unknown))
    this.name = "LockTimeoutError"
  }
}

/** Thrown by {@link acquireLock} when its `signal` aborts during a wait. */
export class LockAbortedError extends Error {
  constructor(public filePath: string) {
    super(`Lock acquire aborted for ${filePath}`)
    this.name = "LockAbortedError"
  }
}

// ---------------------------------------------------------------------------
// Lock path / serialization
// ---------------------------------------------------------------------------

/** Compute the sibling lock path for a given file path. */
export function lockPathFor(filePath: string): string {
  return filePath + LOCK_SUFFIX
}

/** Serialize a holder for the lock file. Single-line JSON + trailing newline. */
export function serializeHolder(h: LockHolder): string {
  return JSON.stringify(h) + "\n"
}

/**
 * A value as `JSON.stringify` writes it. `whole` finds it at the start of a text,
 * and `cut` finds a text that is only the start of it.
 */
interface RecordValue {
  whole: RegExp
  cut: RegExp
}

/** One character in a text value. JSON has only these escapes in its output. */
const TEXT_CHAR = String.raw`(?:[^"\\\p{Cc}]|[\u007f-\u009f]|\\["\\bfnrt]|\\u(?:00(?:0[0-7bef]|1[0-9a-f])|d[89a-f][0-9a-f]{2}))`
const CUT_ESCAPE = String.raw`\\(?:u(?:0(?:0[01]?)?|d(?:[89a-f][0-9a-f]?)?)?)?`
const TEXT_VALUE: RecordValue = {
  whole: new RegExp(`^"${TEXT_CHAR}*"`, "u"),
  cut: new RegExp(`^(?:"${TEXT_CHAR}*(?:${CUT_ESCAPE})?)?$`, "u"),
}
const NUMBER_VALUE: RecordValue = { whole: /^(?:0|[1-9]\d*)/, cut: /^$/ }
const START_VALUE: RecordValue = { whole: /^(?:0|[1-9]\d*|null)/, cut: /^(?:n|nu|nul)?$/ }

/** `last`: a record can end after this field. */
type RecordField = readonly [before: string, value: RecordValue, last?: "last"]

/**
 * Each record that this code writes or wrote: the exact text before each value,
 * in the order of {@link buildHolder}. Old versions wrote no `token` and no
 * `pidStartMs`. `callId` is optional in all versions.
 */
const recordShape = (...callId: RecordField[]): RecordField[] => [
  [`{"v":${LOCK_FORMAT_VERSION},"harness":"${HARNESS_NAME}","sessionId":`, TEXT_VALUE],
  [',"pid":', NUMBER_VALUE],
  [',"host":', TEXT_VALUE],
  [',"tool":', TEXT_VALUE],
  ...callId,
  [',"filePath":', TEXT_VALUE],
  [',"acquiredAt":', TEXT_VALUE],
  [',"acquiredAtMs":', NUMBER_VALUE, "last"],
  [',"token":', TEXT_VALUE, "last"],
  [',"pidStartMs":', START_VALUE, "last"],
]
const RECORD_SHAPES = [recordShape(), recordShape([',"callId":', TEXT_VALUE])]

/** Compare `text` with one shape: a complete record, the start of one, or neither. */
function matchShape(text: string, shape: readonly RecordField[]): "whole" | "cut" | null {
  let rest = text
  for (const [before, value, last] of shape) {
    if (before.startsWith(rest)) return "cut"
    if (!rest.startsWith(before)) return null
    rest = rest.slice(before.length)
    const whole = value.whole.exec(rest)
    if (!whole) return value.cut.test(rest) ? "cut" : null
    rest = rest.slice(whole[0].length)
    if (last && (rest === "}" || rest === "}\n")) return "whole"
  }
  return rest === "" ? "cut" : null
}

/**
 * Parse the text of a lock file. Returns `null` when it is not exactly what
 * {@link serializeHolder} writes or wrote for a holder of {@link buildHolder}:
 * the same version, harness, keys, order, spaces and escapes, with or without
 * the final line break. A JSON file of the user is thus not a lock. `null` does
 * not mean stale: the owner can still be writing (see {@link inspectLockFile}).
 */
export function parseHolder(text: string): LockHolder | null {
  if (!RECORD_SHAPES.some((shape) => matchShape(text, shape) === "whole")) return null
  const holder = JSON.parse(text) as LockHolder
  // Not the same for a number that is too large to be one of ours.
  return JSON.stringify(holder) === text.trimEnd() ? holder : null
}

/**
 * True when `text` is the start of a record that this code writes, cut at any
 * character: a process stopped, or still is, in the middle of the write. Also
 * true for an empty text. The form must be exact, as for {@link parseHolder}.
 */
export function isCutRecord(text: string): boolean {
  return RECORD_SHAPES.some((shape) => matchShape(text, shape) === "cut")
}

/**
 * The text of a lock file, or `null` when the bytes are not UTF-8. A cut can be
 * inside one character: then U+FFFD takes the place of that last part, which
 * {@link isCutRecord} accepts only where a record can have such a character.
 */
function decodeLockText(bytes: Uint8Array): string | null {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let text: string
  try {
    text = decoder.decode(bytes, { stream: true })
  } catch {
    return null
  }
  try {
    return text + decoder.decode()
  } catch {
    return `${text}\uFFFD`
  }
}

/** What the user can do about a lock file with no record. It follows "the user". */
function clearAdvice(filePath: string): string {
  return (
    "can remove it or run `LockStatus clear` for this file. " +
    `The \`path\` for LockStatus is ${filePath}.`
  )
}

/** The error for an empty file that is too old to be a lock in the making. */
function emptyFileError(filePath: string, lockPath: string): Error {
  return new Error(
    `${lockPath} is empty. It can be a file of the user, or a lock that a stopped process left. ` +
      `Nothing was changed. The user ${clearAdvice(filePath)}`,
  )
}

/** What a timeout says when there is no known holder. */
function unknownHolderText(filePath: string, lockPath: string, seen?: LockFileState): string {
  if (seen?.kind !== "incomplete") return "Current holder unknown."
  const what = seen.text === "" ? "is empty" : "has only the start of a lock record"
  return (
    `Current holder unknown: the lock file ${lockPath} ${what}. ` +
    `A process can be writing it now. Nothing was changed. If it stays, the user ${clearAdvice(filePath)}`
  )
}

/**
 * Build a fresh holder for the calling process. Caller supplies the
 * session id (from `metadata.getSessionId()` in production) and the tool
 * name; the rest is read from `process` + `os`.
 */
export function buildHolder(args: {
  sessionId: string
  tool: string
  filePath: string
  callId?: string
  harness?: string
  host?: string
  now?: () => number
}): LockHolder {
  const nowMs = (args.now ?? Date.now)()
  return {
    v: LOCK_FORMAT_VERSION,
    harness: args.harness ?? HARNESS_NAME,
    sessionId: args.sessionId,
    pid: process.pid,
    host: args.host ?? hostname(),
    tool: args.tool,
    callId: args.callId,
    filePath: args.filePath,
    acquiredAt: new Date(nowMs).toISOString(),
    acquiredAtMs: nowMs,
  }
}

// ---------------------------------------------------------------------------
// Stale detection
// ---------------------------------------------------------------------------

/** Inputs to {@link isStaleLock}. Time, probes, and our hostname are injectable for tests. */
export interface IsStaleArgs {
  staleAfterMs: number
  ourHost: string
  pidAlive: (pid: number) => boolean
  now: () => number
  /** Process start time reader. Default `readProcessStartTimeMs` of core. */
  readStartTime?: (pid: number) => number | null
  /** Zombie probe. Default {@link defaultIsZombie}. */
  isZombie?: (pid: number) => boolean
}

/** Result of {@link isStaleLock}. `cause` tells an owner that is gone from an old lock. */
export type StaleVerdict = { stale: false } | { stale: true; cause: "pid" | "time"; reason: string }

/**
 * Decide whether the lock of a holder is stale:
 *
 * 1. **Same host, dead PID** (`process.kill(pid, 0)` → ESRCH): stale. The
 *    holder process died without releasing.
 * 2. **Same host, live PID, recorded `pidStartMs`:** age alone never makes it
 *    stale, because a slow owner still writes. Past `staleAfterMs`, a different
 *    start time shows a reused PID, and a zombie cannot write: stale. An
 *    unreadable start time proves nothing: held.
 * 3. **Other host, or no `pidStartMs`:** stale when older than
 *    `staleAfterMs`. We cannot identify the owner, so age is all we have.
 *
 * The age test comes before the start time test, as in core. On Linux `ps`
 * computes the start time from the boot time, which moves with the wall clock.
 * So after a clock step, a live owner can show a different start time.
 */
export function isStaleLock(holder: LockHolder, args: IsStaleArgs): StaleVerdict {
  const sameHost = holder.host === args.ourHost
  if (sameHost && !args.pidAlive(holder.pid)) {
    return {
      stale: true,
      cause: "pid",
      reason: `holder pid ${holder.pid} not alive on this host`,
    }
  }
  const age = args.now() - holder.acquiredAtMs
  if (age <= args.staleAfterMs) return { stale: false }
  if (sameHost && holder.pidStartMs != null) {
    const startMs = (args.readStartTime ?? readProcessStartTimeMs)(holder.pid)
    if (startMs !== null && Math.abs(startMs - holder.pidStartMs) > START_TIME_TOLERANCE_MS) {
      return {
        stale: true,
        cause: "pid",
        reason: `holder pid ${holder.pid} is a different process now`,
      }
    }
    if ((args.isZombie ?? defaultIsZombie)(holder.pid)) {
      return { stale: true, cause: "pid", reason: `holder pid ${holder.pid} is a zombie` }
    }
    return { stale: false }
  }
  return {
    stale: true,
    cause: "time",
    reason: `holder is ${Math.round(age / 1000)}s old (>${Math.round(args.staleAfterMs / 1000)}s threshold)`,
  }
}

/** Default same-host PID probe. ESRCH → not alive; EPERM → alive but unsignalable. */
export function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === "ESRCH") return false
    // EPERM: process exists but we can't signal it. Treat as alive.
    return true
  }
}

/**
 * True when `ps` shows the state Z: the process ended, and its parent did not
 * collect it yet. `kill(pid, 0)` succeeds for a zombie. False when `ps` fails.
 */
export function defaultIsZombie(pid: number): boolean {
  const r = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: 1000,
  })
  return r.status === 0 && r.stdout.trim().startsWith("Z")
}

// ---------------------------------------------------------------------------
// Lock file state
// ---------------------------------------------------------------------------

/** What has the lock name. Only a `file` can be a lock that we read. */
export type LockFileType = "file" | "folder" | "symlink" | "special file"

/**
 * What is at the lock path now. `fileId` (device, inode, mtime) and `text`
 * identify the exact file that was read. `incomplete` is an empty file or a cut
 * record. `foreign` has other text, or is too large and was not read: it is a
 * file of the user, never remove it.
 * These two and `record` are always regular files. `changed`: the file was
 * replaced while we examined it.
 */
export type LockFileState =
  | { kind: "missing" }
  | { kind: "changed" }
  | { kind: "record"; holder: LockHolder; fileId: string; text: string }
  | { kind: "incomplete"; mtimeMs: number; fileId: string; text: string }
  | { kind: "foreign" }
  | { kind: "unreadable"; fileType?: LockFileType; fileId?: string; err?: NodeJS.ErrnoException }

/** `O_NOFOLLOW`: fail on a symlink. `O_NONBLOCK`: do not wait for a pipe writer. */
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

/**
 * Read the lock file and tell apart the cases that {@link readLockFile} joins
 * into `null`. Never throws. Only ENOENT means "missing": each other error
 * (for example EACCES) can hide the lock of a live peer.
 *
 * Only a regular file is opened. A symlink, a folder, a pipe, or another special
 * file is "unreadable" from its metadata: it blocks each acquire, but its target
 * can be outside the tree, and an open of a pipe can block.
 *
 * @param lockPath - The lock file.
 * @param beforeOpen - Test seam: runs between the type check and the open.
 */
export function inspectLockFile(lockPath: string, beforeOpen?: () => void): LockFileState {
  let found: { fileType: LockFileType; fileId: string } | undefined
  let fd: number | null = null
  try {
    const named = lstatSync(lockPath, { bigint: true })
    found = { fileType: fileTypeOf(named), fileId: fileIdOf(named) }
    if (found.fileType !== "file") return { kind: "unreadable", ...found }
    beforeOpen?.()
    fd = openSync(lockPath, READ_FLAGS)
    // One descriptor, so the identity and the text are from the same file.
    const st = fstatSync(fd, { bigint: true })
    if (!st.isFile() || st.dev !== named.dev || st.ino !== named.ino) return { kind: "changed" }
    if (st.size > MAX_LOCK_BYTES) return { kind: "foreign" }
    const fileId = fileIdOf(st)
    const text = decodeLockText(readFileSync(fd))
    if (text === null) return { kind: "foreign" }
    const holder = parseHolder(text)
    if (holder) return { kind: "record", holder, fileId, text }
    return isCutRecord(text)
      ? { kind: "incomplete", mtimeMs: Number(st.mtimeMs), fileId, text }
      : { kind: "foreign" }
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    if (err.code === "ENOENT") return { kind: "missing" }
    // `O_NOFOLLOW` failed: a symlink replaced the regular file.
    if (err.code === "ELOOP" && found) return { kind: "changed" }
    return { kind: "unreadable", ...found, err }
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
  }
}

function fileTypeOf(st: BigIntStats): LockFileType {
  if (st.isFile()) return "file"
  if (st.isDirectory()) return "folder"
  return st.isSymbolicLink() ? "symlink" : "special file"
}

function fileIdOf(st: BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.mtimeNs}`
}

/**
 * True when the lock file is still the exact file that `seen` describes. A
 * symlink to that same file is a change, because the type is different.
 */
export function isUnchanged(lockPath: string, seen: LockFileState): boolean {
  const cur = inspectLockFile(lockPath)
  if (cur.kind === "record" || cur.kind === "incomplete") {
    return cur.kind === seen.kind && cur.fileId === seen.fileId && cur.text === seen.text
  }
  if (cur.kind === "unreadable") {
    return cur.kind === seen.kind && cur.fileType === seen.fileType && cur.fileId === seen.fileId
  }
  return cur.kind === "missing" && seen.kind === "missing"
}

/**
 * Remove a lock that `seen` shows as abandoned, if the file is still the same.
 * The same text is the same record: the token, and each other field.
 *
 * NOT ATOMIC. POSIX has no "unlink if unchanged". A peer can replace the file
 * between this read and the unlink, and then we remove the lock of that peer.
 * The read and the unlink have no `await` between them, so the window is small.
 *
 * @param lockPath - The lock file.
 * @param seen - What the examination of the lock found.
 * @param beforeRemove - Test seam: runs just before the final read.
 * @returns `removed`, and `err` when the unlink itself failed.
 */
export function removeIfUnchanged(
  lockPath: string,
  seen: LockFileState,
  beforeRemove?: (lockPath: string) => void,
): { removed: boolean; err?: Error } {
  if (seen.kind !== "record" && seen.kind !== "incomplete") return { removed: false }
  beforeRemove?.(lockPath)
  if (!isUnchanged(lockPath, seen)) return { removed: false }
  try {
    unlinkSync(lockPath)
    return { removed: true }
  } catch (e) {
    return { removed: false, err: e as Error }
  }
}

// ---------------------------------------------------------------------------
// Single-attempt acquire (no waiting)
// ---------------------------------------------------------------------------

/** One attempt to create the lock file atomically. */
export type TryResult =
  | { ok: true; handle: LockHandle }
  | { ok: false; reason: "exists"; existing: LockHolder | null }
  | { ok: false; reason: "io"; err: Error }

/**
 * Attempt to atomically create the lock file with the given holder content.
 *
 * - Returns `{ok: true, handle}` if we won the create.
 * - Returns `{ok: false, reason: "exists", existing}` on EEXIST. `existing`
 *   is the parsed holder (or `null` when the file is corrupt : caller treats
 *   that as stale).
 * - Returns `{ok: false, reason: "io", err}` for any other filesystem error.
 *
 * The handle's `release` is conservative: it re-reads the lock and refuses
 * to unlink when the holder no longer matches (someone broke ours and now
 * owns it). Release is idempotent.
 */
export function tryAcquireOnce(
  filePath: string,
  holder: LockHolder,
  opts: { onRelease?: (lockPath: string) => void } = {},
): TryResult {
  const lockPath = lockPathFor(filePath)
  // Ensure the parent dir exists. `Write` may target a file under a not-yet-
  // -created directory; without this the lock create would race ahead of the
  // executor's own `mkdirSync`.
  try {
    mkdirSync(dirname(lockPath), { recursive: true })
  } catch (e) {
    // ENOENT/EACCES on mkdir → bubble as IO; openSync below will likely
    // fail too with the same root cause.
    return { ok: false, reason: "io", err: e as Error }
  }
  let fd: number | null = null
  try {
    fd = openSync(lockPath, "wx")
    writeFileSync(fd, serializeHolder(holder))
    closeSync(fd)
    fd = null
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      try {
        const cur = readLockFile(lockPath)
        if (
          cur !== null &&
          cur.sessionId === holder.sessionId &&
          cur.pid === holder.pid &&
          cur.acquiredAtMs === holder.acquiredAtMs
        ) {
          // Ours. Safe to unlink.
          unlinkSync(lockPath)
        }
        // else: someone broke our lock and reacquired. Don't smash theirs.
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        if (code === "ENOENT") {
          // Already gone. That's the desired post-state.
        }
        // Other errors are swallowed : release is best-effort, the next
        // acquirer's stale-detection will heal anything we leave behind.
      }
      opts.onRelease?.(lockPath)
    }
    return {
      ok: true,
      handle: {
        filePath,
        lockPath,
        holder,
        release,
        [Symbol.dispose]() {
          release()
        },
      },
    }
  } catch (e) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
    const err = e as NodeJS.ErrnoException
    if (err.code === "EEXIST") {
      const existing = readLockFile(lockPath)
      return { ok: false, reason: "exists", existing }
    }
    return { ok: false, reason: "io", err }
  }
}

/** Read+parse the lock file. Returns null on missing, malformed, or unreadable. */
export function readLockFile(lockPath: string): LockHolder | null {
  const state = inspectLockFile(lockPath)
  return state.kind === "record" ? state.holder : null
}

// ---------------------------------------------------------------------------
// Process-wide cleanup
// ---------------------------------------------------------------------------

/**
 * Set of lock paths the current process currently holds. Populated on
 * acquire, cleared on release. The exit hook walks this set on
 * `exit`/SIGINT/SIGTERM and unlinks anything left behind, so a tidy
 * shutdown doesn't leave PID-stale locks for the next acquirer to break.
 *
 * NOTE: `process.on("exit", ...)` only runs on graceful exit. SIGKILL,
 * OOM, and kernel panics bypass it : those are handled by the next
 * acquirer's PID-based stale detection (layer 3).
 */
const heldLocks = new Set<string>()
let exitHookInstalled = false

function installExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  const cleanup = (): void => {
    for (const lockPath of heldLocks) {
      const cur = readLockFile(lockPath)
      if (cur?.pid !== process.pid || cur.host !== hostname()) continue
      try {
        unlinkSync(lockPath)
      } catch {
        // ignore : best-effort
      }
    }
    heldLocks.clear()
  }
  process.on("exit", cleanup)
  // SIGINT/SIGTERM: cleanup, then re-raise (exit hook also fires).
  // We don't override behavior : just add cleanup. If anyone else has
  // a handler, theirs runs too. We use exit codes 130/143 (POSIX
  // convention for SIGINT/SIGTERM) when no other handler exits first.
  process.on("SIGINT", () => {
    cleanup()
    process.exit(130)
  })
  process.on("SIGTERM", () => {
    cleanup()
    process.exit(143)
  })
}

/** Test seam: forget the exit hook. NOT safe in production. */
export function _resetForTests(): void {
  heldLocks.clear()
  exitHookInstalled = false
}

/** Test seam: peek at held-locks set. */
export function _heldLocksSnapshot(): string[] {
  return [...heldLocks]
}

// ---------------------------------------------------------------------------
// Sleep
// ---------------------------------------------------------------------------

/** Default sleep: setTimeout + abort listener. Resolves on time, rejects on abort. */
function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new LockAbortedError(""))
      return
    }
    const t = setTimeout(() => {
      if (onAbort) signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(t)
      reject(new LockAbortedError(""))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

// ---------------------------------------------------------------------------
// Wait + retry acquire (the public path)
// ---------------------------------------------------------------------------

/**
 * Acquire an exclusive lock on `filePath`, waiting with backoff until
 * success or deadline.
 *
 * Algorithm:
 *
 * 1. Try to atomically create `<filePath>.locked` (`O_CREAT | O_EXCL`).
 * 2. On EEXIST: read the existing holder.
 *    - If the file is empty or a cut record → wait. When it is older than
 *      `staleAfterMs`, break a cut record, and throw for an empty file.
 *    - If it is a file of the user, or unreadable → throw.
 *    - If our own session+pid → reentrant, return a no-op handle.
 *    - If holder is stale (PID dead OR age exceeds `staleAfterMs`) → break
 *      it, retry.
 *    - Otherwise → backoff sleep, retry. After the deadline, throw
 *      {@link LockTimeoutError}.
 * 3. On other IO error: bubble.
 *
 * The returned handle's `release()` is idempotent and refuses to unlink a
 * lock that someone else broke and now owns (defense against silently
 * smashing a peer's lock during a race).
 *
 * The `args` record carries the holder identity (`sessionId`, `tool`, and
 * optional `callId` / `harness`) written into the lock file; `opts` carries
 * tunables and test seams.
 *
 * @param filePath - absolute path of the file to be edited / written
 */
export async function acquireLock(
  filePath: string,
  args: { sessionId: string; tool: string; callId?: string; harness?: string },
  opts: LockOpts = {},
): Promise<LockHandle> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const staleAfterMs = opts.staleAfterMs ?? DEFAULT_STALE_AFTER_MS
  const backoff = opts.backoffMs ?? DEFAULT_BACKOFF_MS
  const now = opts.now ?? Date.now
  const pidAlive = opts.pidAlive ?? defaultPidAlive
  const hostFn = opts.hostname ?? ((): string => hostname())
  const sleep = opts.sleep ?? defaultSleep
  const ourHost = hostFn()
  const startMs = now()
  const deadline = startMs + timeoutMs

  installExitHook()

  let attempt = 0
  let lastExisting: LockHolder | null = null
  while (true) {
    if (opts.signal?.aborted) throw new LockAbortedError(filePath)
    const holder = buildHolder({
      sessionId: args.sessionId,
      tool: args.tool,
      filePath,
      callId: args.callId,
      harness: args.harness,
      host: ourHost,
      now,
    })
    const result = tryAcquireOnce(filePath, holder, {
      onRelease: (lp) => heldLocks.delete(lp),
    })
    if (result.ok) {
      heldLocks.add(result.handle.lockPath)
      return result.handle
    }
    if (result.reason === "io") {
      throw result.err
    }
    // reason === "exists"
    lastExisting = result.existing
    if (lastExisting === null) {
      // No valid record. Only an old cut record can go: an empty file, other
      // content, and an unreadable file can be a file of the user.
      const lockPath = lockPathFor(filePath)
      const state = inspectLockFile(lockPath)
      if (state.kind === "foreign" || state.kind === "unreadable") {
        throw new Error(`cannot lock ${filePath}: ${lockPath} is not a lock that we can read`)
      }
      if (state.kind === "incomplete") {
        if (now() - state.mtimeMs > staleAfterMs) {
          if (state.text === "") throw emptyFileError(filePath, lockPath)
          removeIfUnchanged(lockPath, state)
        }
        if (now() >= deadline) {
          throw new LockTimeoutError(filePath, lockPath, null, now() - startMs, now, state)
        }
        await sleep(backoff[0] ?? 50, opts.signal)
      }
      continue
    }
    // Same-session + same-pid reentrancy. Should be vanishingly rare in
    // this agent (single-threaded tool dispatch), but guard against the
    // self-deadlock that would otherwise occur.
    if (
      lastExisting.sessionId === args.sessionId &&
      lastExisting.pid === process.pid &&
      lastExisting.host === ourHost
    ) {
      return {
        filePath,
        lockPath: lockPathFor(filePath),
        holder: lastExisting,
        release: () => {
          // No-op: we're piggy-backing on a pre-existing lock owned by us;
          // the original holder's `release` will clean it up. Calling
          // unlink here would yank the lock out from under the original
          // holder.
        },
        [Symbol.dispose]() {
          // No-op
        },
      }
    }
    const stale = isStaleLock(lastExisting, { staleAfterMs, ourHost, pidAlive, now })
    if (stale.stale) {
      // TOCTOU guard: only break the lock if the file on disk STILL matches
      // the exact stale holder we observed (identity tuple: pid +
      // acquiredAtMs + host + sessionId). Race: two peers can both read the
      // same stale holder C and both decide "stale". If peer B unlinks C and
      // wins the wx-create first (B now legitimately holds a FRESH lock), an
      // unconditional unlink here would smash B's live lock and let both A
      // and B believe they hold it : exactly the lost-write race the lock
      // exists to prevent. Re-read immediately before unlinking; if the
      // holder no longer matches (someone already broke + reacquired), do NOT
      // unlink : just retry the wx-create, which will EEXIST against the new
      // holder and fall through to normal contention/backoff.
      const reread = readLockFile(lockPathFor(filePath))
      if (
        reread !== null &&
        reread.pid === lastExisting.pid &&
        reread.acquiredAtMs === lastExisting.acquiredAtMs &&
        reread.host === lastExisting.host &&
        reread.sessionId === lastExisting.sessionId
      ) {
        try {
          unlinkSync(lockPathFor(filePath))
        } catch {
          // ignore
        }
      }
      continue
    }
    // Genuine contention.
    const remaining = deadline - now()
    if (remaining <= 0) {
      throw new LockTimeoutError(
        filePath,
        lockPathFor(filePath),
        lastExisting,
        now() - startMs,
        now,
      )
    }
    const baseSleep = backoff[Math.min(attempt, backoff.length - 1)] ?? 1000
    attempt++
    const sleepMs = Math.min(baseSleep, remaining)
    try {
      await sleep(sleepMs, opts.signal)
    } catch (e) {
      if (e instanceof LockAbortedError) throw new LockAbortedError(filePath)
      throw e
    }
  }
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

function formatTimeoutMessage(
  filePath: string,
  holder: LockHolder | null,
  waitedMs: number,
  now: () => number,
  unknown: string,
): string {
  const waited = (waitedMs / 1000).toFixed(1)
  if (!holder) {
    return `File ${filePath} is locked (waited ${waited}s). ${unknown}`
  }
  const ageS = Math.round((now() - holder.acquiredAtMs) / 1000)
  return [
    `File ${filePath} is locked (waited ${waited}s).`,
    `Holder: ${holder.harness} session=${holder.sessionId} pid=${holder.pid} host=${holder.host}`,
    `Tool: ${holder.tool}. Held since ${holder.acquiredAt} (${ageS}s ago).`,
    `Inspect with the LockStatus tool, or wait and retry.`,
  ].join("\n")
}

// ---------------------------------------------------------------------------
// Inventory: list locks under a directory
// ---------------------------------------------------------------------------

/** A located lock file plus its parsed holder (or null if there is no valid record). */
export interface ListedLock {
  /** Absolute path to the .locked file. */
  lockPath: string
  /** Absolute path to the protected file (lockPath without `.locked`). */
  filePath: string
  /** Parsed holder, or `null`: incomplete, unreadable, or a file of the user. */
  holder: LockHolder | null
  /** What the read of the lock file found. Tells why `holder` is `null`. */
  state?: LockFileState
}

/** A {@link ListedLock} that was read from disk. */
export type ReadLock = Required<ListedLock>

/** Read one lock file, or give `null` when it is missing. */
export function readListedLock(lockPath: string, filePath: string): ReadLock | null {
  const state = inspectLockFile(lockPath)
  if (state.kind === "missing") return null
  return { lockPath, filePath, holder: state.kind === "record" ? state.holder : null, state }
}

/**
 * Recursively walk `rootDir` and return every `*.locked` file found. A folder,
 * a symlink, or a special file with a `.locked` name is in the result too, as an
 * unreadable lock, because it blocks each acquire of that file. The walk does not
 * follow a symlink.
 *
 * Skips common heavy directories (`node_modules`, `.git`, `dist`, `build`,
 * `.cache`) so a worktree-wide list stays fast. The skip list is
 * conservative : locks under those dirs would still be honored by acquire,
 * we just don't surface them in inventory walks.
 */
export function listLocksUnder(rootDir: string): ReadLock[] {
  const SKIP = new Set([
    "node_modules",
    ".git",
    "dist",
    "build",
    ".cache",
    ".net-dbg",
    ".node-net-dbg",
  ])
  const out: ReadLock[] = []
  const walk = (dir: string): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.name.endsWith(LOCK_SUFFIX)) {
        const lock = readListedLock(full, full.slice(0, -LOCK_SUFFIX.length))
        if (lock) out.push(lock)
      }
      if (e.isDirectory() && !SKIP.has(e.name)) walk(full)
    }
  }
  walk(rootDir)
  return out
}
