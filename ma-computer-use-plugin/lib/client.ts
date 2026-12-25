/**
 * Client for the computer-use daemon over its unix domain socket, plus the
 * ensure-running lifecycle. The transport (a `fetch`-like fn) and the spawner
 * are injected so the handler logic is testable without a real daemon.
 *
 * Ported from ma-chrome-cdp-plugin/lib/client.ts (the proven pattern). The only
 * difference is the daemon we spawn is the Swift helper binary (one Mach-O
 * file), not a bun server.
 *
 * @module lib/client
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"

import { readProcessStartTimeMs } from "@minimal-agent/core/plugin-api/utils/daemon-lease"

import { BADGE_STYLE_HEADER, type BadgeStyle } from "./badge-style.ts"
import { daemonLockPathFor, logPath } from "./paths.ts"
import { isReadRequest } from "./routes.ts"
import { acquireLockWait, pidAlive, SpawnLockBusyError, SpawnLockFileError } from "./spawn-lock.ts"
import type { PingTelemetry } from "./types.ts"

/** Wait `ms` milliseconds, rejecting early if `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(callerAbortError(signal))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(callerAbortError(signal as AbortSignal))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/** Convert an aborted AbortSignal's reason into an Error. */
function callerAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  const err = new Error(reason === undefined ? "Aborted" : String(reason))
  err.name = "AbortError"
  return err
}

/** Run `wait(ms)` while racing against `signal` so injected waits also cancel on abort. */
export async function waitWithAbort(
  ms: number,
  wait: ((ms: number) => Promise<void>) | undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw callerAbortError(signal)
  if (!wait) {
    await sleep(ms, signal)
    return
  }
  if (!signal) {
    await wait(ms)
    return
  }
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(callerAbortError(signal))
    signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    await Promise.race([wait(ms), aborted])
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort)
  }
}

export interface DaemonResponse {
  status: number
  body: unknown
}

/** Options of one socket request. */
export interface SocketFetchOptions {
  /** The time limit of the request in ms. The default is {@link REQUEST_TIMEOUT_MS}. */
  timeoutMs?: number
  /** Optional caller abort signal composed with the request timeout. */
  signal?: AbortSignal
  /** The new style of the status badge. Without it, the helper keeps its style. */
  badgeStyle?: BadgeStyle
}

/** A minimal fetch over the unix socket. Returns status + parsed JSON body. */
export type SocketFetch = (
  route: string,
  body?: Record<string, unknown>,
  opts?: SocketFetchOptions,
) => Promise<DaemonResponse>

/** The time limit of one daemon request (review R1: a stuck SCK callback blocks the daemon). */
export const REQUEST_TIMEOUT_MS = 30_000

/** The time limit of a liveness `ping`: a live daemon answers in some ms. */
export const PING_TIMEOUT_MS = 2_000

/** The request did not get an answer before its time limit. */
export class HelperTimeoutError extends Error {
  constructor(
    readonly route: string,
    readonly timeoutMs: number,
  ) {
    super(
      `the helper did not answer in ${formatSeconds(timeoutMs)} (action \`${route}\`). Try again. If it repeats, check the helper log: ${logPath()}`,
    )
    this.name = "HelperTimeoutError"
  }
}

/** `30 s` for 30000 ms, `0.02 s` for 20 ms. */
function formatSeconds(ms: number): string {
  return `${ms / 1000} s`
}

/** True for the error of an `AbortSignal.timeout` signal. */
export function isAbortTimeoutError(e: unknown): boolean {
  return e instanceof Error && e.name === "TimeoutError"
}

/**
 * True when a daemon response body carries the machine-readable
 * `code: "capture_timeout"` error (returned on HTTP 200 by Bridge / CaptureWorker).
 */
export function isCaptureTimeoutBody(body: unknown): boolean {
  if (body === null || typeof body !== "object") return false
  return (body as { code?: unknown }).code === "capture_timeout"
}

/** Tolerance (ms) for `ps -o lstart=` 1-second wall-clock rounding when checking PID reuse. */
export const DAEMON_START_TIME_TOLERANCE_MS = 2_000

/** Metadata recorded inside `<sock>.lock` by the Swift daemon. */
export interface DaemonLockMeta {
  pid: number
  startTime?: number
}

/**
 * Read the daemon metadata (`pid` and optional `startTime` in epoch ms) inside
 * `<sock>.lock`. Strictly read-only: the TS client NEVER acquires or modifies
 * `<sock>.lock`.
 */
export function readDaemonLockMeta(sock: string): DaemonLockMeta | undefined {
  let raw: string
  try {
    raw = readFileSync(daemonLockPathFor(sock), "utf8").trim()
  } catch {
    return undefined
  }
  if (raw === "") return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed === "number" && Number.isInteger(parsed) && parsed > 1) {
      return { pid: parsed }
    }
    if (typeof parsed === "object" && parsed !== null) {
      const { pid, startTime } = parsed as { pid?: unknown; startTime?: unknown }
      if (typeof pid === "number" && Number.isInteger(pid) && pid > 1) {
        return typeof startTime === "number" && Number.isFinite(startTime) && startTime > 0
          ? { pid, startTime }
          : { pid }
      }
    }
  } catch {
    const n = Number(raw)
    if (Number.isInteger(n) && n > 1) return { pid: n }
  }
  return undefined
}

/**
 * Verify that `meta.pid` has not been reused by a newer process. Returns
 * `false` when the live process started after `meta.startTime`, by more than
 * {@link DAEMON_START_TIME_TOLERANCE_MS}.
 *
 * The check has one side. The helper writes `startTime` after bind and listen,
 * so it always started before that time, and a slow start can take many
 * seconds. A process that reused the pid started after the lock write.
 */
export function isExpectedDaemonPid(
  meta: DaemonLockMeta,
  readStartTime: (pid: number) => number | null = readProcessStartTimeMs,
): boolean {
  if (meta.startTime === undefined) return true
  const liveStart = readStartTime(meta.pid)
  if (liveStart === null) return true
  return liveStart <= meta.startTime + DAEMON_START_TIME_TOLERANCE_MS
}

/**
 * Read the daemon PID recorded inside `<sock>.lock` (written by the Swift
 * daemon while holding its lifetime `flock`), verifying `startTime` against
 * PID reuse. Strictly read-only: the TS client NEVER acquires or modifies
 * `<sock>.lock`.
 */
export function readDaemonLockPid(
  sock: string,
  readStartTime: (pid: number) => number | null = readProcessStartTimeMs,
): number | undefined {
  const meta = readDaemonLockMeta(sock)
  if (meta === undefined) return undefined
  if (!isExpectedDaemonPid(meta, readStartTime)) return undefined
  return meta.pid
}

/** Options for {@link stopPidWithEscalation}. */
export interface StopPidOptions {
  /** PID of this process (never signaled). Default: `process.pid`. */
  selfPid?: number
  /** Grace period (ms) after SIGTERM before escalating to SIGKILL. Default: {@link STOP_TIMEOUT_MS}. */
  stopTimeoutMs?: number
  /** Grace period (ms) after SIGKILL waiting for exit. Default: `1000`. */
  killTimeoutMs?: number
  /** Injectable signal sender for tests. Default: `process.kill`. */
  kill?: (pid: number, signal: NodeJS.Signals) => void
  /** Injectable PID liveness probe for tests. Default: {@link pidAlive}. */
  isPidAlive?: (pid: number) => boolean
  /** Injectable sleep for tests. */
  wait?: (ms: number) => Promise<void>
  /** Optional abort signal. */
  signal?: AbortSignal
  /** Asked one time, immediately before SIGKILL. `false` stops the escalation. Default: always yes. */
  mayKill?: () => boolean
}

/** Result of {@link stopPidWithEscalation}. */
export type StopPidResult = { stopped: true } | { stopped: false; reason: string }

/**
 * Stop a daemon PID cleanly with `SIGTERM`, polling until exit, and escalate
 * to `SIGKILL` if it does not exit within `stopTimeoutMs`. Never unlinks the
 * socket file.
 */
export async function stopPidWithEscalation(
  pid: number,
  opts: StopPidOptions = {},
): Promise<StopPidResult> {
  const selfPid = opts.selfPid ?? process.pid
  if (!Number.isInteger(pid) || pid <= 1 || pid === selfPid) {
    return { stopped: false, reason: `unusable pid ${String(pid)}` }
  }
  const kill = opts.kill ?? ((p: number, s: NodeJS.Signals) => void process.kill(p, s))
  const alive = opts.isPidAlive ?? pidAlive
  const stopTimeoutMs = opts.stopTimeoutMs ?? STOP_TIMEOUT_MS
  const killTimeoutMs = opts.killTimeoutMs ?? 1_000

  try {
    kill(pid, "SIGTERM")
  } catch (e) {
    if (errnoCode(e) === "ESRCH") return { stopped: true }
    const msg = e instanceof Error ? e.message : String(e)
    return { stopped: false, reason: `SIGTERM failed for pid ${pid}: ${msg}` }
  }

  if (!alive(pid)) return { stopped: true }
  const termStep = 100
  for (let t = 0; t < stopTimeoutMs; t += termStep) {
    if (!alive(pid)) return { stopped: true }
    try {
      await waitWithAbort(Math.min(termStep, stopTimeoutMs - t), opts.wait, opts.signal)
    } catch {
      return { stopped: false, reason: "aborted while waiting for SIGTERM exit" }
    }
    if (!alive(pid)) return { stopped: true }
  }

  if (opts.mayKill?.() === false) {
    return {
      stopped: false,
      reason: `pid ${pid} did not exit after SIGTERM, and SIGKILL is refused`,
    }
  }

  try {
    kill(pid, "SIGKILL")
  } catch (e) {
    if (errnoCode(e) === "ESRCH") return { stopped: true }
    const msg = e instanceof Error ? e.message : String(e)
    return { stopped: false, reason: `SIGKILL failed for pid ${pid}: ${msg}` }
  }

  const killStep = 50
  for (let t = 0; t < killTimeoutMs; t += killStep) {
    if (!alive(pid)) return { stopped: true }
    try {
      await waitWithAbort(Math.min(killStep, killTimeoutMs - t), opts.wait, opts.signal)
    } catch {
      return { stopped: false, reason: "aborted while waiting for SIGKILL exit" }
    }
    if (!alive(pid)) return { stopped: true }
  }

  return alive(pid)
    ? { stopped: false, reason: `pid ${pid} still alive after SIGTERM and SIGKILL` }
    : { stopped: true }
}

/**
 * A transport for an older helper. It sends only reads. Each other request, also
 * one with a route that it does not know, throws `refusal` and sends nothing.
 */
export function readsOnly(socketFetch: SocketFetch, refusal: string): SocketFetch {
  return async (route, body, opts) => {
    if (!isReadRequest(route, body)) throw new Error(refusal)
    return socketFetch(route, body, opts)
  }
}

/** The part of `fetch` that the transport uses. A test injects a fake. */
export type FetchImpl = (url: string, init: RequestInit & { unix: string }) => Promise<Response>

/**
 * Real transport: Bun's fetch with the `unix` option. Each request has a time
 * limit (`AbortSignal.timeout`), composed with any caller `signal` via
 * `AbortSignal.any`. A timeout rejects with {@link HelperTimeoutError}; a
 * caller abort rethrows the caller's abort reason.
 *
 * @param sock - The unix socket path.
 * @param fetchImpl - The fetch to use (default: the global `fetch`).
 */
export function makeBunSocketFetch(
  sock: string,
  fetchImpl: FetchImpl = fetch as unknown as FetchImpl,
): SocketFetch {
  return async (route, body, opts) => {
    const timeoutMs = opts?.timeoutMs ?? REQUEST_TIMEOUT_MS
    const callerSignal = opts?.signal
    if (callerSignal?.aborted) throw callerAbortError(callerSignal)
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal
    let res: Response
    let parsed: unknown
    try {
      res = await fetchImpl(`http://localhost/${route}`, {
        unix: sock,
        method: "POST",
        headers: {
          "content-type": "application/json",
          // The helper refuses a `type` text that cannot end before this client
          // stops to wait. It does not refuse other input for the time. It reads
          // an integer of 1 or more.
          "x-timeout-ms": String(Math.max(1, Math.floor(timeoutMs))),
          ...(opts?.badgeStyle ? { [BADGE_STYLE_HEADER]: opts.badgeStyle } : {}),
        },
        body: JSON.stringify(body ?? {}),
        signal,
      })
      try {
        parsed = await res.json()
      } catch (e) {
        if (callerSignal?.aborted || isAbortTimeoutError(e) || signal.aborted) throw e
        if (res.status >= 200 && res.status < 300) {
          throw new Error(`malformed JSON response from helper (status ${res.status})`, {
            cause: e,
          })
        }
        parsed = null
      }
    } catch (e) {
      if (callerSignal?.aborted) throw callerAbortError(callerSignal)
      if (isAbortTimeoutError(e) || timeoutSignal.aborted || signal.aborted) {
        throw new HelperTimeoutError(route, timeoutMs)
      }
      throw e
    }
    return { status: res.status, body: parsed }
  }
}

/**
 * The helper protocol that this client needs. The helper `ping` gives its own
 * `protocol` (Router.swift `protocolVersion`).
 *
 * 2: the `targets` route and the screenshot modes. An older helper gives no
 * `protocol`.
 * 3: the human-input detector and the `inputSession` route. An older helper
 * posts input also while the user is active, so it must not serve this client.
 */
export const HELPER_PROTOCOL = 3

/**
 * The version of the helper code that this plugin ships with (review N1).
 * The helper `ping` gives its own `helperVersion` (Router.swift
 * `helperVersion`). {@link judgePing} replaces a helper with a lower number
 * and keeps a helper with a higher number, so two clients on one socket do
 * not stop the helper of the other. Bump it together with the Swift value.
 */
export const HELPER_VERSION = 15

/**
 * The oldest helper version that can serve reads to this client while it has the
 * protocol of this client. Version 6 is the first one that hides the value of a
 * password field. Increase it when a new version corrects a leak in a read.
 */
export const MIN_READ_VERSION = 6

/** The time limit for an old helper to stop after SIGTERM. */
export const STOP_TIMEOUT_MS = 2_000

/**
 * One version of a helper binary file (review M3). The helper `ping` gives
 * the identity of the file that it runs, read one time at its start
 * (Router.swift `HelperBinary`). The client compares it with the file that
 * it would start.
 */
export interface BinaryIdentity {
  /** The absolute path with no symlinks (`realpath`). */
  path: string
  /** The file size in bytes. */
  size: number
  /** The modification time in seconds since 1970, with a fraction. */
  mtime: number
}

/**
 * Two mtimes closer than this many seconds are the same. Swift gives the
 * mtime as a Double of seconds and Bun as a float of ms, so an exact compare
 * can fail on the last bit.
 */
export const MTIME_TOLERANCE_S = 0.001

/** The parts of a `ping` answer that the lifecycle and telemetry read. */
export interface PingInfo extends PingTelemetry {
  /** The helper protocol. Absent in a helper older than protocol 2. */
  protocol?: number
  /** The version of the helper code. Absent in an older build: read it as 0. */
  helperVersion?: number
  /** The pid of the helper process, as the helper gives it. */
  pid?: number
  /** The binary that the helper runs. Absent in an older protocol-2 build. */
  binary?: BinaryIdentity
}

/** The binary identity in a ping body, or undefined when a field is missing. */
function parseBinary(v: unknown): BinaryIdentity | undefined {
  if (v === null || typeof v !== "object") return undefined
  const { path, size, mtime } = v as { path?: unknown; size?: unknown; mtime?: unknown }
  if (typeof path !== "string" || typeof size !== "number" || typeof mtime !== "number") {
    return undefined
  }
  return { path, size, mtime }
}

/**
 * Read a `ping` answer, including optional passive telemetry fields. Never
 * triggers any capture or side effect.
 *
 * @param res - The answer of the `ping` route.
 * @returns The ping info, or null when the status is not 200.
 */
export function parsePing(res: DaemonResponse): PingInfo | null {
  if (res.status !== 200) return null
  const b = res.body
  if (b === null || typeof b !== "object") return {}
  const info: PingInfo = {}
  const {
    protocol,
    helperVersion,
    pid,
    binary,
    lastCaptureOkAt,
    consecutiveTimeouts,
    activeWorkerPid,
    socketInode,
    leaseCount,
  } = b as {
    protocol?: unknown
    helperVersion?: unknown
    pid?: unknown
    binary?: unknown
    lastCaptureOkAt?: unknown
    consecutiveTimeouts?: unknown
    activeWorkerPid?: unknown
    socketInode?: unknown
    leaseCount?: unknown
  }
  if (typeof protocol === "number") info.protocol = protocol
  if (typeof helperVersion === "number") info.helperVersion = helperVersion
  if (typeof pid === "number") info.pid = pid
  const id = parseBinary(binary)
  if (id !== undefined) info.binary = id
  if (typeof lastCaptureOkAt === "number" || lastCaptureOkAt === null) {
    info.lastCaptureOkAt = lastCaptureOkAt
  }
  if (typeof consecutiveTimeouts === "number") info.consecutiveTimeouts = consecutiveTimeouts
  if (typeof activeWorkerPid === "number" || activeWorkerPid === null) {
    info.activeWorkerPid = activeWorkerPid
  }
  if (typeof socketInode === "number") info.socketInode = socketInode
  if (typeof leaseCount === "number") info.leaseCount = leaseCount
  return info
}

/** True when the helper speaks protocol `need` or newer. */
export function isCurrent(info: PingInfo, need: number = HELPER_PROTOCOL): boolean {
  return typeof info.protocol === "number" && info.protocol >= need
}

/** True when two identities name the same file version. */
export function sameBinary(a: BinaryIdentity, b: BinaryIdentity): boolean {
  return a.path === b.path && a.size === b.size && Math.abs(a.mtime - b.mtime) < MTIME_TOLERANCE_S
}

/**
 * Why a helper that answers the ping cannot serve this client:
 * 1. `ok`: it can serve.
 * 2. `protocol`: an old protocol, or none.
 * 3. `old-version`: a lower `helperVersion`, or none (an older build).
 * 4. `other-build`: the same `helperVersion` and the same path, but another
 *    size or mtime (a dev rebuild of the same version).
 */
export type PingVerdict = "ok" | "protocol" | "old-version" | "other-build"

/**
 * Judge a ping answer (reviews M3 and N1). The first rule that applies wins:
 *
 * a. No protocol, or a protocol lower than `need`: `protocol`.
 * b. A protocol higher than `need`: `ok`. Never stop a newer helper.
 * c. No `helperVersion`: read it as 0.
 * d. A `helperVersion` lower than `version`: `old-version`.
 * e. A `helperVersion` higher than `version`: `ok`.
 * f. The same version and the same path, with another size or mtime:
 *    `other-build`. The file changed after the helper started.
 * g. The same version at another path: `ok`. The code is the same version.
 *
 * The file mtime does not order two paths: it is the build or extract time,
 * not the age of the code. All checkouts and the compiled CLI share the
 * default socket, so an mtime rule made two sessions stop the helper of the
 * other on each call.
 *
 * With no `binary` to compare (the file cannot be read), rule f does not apply.
 * The result tells only if the helper can serve. {@link EnsureDeps.diskGood}
 * tells if it can be stopped.
 *
 * @param info - The ping info.
 * @param need - The protocol that this client speaks.
 * @param binary - The binary that this client would start.
 * @param version - The helper version that this client ships. Default {@link HELPER_VERSION}.
 */
export function judgePing(
  info: PingInfo,
  need: number,
  binary?: BinaryIdentity,
  version: number = HELPER_VERSION,
): PingVerdict {
  if (!isCurrent(info, need)) return "protocol"
  if ((info.protocol ?? 0) > need) return "ok"
  const running = info.helperVersion ?? 0
  if (running < version) return "old-version"
  if (running > version) return "ok"
  const file = info.binary
  if (file === undefined || file.path !== binary?.path) return "ok"
  return sameBinary(file, binary) ? "ok" : "other-build"
}

/**
 * True when a restart (`recover`, `cud restart`) can stop a helper that answers
 * the ping, because the binary on the disk gives a helper that is not worse:
 *
 * 1. The helper can serve this client, and it runs the file on the disk.
 * 2. Or the disk is good, and the helper is not newer than this client.
 *
 * @param info - The ping of the helper.
 * @param binary - The file on the disk.
 * @param diskGood - True when that file is good ({@link EnsureDeps.diskGood}).
 */
export function canRestart(
  info: PingInfo,
  binary: BinaryIdentity | undefined,
  diskGood: () => boolean,
): boolean {
  const sameFile =
    binary !== undefined && info.binary !== undefined && sameBinary(info.binary, binary)
  if (sameFile && judgePing(info, HELPER_PROTOCOL, binary) === "ok") return true
  const newer =
    (info.protocol ?? 0) > HELPER_PROTOCOL ||
    (isCurrent(info) && (info.helperVersion ?? 0) > HELPER_VERSION)
  return !newer && diskGood()
}

/** `<path> (<size> bytes, mtime <mtime>)`, for an error. */
function describeBinary(b: BinaryIdentity): string {
  return `${b.path} (${b.size} bytes, mtime ${b.mtime})`
}

/**
 * The result of one liveness `ping` (review H1). Three kinds:
 * 1. `answer`: HTTP 200, with the ping info.
 * 2. `absent`: no helper answers. Bun fetch gives `ECONNREFUSED` for a socket
 *    file with no listener and `ENOENT` for no socket file. A status that is
 *    not 200 and every other error also count here, so a broken socket file
 *    is replaced, as before.
 * 3. `timeout`: the socket accepted the request, but no answer came in the
 *    time limit. The helper serves one request at a time, so it is busy.
 *    A new helper must not start over it.
 */
export type ProbeResult =
  | { kind: "answer"; info: PingInfo }
  | { kind: "absent" }
  | { kind: "timeout" }

/** No helper answers. */
export const ABSENT: ProbeResult = { kind: "absent" }

/** The helper did not answer in the ping time limit. */
export const TIMEOUT: ProbeResult = { kind: "timeout" }

/**
 * Ping the helper and sort the result into a {@link ProbeResult}.
 *
 * @param socketFetch - The transport. A time limit gives a {@link HelperTimeoutError}.
 * @param timeoutMs - The ping time limit. Default {@link PING_TIMEOUT_MS}.
 * @param signal - Optional caller abort signal. When it fires, the abort error is rethrown.
 */
export async function probePing(
  socketFetch: SocketFetch,
  timeoutMs: number = PING_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ProbeResult> {
  if (signal?.aborted) throw callerAbortError(signal)
  let res: DaemonResponse
  try {
    res = await socketFetch("ping", undefined, signal ? { timeoutMs, signal } : { timeoutMs })
  } catch (e) {
    if (signal?.aborted) throw e
    return e instanceof HelperTimeoutError ? TIMEOUT : ABSENT
  }
  const info = parsePing(res)
  return info === null ? ABSENT : { kind: "answer", info }
}

/**
 * The result of {@link ensureDaemon}. With `reads`, an older helper runs that can
 * serve reads. It must get no input: `error` is the text that refuses it.
 */
export type EnsureResult = { ok: true } | { ok: false; header: string; error: string; reads?: true }

/**
 * Keys of helper binaries that started an old helper in this process (review
 * H3). A key names one file version (path, size, mtime), so a rebuild gives a
 * new key.
 */
const OLD_BINARIES = new Set<string>()

export interface EnsureDeps {
  sock: string
  /** Ping the daemon. Default: always {@link ABSENT}. */
  probe?: () => Promise<ProbeResult>
  /** Start the daemon process (exec the helper binary, detached). */
  spawn?: () => void
  /** Send a signal to a pid. Default: `process.kill`. */
  kill?: (pid: number, signal: NodeJS.Signals) => void
  /** Sleep between probes. */
  wait?: (ms: number) => Promise<void>
  /** Existence check for the socket file (fast pre-check). */
  socketExists?: (p: string) => boolean
  /** Max attempts to confirm liveness after spawning. */
  attempts?: number
  /** The time limit for an old helper to stop. Default {@link STOP_TIMEOUT_MS}. */
  stopTimeoutMs?: number
  /** Grace period (ms) after SIGKILL during boot sweep. Default: `1000`. */
  killTimeoutMs?: number
  /** The protocol that this client needs. Default {@link HELPER_PROTOCOL}. */
  protocol?: number
  /** The pid of this process. A ping with this pid is never killed. */
  selfPid?: number
  /** The daemon log path, for the error text. */
  logPath?: string
  /**
   * Spawn lock file, usually `<sock>.spawn.lock` (in the support dir for the
   * default socket). When set, only one caller (in any process) stops an old
   * helper or starts a new one at a time, and a waiter pings again first.
   * Unset: no lock.
   */
  lockPath?: string
  /** Max wait (ms) for `lockPath` before failing closed. Default: `DEFAULT_LOCK_WAIT_MS`. */
  lockTimeoutMs?: number
  /** Stale window (ms) for `lockPath`. Default: `DEFAULT_LOCK_STALE_MS`. */
  lockStaleMs?: number
  /**
   * The identity of the helper binary that `spawn` starts (reviews M3 and
   * N1). A current helper of the same version at this path with another size
   * or mtime is another build ({@link judgePing}). Unset: no such compare.
   */
  binary?: BinaryIdentity
  /**
   * True when the binary that `spawn` starts is proven good for this client
   * (lib/helper-stamp.ts). A helper that answers is stopped only then. Default:
   * false, so a caller that does not set it cannot stop such a helper.
   */
  diskGood?: () => boolean
  /** The helper version that `spawn` starts. Default {@link HELPER_VERSION}. */
  helperVersion?: number
  /**
   * The key of the helper binary that `spawn` starts (path, size, mtime).
   * When a spawn of this key gave an old helper, a later call does not stop
   * the old helper again (review H3). Default: a key made from `binary`.
   */
  binaryKey?: string
  /** The keys of binaries that gave an old helper. Default: one set for the process. */
  oldBinaries?: Set<string>
  /** The last sentence of an "old binary" error. Default: install a release. */
  oldBinaryHint?: string
  /** Optional caller abort signal propagated through probes, lock waits, and startup polls. */
  signal?: AbortSignal
  /**
   * Multi-session boot-sweep guard (should return `shouldBootSweep(sock, true)`).
   * Only when BOTH `canBootSweep` and `readDaemonPid` are set will `ensureDaemon`
   * attempt to kill a ping-timed-out daemon on startup, and ONLY when this
   * returns `true` (0 live sibling leases).
   */
  canBootSweep?: () => boolean
  /**
   * The pids of the other live processes with a lease on `sock`. While there
   * is one, an old helper gets SIGTERM but no SIGKILL. Default: none.
   */
  otherLivePids?: () => readonly number[]
  /** Read the owning daemon PID from `<sock>.lock` (read-only) for boot sweep. */
  readDaemonPid?: () => number | undefined
  /** Injectable PID liveness probe for boot sweep stop escalation. Default: {@link pidAlive}. */
  isPidAlive?: (pid: number) => boolean
}

/** The default last sentence of an "old binary" error. */
export const RELEASE_HINT =
  "Do not send this call again. Ask the user to install a release where the helper and the plugin agree."

/** The protocol text of a ping, for an error. */
function protocolText(info: PingInfo): string {
  return info.protocol === undefined ? "no protocol" : `protocol ${info.protocol}`
}

/** The helper version text of a ping, for an error. */
function versionText(info: PingInfo): string {
  return info.helperVersion === undefined
    ? "no helperVersion"
    : `helperVersion ${info.helperVersion}`
}

/** The helper version that this client ships. */
function shipped(deps: EnsureDeps): number {
  return deps.helperVersion ?? HELPER_VERSION
}

/** The error code of a `process.kill` failure, if it has one. */
function errnoCode(e: unknown): string | undefined {
  if (e === null || typeof e !== "object") return undefined
  const code = (e as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

/** Result returned when `deps.signal` aborted `ensureDaemon`. */
function canceledError(): EnsureResult {
  return { ok: false, header: "canceled", error: "canceled" }
}

/**
 * The first part of a stop error: which old helper holds the socket.
 *
 * @param verdict - Why the helper cannot serve (not `ok`).
 */
function oldHelperText(
  verdict: PingVerdict,
  info: PingInfo,
  deps: EnsureDeps,
  need: number,
): string {
  if (verdict === "protocol") {
    return `an old computer-use helper (${protocolText(info)}, this plugin needs protocol ${need}) holds the socket ${deps.sock}`
  }
  if (verdict === "old-version" || info.binary === undefined || deps.binary === undefined) {
    return `an older computer-use helper (${versionText(info)}, this plugin ships helperVersion ${shipped(deps)}) holds the socket ${deps.sock}`
  }
  return `a computer-use helper from another build (it runs ${describeBinary(info.binary)}, this plugin starts ${describeBinary(deps.binary)}) holds the socket ${deps.sock}`
}

/**
 * Stop an old helper that holds the socket. Kill only the pid that its ping
 * gave, waiting for actual PID exit and escalating to SIGKILL before returning.
 *
 * While another live session has a lease, there is no SIGKILL: after it, the
 * helper cannot release a mouse button or a modifier that it holds down.
 *
 * @param info - The ping of the old helper. Only its pid gets the signal.
 * @param deps - The effects.
 * @param what - The first part of each error text ({@link oldHelperText}).
 * @returns Null when the old helper stopped, else the error result.
 */
async function stopOldDaemon(
  info: PingInfo,
  deps: EnsureDeps,
  what: string,
): Promise<EnsureResult | null> {
  const header = "old helper"
  const pid = info.pid
  const selfPid = deps.selfPid ?? process.pid
  if (pid === undefined || !Number.isInteger(pid) || pid <= 1 || pid === selfPid) {
    return {
      ok: false,
      header,
      error: `${what} and its ping gave no usable pid. Quit the ComputerUseHelper process (Activity Monitor), then try again.`,
    }
  }
  let users: readonly number[] = []
  const res = await stopPidWithEscalation(pid, {
    selfPid,
    mayKill: () => {
      users = deps.otherLivePids?.() ?? []
      return users.length === 0
    },
    ...(deps.stopTimeoutMs !== undefined ? { stopTimeoutMs: deps.stopTimeoutMs } : {}),
    ...(deps.killTimeoutMs !== undefined ? { killTimeoutMs: deps.killTimeoutMs } : {}),
    ...(deps.kill !== undefined ? { kill: deps.kill } : {}),
    ...(deps.isPidAlive !== undefined ? { isPidAlive: deps.isPidAlive } : {}),
    ...(deps.wait !== undefined ? { wait: deps.wait } : {}),
    ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
  })
  if (res.stopped) return null
  if (deps.signal?.aborted) return canceledError()
  if (users.length > 0) {
    const names = users.map((p) => `pid ${p}`).join(", ")
    return {
      ok: false,
      header,
      error: `${what}. It did not stop after SIGTERM (pid ${pid}), and another live session uses it. Close the other session, or end its process (${names}), then try again. In a source checkout, you can also run \`cud restart\`.`,
    }
  }
  if (res.reason.includes("still alive")) {
    return {
      ok: false,
      header,
      error: `${what}. It did not stop after SIGTERM and SIGKILL (pid ${pid}). Quit the ComputerUseHelper process (Activity Monitor), then try again.`,
    }
  }
  return {
    ok: false,
    header,
    error: `${what}. Could not stop it (pid ${pid}): ${res.reason}. Quit the ComputerUseHelper process (Activity Monitor), then try again.`,
  }
}

/** The log sentence of an error, or an empty text. */
function logText(deps: EnsureDeps): string {
  return deps.logPath === undefined ? "" : ` Check the helper log: ${deps.logPath}`
}

/** The error for a helper that holds the socket but did not answer the ping in time. */
export function busyError(deps: Pick<EnsureDeps, "logPath">): EnsureResult {
  const log =
    deps.logPath === undefined ? "" : ` If it repeats, check the helper log: ${deps.logPath}`
  return {
    ok: false,
    header: "helper busy",
    error: `the computer-use helper is busy with another request, try again.${log}`,
  }
}

/** The error for a helper binary that is older than this plugin. */
function oldBinaryError(info: PingInfo, deps: EnsureDeps, need: number): EnsureResult {
  return {
    ok: false,
    header: "old helper",
    error: `the computer-use helper answers with ${protocolText(info)}, but this plugin needs protocol ${need}. The helper binary is older than the plugin. ${deps.oldBinaryHint ?? RELEASE_HINT}`,
  }
}

/**
 * The error for a current helper that is not the binary of this plugin, when
 * a stop and a new spawn do not help (reviews M3 and N1).
 *
 * @param verdict - `old-version` or `other-build`.
 */
function mismatchError(verdict: PingVerdict, info: PingInfo, deps: EnsureDeps): EnsureResult {
  const header = "old helper"
  if (verdict === "old-version" || info.binary === undefined) {
    return {
      ok: false,
      header,
      error: `the computer-use helper answers with ${versionText(info)}, but this plugin ships helperVersion ${shipped(deps)}. The helper binary is older than the plugin. ${deps.oldBinaryHint ?? RELEASE_HINT}`,
      ...(canRead(verdict, info) ? { reads: true } : {}),
    }
  }
  const expected = deps.binary === undefined ? "" : `, expected ${describeBinary(deps.binary)}`
  return {
    ok: false,
    header,
    error: `the computer-use helper on the socket ${deps.sock} does not give the binary that this plugin starts: it runs ${describeBinary(info.binary)}${expected}. Quit the ComputerUseHelper process (Activity Monitor), then try again.`,
  }
}

/** The error for a helper that cannot serve and must not be stopped again. */
function cannotServeError(
  verdict: PingVerdict,
  info: PingInfo,
  deps: EnsureDeps,
  need: number,
): EnsureResult {
  return verdict === "protocol"
    ? oldBinaryError(info, deps, need)
    : mismatchError(verdict, info, deps)
}

/** True when an older helper can serve reads: the same protocol, and {@link MIN_READ_VERSION}. */
function canRead(verdict: PingVerdict, info: PingInfo): boolean {
  return verdict === "old-version" && (info.helperVersion ?? 0) >= MIN_READ_VERSION
}

/**
 * Use a helper that answers, with no stop and no start.
 *
 * @returns `ok` when it can serve. `other-build` also can: it has the correct
 *   version. Else the error that tells how to get the new helper.
 */
export function useRunning(
  info: PingInfo,
  deps: Pick<EnsureDeps, "binary" | "protocol" | "helperVersion" | "oldBinaryHint">,
): EnsureResult {
  const need = deps.protocol ?? HELPER_PROTOCOL
  const version = deps.helperVersion ?? HELPER_VERSION
  const verdict = judgePing(info, need, deps.binary, version)
  if (verdict === "ok" || verdict === "other-build") return { ok: true }
  const mismatch =
    verdict === "protocol"
      ? `The running helper has ${protocolText(info)}, and this plugin needs protocol ${need}.`
      : `The running helper is version ${info.helperVersion ?? "unknown"}, and this plugin needs version ${version}.`
  const reads = canRead(verdict, info)
  const left = reads
    ? "The helper was not stopped. Other sessions can still use it, and calls that only read still work."
    : "The helper was not stopped, and other sessions can still use it."
  return {
    ok: false,
    header: "old helper",
    error: `this call did nothing. ${mismatch} ${left}\n${deps.oldBinaryHint ?? RELEASE_HINT}`,
    ...(reads ? { reads: true } : {}),
  }
}

/** The key of one binary version for the H3 memory: path, size, mtime. */
function identityKey(deps: EnsureDeps): string | undefined {
  if (deps.binaryKey !== undefined) return deps.binaryKey
  const b = deps.binary
  return b === undefined ? undefined : `${b.path}:${b.size}:${b.mtime}`
}

/**
 * Attempt to sweep a wedged daemon whose `/ping` timed out on startup.
 * Refuses to kill unless `canBootSweep()` confirms 0 live sibling leases AND
 * `readDaemonPid()` returns a valid PID.
 */
async function tryBootSweepWedged(deps: EnsureDeps): Promise<boolean> {
  if (!deps.canBootSweep || !deps.readDaemonPid) return false
  if (!deps.canBootSweep()) return false
  const pid = deps.readDaemonPid()
  if (pid === undefined) return false
  const stopOpts: StopPidOptions = {
    ...(deps.selfPid !== undefined ? { selfPid: deps.selfPid } : {}),
    ...(deps.stopTimeoutMs !== undefined ? { stopTimeoutMs: deps.stopTimeoutMs } : {}),
    ...(deps.killTimeoutMs !== undefined ? { killTimeoutMs: deps.killTimeoutMs } : {}),
    ...(deps.kill !== undefined ? { kill: deps.kill } : {}),
    ...(deps.isPidAlive !== undefined ? { isPidAlive: deps.isPidAlive } : {}),
    ...(deps.wait !== undefined ? { wait: deps.wait } : {}),
    ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
  }
  const res = await stopPidWithEscalation(pid, stopOpts)
  return res.stopped
}

/**
 * The steps after the first ping, while the spawn lock is held.
 *
 * @param state - The ping result to act on.
 */
async function ensureFrom(
  state: ProbeResult,
  deps: EnsureDeps,
  need: number,
): Promise<EnsureResult> {
  if (deps.signal?.aborted) return canceledError()
  const probe = deps.probe ?? (async () => ABSENT)
  const attempts = deps.attempts ?? 12
  const oldBinaries = deps.oldBinaries ?? OLD_BINARIES
  const key = identityKey(deps)

  if (state.kind === "timeout") {
    const swept = await tryBootSweepWedged(deps)
    if (deps.signal?.aborted) return canceledError()
    if (!swept) return busyError(deps)
  }
  if (state.kind === "answer") {
    const verdict = judgePing(state.info, need, deps.binary, shipped(deps))
    if (verdict === "ok") return { ok: true }
    // It works for other sessions. Do not stop it for a binary that is possibly old too.
    if (deps.diskGood?.() !== true) return useRunning(state.info, deps)
    // H3 and M3: this binary started a helper that could not serve before. A
    // kill and a new spawn give the same helper again, so stop here.
    if (key !== undefined && oldBinaries.has(key)) {
      return cannotServeError(verdict, state.info, deps, need)
    }
    const what = oldHelperText(verdict, state.info, deps, need)
    const stopped = await stopOldDaemon(state.info, deps, what)
    if (stopped !== null) return stopped
  }
  if (deps.signal?.aborted) return canceledError()
  deps.spawn?.()
  for (let i = 0; i < attempts; i++) {
    if (deps.signal?.aborted) return canceledError()
    try {
      await waitWithAbort(300, deps.wait, deps.signal)
    } catch {
      return canceledError()
    }
    let r: ProbeResult
    try {
      r = await probe()
    } catch {
      if (deps.signal?.aborted) return canceledError()
      continue
    }
    if (r.kind !== "answer") continue
    const verdict = judgePing(r.info, need, deps.binary, shipped(deps))
    if (verdict === "ok") return { ok: true }
    // Do not kill again: the helper that we started cannot serve itself.
    if (key !== undefined) oldBinaries.add(key)
    return cannotServeError(verdict, r.info, deps, need)
  }
  return {
    ok: false,
    header: "daemon unreachable",
    error: `the computer-use helper is not reachable and could not be started.${logText(deps)}`,
  }
}

/**
 * Ensure a current daemon is up.
 *
 * Strategy: ping first. A current helper (protocol {@link HELPER_PROTOCOL} or
 * newer, and the binary of this plugin by {@link judgePing}) is kept. A ping
 * with no answer in time gives a "busy" error unless a boot sweep confirms
 * zero live sibling leases and cleanly stops the wedged PID. Else take the
 * spawn lock (`<sock>.spawn.lock`, fail-closed) and ping again, because
 * another caller can have started a helper meanwhile. An old helper (an old
 * protocol, a lower `helperVersion`, or a rebuild at the same path) is stopped
 * with SIGTERM to the pid of its ping, then a new helper starts. But when the
 * binary on the disk is not proven good (`diskGood`), it is not stopped, and
 * {@link useRunning} gives the result.
 * With no answer, spawn, then ping again up to `attempts` times. The lock is
 * released on every path. Pure control flow with injected effects.
 *
 * @param deps - The effects.
 * @returns `{ ok: true }`, or an error with a header and a text for the user.
 */
export async function ensureDaemon(deps: EnsureDeps): Promise<EnsureResult> {
  if (deps.signal?.aborted) return canceledError()
  const probe = deps.probe ?? (async () => ABSENT)
  const socketExists = deps.socketExists ?? existsSync
  const need = deps.protocol ?? HELPER_PROTOCOL
  const ping = async (): Promise<ProbeResult> => (socketExists(deps.sock) ? probe() : ABSENT)

  let first: ProbeResult
  try {
    first = await ping()
  } catch {
    return deps.signal?.aborted ? canceledError() : busyError(deps)
  }
  if (first.kind === "answer") {
    if (judgePing(first.info, need, deps.binary, shipped(deps)) === "ok") return { ok: true }
    // The helper stays, so there is no need for the lock.
    if (deps.diskGood?.() !== true) return useRunning(first.info, deps)
  }
  if (first.kind === "timeout" && (!deps.canBootSweep || !deps.readDaemonPid)) {
    return busyError(deps)
  }
  if (deps.lockPath === undefined) return ensureFrom(first, deps, need)

  let release: () => void
  try {
    release = await acquireLockWait(
      deps.lockPath,
      deps.lockTimeoutMs,
      undefined,
      deps.lockStaleMs,
      deps.signal,
    )
  } catch (e) {
    if (deps.signal?.aborted) return canceledError()
    if (e instanceof SpawnLockBusyError) return busyError(deps)
    if (e instanceof SpawnLockFileError) {
      return { ok: false, header: "spawn lock", error: e.message }
    }
    throw e
  }
  try {
    let second: ProbeResult
    try {
      second = await ping()
    } catch {
      return deps.signal?.aborted ? canceledError() : busyError(deps)
    }
    return await ensureFrom(second, deps, need)
  } finally {
    release()
  }
}

/**
 * The key of one version of the helper binary: path, size and mtime. Null
 * when the file cannot be read.
 *
 * @param path - The helper binary.
 * @param stat - The stat call. Tests inject it.
 */
export function binaryKeyOf(
  path: string,
  stat: (p: string) => { size: number; mtimeMs: number } = statSync,
): string | undefined {
  try {
    const s = stat(path)
    return `${path}:${s.size}:${s.mtimeMs}`
  } catch {
    return undefined
  }
}

/** The file calls of {@link binaryIdentityOf}. Tests inject them. */
export interface IdentityFs {
  /** The path with no symlinks. Default: `realpathSync`. */
  realpath?: (p: string) => string
  /** The size and mtime. Default: `statSync`. */
  stat?: (p: string) => { size: number; mtimeMs: number }
}

/**
 * The identity of the helper binary that the handler would start (review
 * M3), in the same form as the `binary` field of the helper ping: the path
 * with no symlinks, the size, and the mtime in seconds. Undefined when the
 * file cannot be read.
 *
 * @param path - The helper binary (`helperBinary`, or `CUD_HELPER`).
 * @param fs - The file calls. Tests inject them.
 */
export function binaryIdentityOf(path: string, fs: IdentityFs = {}): BinaryIdentity | undefined {
  const realpath = fs.realpath ?? realpathSync
  const stat = fs.stat ?? statSync
  try {
    const real = realpath(path)
    const s = stat(real)
    return { path: real, size: s.size, mtime: s.mtimeMs / 1000 }
  } catch {
    return undefined
  }
}
