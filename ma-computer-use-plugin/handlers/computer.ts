/**
 * Tool-call handler for `Computer`.
 *
 * Talks to the ComputerUseHelper daemon over its unix domain socket. If the
 * daemon isn't running it auto-spawns the helper binary, then forwards the
 * validated action and shapes the response into a TUIResult. In a compiled
 * CLI, the handler first extracts the embedded helper to
 * `<packageDir>/native/build/ComputerUseHelper` (lib/embedded-helper.ts), so
 * the normal lookup finds it. macOS gives the helper the Accessibility, Screen
 * Recording and Input Monitoring grants of the terminal app that runs
 * minimal-agent. The helper signature does not change that.
 *
 * Multi-session supervision (Tier B): acquires/refreshes a lease in
 * `<sock>.leases/<pid>` on tool calls and releases it cleanly in `dispose()`.
 * Detects both HTTP 200 `{ code: "capture_timeout" }` responses and socket
 * `HelperTimeoutError` failures, tagging results with `infraError` so core's
 * bounded `recover()` hook can recycle a wedged daemon safely.
 *
 * Replay safety (H-03): core runs the same input again after `recover()`. So
 * after a mutating request goes to the daemon, no result has an `infraError`,
 * and `recover()` refuses the trigger of that call.
 *
 * @module handlers/computer
 */

import { spawn } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs"
import { dirname, join } from "node:path"

import {
  type SweepLeasesOptions,
  sweepLeases,
} from "@minimal-agent/core/plugin-api/utils/daemon-lease"

import { withBadgeStyle } from "../lib/badge-style.ts"
import { type BatchPartial, executeBatch, executeWait, timedBody } from "../lib/batch.ts"
import {
  ABSENT,
  binaryIdentityOf,
  binaryKeyOf,
  busyError,
  canRestart,
  type EnsureResult,
  ensureDaemon,
  HELPER_PROTOCOL,
  HELPER_VERSION,
  HelperTimeoutError,
  isAbortTimeoutError,
  isCaptureTimeoutBody,
  judgePing,
  makeBunSocketFetch,
  PING_TIMEOUT_MS,
  type ProbeResult,
  probePing,
  RELEASE_HINT,
  REQUEST_TIMEOUT_MS,
  readDaemonLockPid,
  readsOnly,
  type SocketFetch,
  stopPidWithEscalation,
  TIMEOUT,
  useRunning,
  waitWithAbort,
} from "../lib/client.ts"
import {
  type ExtractDeps,
  type ExtractResult,
  extractHelper,
  isCompiledHost,
  isEmbeddedHelper,
} from "../lib/embedded-helper.ts"
import { goodStamp } from "../lib/helper-stamp.ts"
import { END_SESSION_TIMEOUT_MS } from "../lib/input-session.ts"
import { buildHint, isSourceCheckout, missingHelperText } from "../lib/missing-helper.ts"
import { pathTargetHint, withPathStart } from "../lib/path-start.ts"
import { logPath, socketPath, spawnLockPath, supportDir } from "../lib/paths.ts"
import {
  type DraftResult,
  dim,
  errorBody,
  isErrorBody,
  red,
  renderContent,
  screenshotImage,
  sealResult,
  summarize,
} from "../lib/render.ts"
import { isMutatingRequest, isReadCall, type Route, validateToolInput } from "../lib/routes.ts"
import {
  hasFreshLease,
  LeaseFileError,
  releaseSessionLeases,
  touchSessionLease,
} from "../lib/session-lease.ts"
import { acquireLockWait, SpawnLockBusyError } from "../lib/spawn-lock.ts"
import type {
  PluginLogger,
  ToolRecoveryContext,
  ToolRecoveryResult,
  TUIContext,
  TUIResult,
} from "../lib/types.ts"

/** The calls of this process that use the helper now, keyed by socket path. */
const activeCallsBySock = new Map<string, Set<{ trigger: object }>>()

/** Local consecutive-timeout counter per socket path. */
const consecutiveTimeoutsBySock = new Map<string, number>()

/** Last observed daemon PID per socket path (used to avoid double-killing after a peer restart). */
const lastObservedPidBySock = new Map<string, number>()

/** Infra errors that `recover()` knows how to repair by recycling the daemon. */
const RECOVERABLE_INFRA_ERRORS = new Set([
  "capture_timeout",
  "helper_timeout",
  "timeout",
  "daemon_unreachable",
])

/** The time budget of one tool call, from handler entry. The tool timeout of core is 45 s. */
export const CALL_BUDGET_MS = 35_000

/**
 * A request with a shorter limit than this is not proof that the daemon
 * hangs. The call budget can make a limit short, and a recovery stops the
 * daemon, so such a timeout gives no `infraError`.
 */
const MIN_HANG_PROOF_MS = 10_000

/**
 * The triggers of calls that sent a mutating request. Core gives the same
 * trigger object to the handler and to `recover()`, also when core itself
 * times out and makes the result.
 */
const mutatedTriggers = new WeakSet<object>()

/** Read the local consecutive-timeout count recorded for `sock`. */
export function getConsecutiveTimeouts(sock: string): number {
  return consecutiveTimeoutsBySock.get(sock) ?? 0
}

/** Reset the local consecutive-timeout counter for `sock` (or all sockets when omitted). */
export function resetConsecutiveTimeouts(sock?: string): void {
  if (sock === undefined) {
    consecutiveTimeoutsBySock.clear()
  } else {
    consecutiveTimeoutsBySock.delete(sock)
  }
}

function recordTimeout(sock: string): number {
  const next = (consecutiveTimeoutsBySock.get(sock) ?? 0) + 1
  consecutiveTimeoutsBySock.set(sock, next)
  return next
}

/** Mark one call as active on `sock`. The result ends it. */
function beginActiveCall(sock: string, trigger: object): () => void {
  const call = { trigger }
  const calls = activeCallsBySock.get(sock) ?? new Set()
  activeCallsBySock.set(sock, calls.add(call))
  return () => {
    calls.delete(call)
    if (calls.size === 0) activeCallsBySock.delete(sock)
  }
}

/**
 * True when a call other than the one of `trigger` uses the helper now. After
 * a timeout of core, the handler of the failed call can still run, so the call
 * that recovers must not count itself.
 */
function hasOtherActiveCall(sock: string, trigger: object): boolean {
  return [...(activeCallsBySock.get(sock) ?? [])].some((call) => call.trigger !== trigger)
}

/** What the agent must do when {@link recoverWithDeps} refuses because of another call. */
const OTHER_CALL_ADVICE =
  "The helper is busy with another call of this session. Wait for that call to end, then try again."

/** {@link OTHER_CALL_ADVICE} after a space, or an empty text when no other call is active. */
function otherCallText(sock: string, trigger: object): string {
  return hasOtherActiveCall(sock, trigger) ? ` ${OTHER_CALL_ADVICE}` : ""
}

/** The other live processes with a lease on `sock`. */
function otherLivePids(sock: string): number[] {
  return sweepLeases(sock).livePids.filter((p) => p !== process.pid)
}

/**
 * Release all session leases held by this process without signaling the shared
 * daemon. Wired into `PluginLoader.dispose()` on shutdown.
 */
export function dispose(): void {
  releaseSessionLeases()
  consecutiveTimeoutsBySock.clear()
  lastObservedPidBySock.clear()
}

/**
 * Spawn the helper binary detached so it outlives this tool call. Its
 * stdout+stderr append to the dynamically resolved daemon log path. Attaches
 * an `"error"` listener so spawn failures never crash the host process.
 *
 * @param bin - The helper binary that the handler found.
 * @param env - Environment passed to the helper and used for path lookup.
 * @param log - Optional plugin logger for spawn error diagnostics.
 */
export function spawnDaemon(
  bin: string,
  env: Record<string, string | undefined> = process.env,
  log?: PluginLogger,
): void {
  const daemonLog = logPath(env)
  try {
    mkdirSync(supportDir(env), { recursive: true })
    mkdirSync(dirname(daemonLog), { recursive: true })
  } catch {
    // ignore
  }
  let logFd: number | undefined
  try {
    logFd = openSync(daemonLog, "a")
  } catch {
    logFd = undefined
  }
  try {
    const child = spawn(bin, [], {
      detached: true,
      stdio: logFd === undefined ? "ignore" : ["ignore", logFd, logFd],
      env,
    })
    child.on("error", (err) => {
      log?.warn("spawn", "helper spawn failed", { bin, error: err.message })
    })
    child.unref()
  } finally {
    if (logFd !== undefined) closeSync(logFd)
  }
}

/**
 * True when the helper binary `bin` is proven good for this client: it is
 * embedded with this plugin code, or it has a good stamp.
 */
function isDiskGood(
  packageDir: string,
  bin: string,
  env: Record<string, string | undefined>,
): boolean {
  if (isEmbeddedHelper(packageDir, env)) return true
  const need = { protocol: HELPER_PROTOCOL, helperVersion: HELPER_VERSION }
  return goodStamp(bin, need) !== undefined
}

/** Injectable lease hooks for tests. */
export interface LeaseHooks {
  touch?: (sock: string) => void
}

export interface HandlerDeps {
  socketFetch?: SocketFetch
  ensure?: typeof ensureDaemon
  /** Starts the helper binary `bin`. Default: a detached spawn. */
  spawnDaemon?: (bin: string) => void
  /** Extracts the embedded helper. Default: `extractHelper`. */
  extract?: (packageDir: string, deps?: ExtractDeps) => ExtractResult
  /**
   * True when the host is a compiled CLI. Then the tool never gives the dev
   * build text (review H2). Default: `isCompiledHost`.
   */
  compiledHost?: () => boolean
  /** Override the check that the binary on the disk is good. Default: {@link isDiskGood}. */
  diskGood?: () => boolean
  /** Override environment for dynamic path resolution in tests. Default: `process.env`. */
  env?: Record<string, string | undefined>
  /** Override boot-sweep guard for tests. Default: no lease of another process, and no active call in this one. */
  canBootSweep?: () => boolean
  /** Override `<sock>.lock` PID reader for tests. Default: `readDaemonLockPid(sock)`. */
  readDaemonPid?: () => number | undefined
  /** Override session lease behavior (`false` disables, object injects hooks). */
  lease?: LeaseHooks | false
  /** Override file reader for screenshot PNG attachments (for tests). */
  readFile?: (path: string) => Uint8Array
  /** Override the monotonic clock (ms) of the call budget and `wait` for tests. */
  now?: () => number
  /** Override {@link CALL_BUDGET_MS} for tests. */
  budgetMs?: number
  /** Override sleep for `wait` tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Override the random id of the lines around untrusted text for tests. */
  frameId?: () => string
}

/** Injectable dependencies for {@link recoverWithDeps}. */
export interface RecoverDeps {
  socketFetch?: SocketFetch
  probe?: () => Promise<ProbeResult>
  spawnDaemon?: (bin: string) => void
  extract?: (packageDir: string, deps?: ExtractDeps) => ExtractResult
  /** Override the check that the binary on the disk is good. Default: {@link isDiskGood}. */
  diskGood?: () => boolean
  env?: Record<string, string | undefined>
  lockPath?: string
  lockTimeoutMs?: number
  lockStaleMs?: number
  readDaemonPid?: () => number | undefined
  kill?: (pid: number, signal: NodeJS.Signals) => void
  isPidAlive?: (pid: number) => boolean
  wait?: (ms: number) => Promise<void>
  stopTimeoutMs?: number
  killTimeoutMs?: number
  attempts?: number
  selfPid?: number
  sweepOpts?: SweepLeasesOptions
  lease?: LeaseHooks | false
  /** Override the daemon PID observed before recovery (for tests). */
  failedPid?: number
}

const handler = async (ctx: TUIContext): Promise<TUIResult> => {
  if (ctx.trigger.type !== "tool") {
    return { kind: "tool_result", content: "Computer: wrong trigger type", is_error: true }
  }
  return runWithDeps(ctx, {})
}

function abortedResult(signal: AbortSignal, sock: string, trigger: object): DraftResult {
  if (isAbortTimeoutError(signal.reason)) {
    recordTimeout(sock)
    return {
      kind: "tool_result",
      content: `Computer: request timed out before the helper answered.${otherCallText(sock, trigger)}`,
      is_error: true,
      infraError: "timeout",
      displayHeader: red("helper timeout"),
    }
  }
  return {
    kind: "tool_result",
    content: "Computer: canceled",
    is_error: true,
    displayHeader: red("canceled"),
  }
}

/** The reason of a failed request, with no "try again" text. */
function failureReason(e: unknown): string {
  if (e instanceof HelperTimeoutError) {
    return `the helper did not answer in ${e.timeoutMs / 1000} s (action \`${e.route}\`)`
  }
  return e instanceof Error ? e.message : String(e)
}

/**
 * The result of a call that stopped after a mutating request went out (H-03).
 * It never has an `infraError`, because core would run the same input again.
 * With `typeOpen`, a `type` request got no answer, so no count of the typed
 * characters came back.
 */
function possiblyRanResult(
  header: string,
  reason: string,
  partial?: BatchPartial,
  typeOpen = false,
): DraftResult {
  const typed = typeOpen
    ? " Part of the text can already be typed. Read the field before you try again, and send only the text that is missing."
    : ""
  if (!partial) {
    const advice = `The operation possibly ran. Read the state of the app before you try again.${typed}`
    return {
      kind: "tool_result",
      screenText: true,
      notice: advice,
      content: renderContent({ ok: false, error: `${reason}. ${advice}` }),
      is_error: true,
      displayHeader: red(header),
    }
  }
  const advice = `The batch stopped, and its last operation possibly ran. Read the state of the app before you try again. \`results\` gives the steps that ran. Do not send those steps again.${typed}`
  const error = `${reason}. ${advice}`
  return {
    kind: "tool_result",
    screenText: true,
    notice: advice,
    content: renderContent({ ok: false, error, ...withoutOk(partial.body) }),
    is_error: true,
    ...(partial.attachments.length > 0 ? { attachments: partial.attachments } : {}),
    displayHeader: red(header),
    displayFooter: dim(summarize("batch", partial.body)),
  }
}

/** The default screenshot folder of the helper (`Paths.defaultShotDir` in Swift). */
function defaultShotDir(env: Record<string, string | undefined>): string {
  // The helper reads an empty CUD_DIR as not set.
  return join(supportDir({ ...env, CUD_DIR: env.CUD_DIR || undefined }), "screenshots")
}

function withoutOk({ ok: _ok, ...rest }: BatchPartial["body"]): Omit<BatchPartial["body"], "ok"> {
  return rest
}

/** The result of a call that used its time budget and sent no mutating request. */
function budgetResult(budgetMs: number, partial?: BatchPartial): DraftResult {
  const lead = `the time limit of this call (${budgetMs / 1000} s) is used`
  if (partial && partial.body.results.length > 0) {
    const error = `${lead}. The batch stopped before the next step.`
    return {
      kind: "tool_result",
      screenText: true,
      notice: error,
      content: renderContent({ ok: false, error, ...withoutOk(partial.body) }),
      is_error: true,
      ...(partial.attachments.length > 0 ? { attachments: partial.attachments } : {}),
      displayHeader: red("time limit"),
      displayFooter: dim(summarize("batch", partial.body)),
    }
  }
  return {
    kind: "tool_result",
    content: `Computer: ${lead} before the first request. Nothing was sent. Try again.`,
    is_error: true,
    displayHeader: red("time limit"),
  }
}

function shouldManageRealLease(
  deps: { socketFetch?: SocketFetch; lease?: LeaseHooks | false },
  env: Record<string, string | undefined>,
): boolean {
  if (deps.lease === false) return false
  if (deps.lease !== undefined) return true
  if (!deps.socketFetch) return true
  return Boolean(env.CUD_SOCK || env.CUD_DIR)
}

function applyLeaseTouch(
  sock: string,
  deps: { socketFetch?: SocketFetch; lease?: LeaseHooks | false },
  env: Record<string, string | undefined>,
): void {
  if (!shouldManageRealLease(deps, env)) return
  if (deps.lease && deps.lease.touch) {
    deps.lease.touch(sock)
  } else {
    touchSessionLease(sock)
  }
}

/** Test-injectable inner. Each result goes through the untrusted-text rules (H-10). */
export async function runWithDeps(ctx: TUIContext, deps: HandlerDeps): Promise<TUIResult> {
  const active: ActiveCall = {}
  try {
    return sealResult(await runCall(ctx, deps, active), ctx.sideband, deps.frameId)
  } catch (e) {
    // The lease comes before the action. Only a ping or a start of the helper can come first.
    if (!(e instanceof LeaseFileError)) throw e
    return {
      kind: "tool_result",
      content: `Computer: The action was not sent: ${e.message}`,
      is_error: true,
      displayHeader: red("lease file"),
    }
  } finally {
    active.end?.()
  }
}

/** Holds the end of the active call that {@link runCall} begins. */
interface ActiveCall {
  end?: () => void
}

async function runCall(
  ctx: TUIContext,
  deps: HandlerDeps,
  active: ActiveCall,
): Promise<DraftResult> {
  if (ctx.trigger.type !== "tool") {
    return { kind: "tool_result", content: "Computer: wrong trigger type", is_error: true }
  }

  const trigger = ctx.trigger

  const now = deps.now ?? (() => performance.now())
  const budgetMs = deps.budgetMs ?? CALL_BUDGET_MS
  const deadline = now() + budgetMs

  const env = deps.env ?? process.env
  const sock = socketPath(env)
  const daemonLog = logPath(env)

  if (ctx.abort?.aborted) {
    return abortedResult(ctx.abort, sock, trigger)
  }

  const v = validateToolInput(ctx.trigger.input, { cwd: ctx.cwd })
  if (!v.ok) {
    return {
      kind: "tool_result",
      content: `Computer: ${v.error}${await pathTargetHint(v.noTarget, deps.socketFetch ?? makeBunSocketFetch(sock), ctx.abort)}`,
      is_error: true,
      displayHeader: red("invalid input"),
      display: dim(v.error),
    }
  }

  const rawFetch = withBadgeStyle(deps.socketFetch ?? makeBunSocketFetch(sock), env, ctx.log)
  const doSpawn = deps.spawnDaemon ?? ((bin: string) => spawnDaemon(bin, env, ctx.log))
  const extract = deps.extract ?? extractHelper

  // A compiled CLI keeps the helper in its embedded table. Write it to disk
  // before the lookup. A dev checkout and a build with no helper write nothing.
  // The extract runs in this process and writes nothing to the helper log
  // (review L5), so the error has no log hint.
  const got = extract(ctx.packageDir, { env })
  if (!got.ok) {
    return {
      kind: "tool_result",
      content: `Computer: ${got.error}`,
      is_error: true,
      displayHeader: red("helper extract failed"),
    }
  }

  // The dev text (a build hint) is only for a run from source in a dev
  // checkout. A compiled CLI user has no build tools, also when a user-tier
  // clone of the plugins repo (with native/Sources) is the package dir (H2).
  const source = !(deps.compiledHost ?? isCompiledHost)() && isSourceCheckout(ctx.packageDir)

  const hint = source ? buildHint(ctx.packageDir, env.CUD_HELPER) : undefined
  const oldBinaryHint = hint ?? RELEASE_HINT
  const bin = got.path

  // The lock wait of ensure() alone can be longer than the tool timeout, so
  // the budget also stops it.
  const budgetSignal = AbortSignal.timeout(Math.max(1, Math.floor(deadline - now())))
  const ensureSignal = ctx.abort ? AbortSignal.any([ctx.abort, budgetSignal]) : budgetSignal
  /** The pid in the last ping answer. */
  let pid: number | undefined
  const probe = async (): Promise<ProbeResult> => {
    const p = await probePing(rawFetch, PING_TIMEOUT_MS, ensureSignal)
    if (p.kind === "answer" && typeof p.info.pid === "number") {
      pid = p.info.pid
      lastObservedPidBySock.set(sock, p.info.pid)
    }
    return p
  }

  /** Get a helper that answers, or the result of the call that has none. */
  const bringUp = async (): Promise<EnsureResult | DraftResult> => {
    if (!deps.socketFetch && !existsSync(bin)) {
      // Nothing can start a helper, so never stop the one on the socket (H3). Use
      // it when it can serve. An abort throws here, and the check below gives it.
      const running = await probe().catch(() => TIMEOUT)
      if (running.kind === "absent") {
        return {
          kind: "tool_result",
          content: missingHelperText(bin, hint),
          is_error: true,
          displayHeader: red(source ? "helper not built" : "helper not included"),
        }
      }
      return running.kind === "answer"
        ? useRunning(running.info, { oldBinaryHint })
        : busyError({ logPath: daemonLog })
    }
    return await (deps.ensure ?? ensureDaemon)({
      sock,
      lockPath: spawnLockPath(env),
      probe,
      spawn: () => doSpawn(bin),
      logPath: daemonLog,
      binary: binaryIdentityOf(bin),
      binaryKey: binaryKeyOf(bin),
      diskGood: deps.diskGood ?? (() => isDiskGood(ctx.packageDir, bin, env)),
      oldBinaryHint,
      signal: ensureSignal,
      // A lease names a process, not a call. The lease of this process stays
      // while it is idle, so only a call that uses the helper now stops a sweep.
      canBootSweep:
        deps.canBootSweep ??
        (() => !activeCallsBySock.has(sock) && otherLivePids(sock).length === 0),
      otherLivePids: () => otherLivePids(sock),
      readDaemonPid: deps.readDaemonPid ?? (() => readDaemonLockPid(sock)),
    })
  }

  const hadLease = hasFreshLease(sock)
  let up = await bringUp()
  // The helper stops itself while no session has a lease, also directly after the
  // ping above. After an answer to a ping that comes after the lease, it stays
  // (`LeaseMonitor.sweep`). Not before the first ping: two new sessions would
  // then stop each other from the sweep of a stuck helper.
  const canServe = (r: EnsureResult): boolean =>
    r.ok || (r.reads === true && isReadCall(v.route, v.body))
  if (!hadLease && !("kind" in up) && canServe(up) && shouldManageRealLease(deps, env)) {
    applyLeaseTouch(sock, deps, env)
    up = await bringUp()
  }
  if ("kind" in up) return up

  if (ctx.abort?.aborted) {
    return abortedResult(ctx.abort, sock, trigger)
  }
  if (budgetSignal.aborted || now() >= deadline) {
    return budgetResult(budgetMs)
  }

  // An older helper gets only calls that read. A batch is checked as one call
  // here, so no part of a batch with an input step runs.
  if (!up.ok && !canServe(up)) {
    const infraError =
      up.header === "helper busy"
        ? "helper_timeout"
        : up.header === "daemon unreachable"
          ? "daemon_unreachable"
          : undefined
    return {
      kind: "tool_result",
      content: `Computer: ${up.error}${infraError === "helper_timeout" ? otherCallText(sock, trigger) : ""}`,
      is_error: true,
      ...(infraError !== undefined ? { infraError } : {}),
      displayHeader: red(up.header),
    }
  }

  // Not before: calls that wait for a stuck helper must not block the sweep of each other.
  active.end = beginActiveCall(sock, trigger)

  if (pid === undefined) {
    const lockPid = (deps.readDaemonPid ?? (() => readDaemonLockPid(sock)))()
    if (lockPid !== undefined) lastObservedPidBySock.set(sock, lockPid)
  }

  applyLeaseTouch(sock, deps, env)

  let mutationSent = false
  /** True while the last request is a `type` that got no answer. */
  let typeOpen = false
  /** The transport of all requests after ensure(): the budget and the replay mark (H-03). */
  const trackedFetch: SocketFetch = async (route, body, opts) => {
    if (ctx.abort?.aborted) throw new Error("canceled before the request")
    const left = Math.floor(deadline - now())
    if (left <= 0) throw new Error(`the time limit of this call (${budgetMs / 1000} s) is used`)
    if (isMutatingRequest(route, body)) {
      mutationSent = true
      mutatedTriggers.add(trigger)
    }
    const limited = left < (opts?.timeoutMs ?? REQUEST_TIMEOUT_MS)
    typeOpen = route === "type"
    const res = await rawFetch(route, body, limited ? { ...opts, timeoutMs: left } : opts)
    typeOpen = false
    return res
  }
  // The second guard for an older helper: also a request that the check above missed.
  const socketFetch = withPathStart(up.ok ? trackedFetch : readsOnly(trackedFetch, up.error))

  /**
   * End the input session of a batch. It uses `rawFetch` with no abort signal,
   * because `socketFetch` refuses each request after an abort or the budget.
   * The helper also ends an idle session itself, so an error has no effect.
   */
  const endInputSession = async (id: string): Promise<void> => {
    try {
      await rawFetch(
        "inputSession",
        { op: "end", session: id },
        { timeoutMs: END_SESSION_TIMEOUT_MS },
      )
    } catch {
      // ignore
    }
  }

  /** The result of a call that `ctx.abort` stopped. */
  const stoppedByAbort = (partial?: BatchPartial): DraftResult => {
    if (!mutationSent) return abortedResult(ctx.abort, sock, trigger)
    const timedOut = isAbortTimeoutError(ctx.abort.reason)
    if (timedOut) recordTimeout(sock)
    return possiblyRanResult(
      timedOut ? "helper timeout" : "canceled",
      timedOut ? "the request timed out before the helper answered" : "canceled",
      partial,
      typeOpen,
    )
  }

  /** The result of a request that gave no answer. */
  const requestFailed = (e: unknown, partial?: BatchPartial): DraftResult => {
    if (ctx.abort?.aborted) return stoppedByAbort(partial)
    const hang = e instanceof HelperTimeoutError && e.timeoutMs >= MIN_HANG_PROOF_MS
    const count = hang ? recordTimeout(sock) : 0
    const header = e instanceof HelperTimeoutError ? "helper timeout" : "request failed"
    if (mutationSent) return possiblyRanResult(header, failureReason(e), partial, typeOpen)
    if (e instanceof HelperTimeoutError) {
      return {
        kind: "tool_result",
        content: `Computer: ${e.message}${otherCallText(sock, trigger)}`,
        is_error: true,
        ...(hang ? { infraError: "helper_timeout" } : {}),
        displayHeader: red(header),
        ...(count > 1 ? { displayFooter: dim(`consecutive timeouts: ${count}`) } : {}),
      }
    }
    return {
      kind: "tool_result",
      content: `Computer: request failed: ${failureReason(e)}`,
      is_error: true,
      displayHeader: red(header),
    }
  }

  /** The result of a `capture_timeout` body from the daemon. */
  const captureTimedOut = (
    header: string,
    route: Route,
    body: unknown,
    partial?: BatchPartial,
  ): DraftResult => {
    const count = recordTimeout(sock)
    if (mutationSent) return possiblyRanResult(header, summarize(route, body), partial)
    return {
      kind: "tool_result",
      screenText: true,
      ...(hasOtherActiveCall(sock, trigger) ? { notice: OTHER_CALL_ADVICE } : {}),
      content: renderContent(body),
      is_error: true,
      infraError: "capture_timeout",
      displayHeader: red(header),
      displayFooter: dim(
        count > 1 ? `${summarize(route, body)} (timeout #${count})` : summarize(route, body),
      ),
    }
  }

  if (v.route === "wait" || v.route === "batch") {
    const orchestratorDeps = {
      socketFetch,
      paths: { cwd: ctx.cwd },
      shotDir: defaultShotDir(env),
      now,
      deadline,
      ...(ctx.abort ? { signal: ctx.abort } : {}),
      ...(deps.readFile ? { readFile: deps.readFile } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    }
    try {
      if (v.route === "wait") {
        const w = await executeWait(v.body, orchestratorDeps)
        if (w.kind === "aborted") return stoppedByAbort()
        if (!w.isError) resetConsecutiveTimeouts(sock)
        return {
          kind: "tool_result",
          screenText: true,
          content: renderContent(w.body),
          is_error: w.isError,
          displayHeader: w.isError ? red("wait") : dim("wait"),
          displayFooter: dim(summarize("wait", w.body)),
        }
      }
      const b = await executeBatch(v.body, { ...orchestratorDeps, endInputSession, probe, pid })
      switch (b.kind) {
        case "aborted":
          return stoppedByAbort(b.partial)
        case "failed":
          return requestFailed(b.error, b.partial)
        case "capture_timeout":
          return captureTimedOut("batch", b.route, b.body, b.partial)
        case "budget":
          return mutationSent
            ? possiblyRanResult(
                "time limit",
                `the time limit of this call (${budgetMs / 1000} s) is used`,
                b.partial,
              )
            : budgetResult(budgetMs, b.partial)
        case "done":
          break
      }
      if (!b.isError) resetConsecutiveTimeouts(sock)
      return {
        kind: "tool_result",
        screenText: true,
        content: renderContent(b.body),
        is_error: b.isError,
        ...(b.attachments.length > 0 ? { attachments: b.attachments } : {}),
        displayHeader: b.isError ? red("batch") : dim("batch"),
        displayFooter: dim(summarize("batch", b.body)),
      }
    } catch (e) {
      return requestFailed(e)
    }
  }

  let res: { status: number; body: unknown }
  try {
    const body = timedBody(v, trigger.input, deadline - now())
    res = await socketFetch(v.route, body, ctx.abort ? { signal: ctx.abort } : undefined)
  } catch (e) {
    return requestFailed(e)
  }

  if (isCaptureTimeoutBody(res.body)) return captureTimedOut(v.route, v.route, res.body)

  const isErr = isErrorBody(res.status, res.body)
  if (!isErr) {
    resetConsecutiveTimeouts(sock)
  }
  const resBody = isErr ? errorBody(res.status, res.body) : res.body
  const shot =
    !isErr && v.route === "screenshot"
      ? screenshotImage(
          resBody,
          [v.body.outputDir, defaultShotDir(env)].filter((d) => typeof d === "string"),
          deps.readFile,
        )
      : undefined
  const body =
    shot?.warning === undefined
      ? resBody
      : { ...(resBody as Record<string, unknown>), imageWarning: shot.warning }
  return {
    kind: "tool_result",
    screenText: true,
    content: renderContent(body),
    is_error: isErr,
    ...(shot?.image ? { attachments: [shot.image] } : {}),
    displayHeader: isErr ? red(v.route) : dim(v.route),
    displayFooter: dim(summarize(v.route, resBody)),
  }
}

/**
 * Test-injectable recovery implementation for {@link recover}.
 *
 * Acquires `<sock>.spawn.lock`, stops a wedged daemon cleanly (`SIGTERM`, wait,
 * then `SIGKILL`) while respecting multi-session leases and the other active
 * calls of this process, respawns a fresh daemon, and verifies `/ping`. A daemon
 * that answers the ping is stopped only when {@link canRestart} permits it.
 */
export async function recoverWithDeps(
  ctx: ToolRecoveryContext,
  deps: RecoverDeps = {},
): Promise<ToolRecoveryResult> {
  if (mutatedTriggers.has(ctx.trigger)) {
    return {
      recovered: false,
      detail: "refused: the call sent a mutating request, and a replay can repeat it",
    }
  }
  if (ctx.abort?.aborted) {
    return { recovered: false, detail: "recovery aborted" }
  }
  if (!RECOVERABLE_INFRA_ERRORS.has(ctx.infraError)) {
    return { recovered: false, detail: `unrecoverable infraError: ${ctx.infraError}` }
  }

  const env = deps.env ?? process.env
  const sock = socketPath(env)
  const lockFile = deps.lockPath ?? spawnLockPath(env)
  const extract = deps.extract ?? extractHelper
  const got = extract(ctx.packageDir, { env })
  if (!got.ok) {
    return { recovered: false, detail: got.error }
  }
  const bin = got.path
  if (!deps.socketFetch && !deps.probe && !existsSync(bin)) {
    return { recovered: false, detail: `helper binary missing at ${bin}` }
  }

  const socketFetch = deps.socketFetch ?? makeBunSocketFetch(sock)
  const probe = deps.probe ?? (() => probePing(socketFetch, PING_TIMEOUT_MS, ctx.abort))
  const doSpawn = deps.spawnDaemon ?? ((b: string) => spawnDaemon(b, env, ctx.log))
  const readPid = deps.readDaemonPid ?? (() => readDaemonLockPid(sock))
  const selfPid = deps.selfPid ?? process.pid
  const attempts = deps.attempts ?? 12
  const failedPid = deps.failedPid ?? lastObservedPidBySock.get(sock) ?? readPid()

  let release: () => void
  try {
    release = await acquireLockWait(
      lockFile,
      deps.lockTimeoutMs,
      undefined,
      deps.lockStaleMs,
      ctx.abort,
    )
  } catch (e) {
    if (ctx.abort?.aborted) return { recovered: false, detail: "recovery aborted" }
    if (e instanceof SpawnLockBusyError) {
      return { recovered: false, detail: e.message }
    }
    return { recovered: false, detail: e instanceof Error ? e.message : String(e) }
  }

  try {
    if (ctx.abort?.aborted) return { recovered: false, detail: "recovery aborted" }

    let current: ProbeResult
    try {
      current = await probe()
    } catch {
      if (ctx.abort?.aborted) return { recovered: false, detail: "recovery aborted" }
      current = ABSENT
    }

    const binary = binaryIdentityOf(bin)
    if (
      current.kind === "answer" &&
      judgePing(current.info, HELPER_PROTOCOL, binary, HELPER_VERSION) === "ok" &&
      (ctx.infraError === "daemon_unreachable" ||
        (failedPid !== undefined &&
          typeof current.info.pid === "number" &&
          current.info.pid !== failedPid))
    ) {
      if (typeof current.info.pid === "number") {
        lastObservedPidBySock.set(sock, current.info.pid)
      }
      resetConsecutiveTimeouts(sock)
      applyLeaseTouch(sock, deps, env)
      return {
        recovered: true,
        detail: `daemon already healthy/restarted by peer (pid ${current.info.pid ?? "unknown"})`,
      }
    }

    const targetPid =
      current.kind === "answer" && typeof current.info.pid === "number"
        ? current.info.pid
        : readPid()

    const diskGood = deps.diskGood ?? (() => isDiskGood(ctx.packageDir, bin, env))
    if (current.kind === "answer" && !canRestart(current.info, binary, diskGood)) {
      return {
        recovered: false,
        detail: `refused to stop daemon (pid ${targetPid ?? "unknown"}): it answers, and the helper binary on the disk is not proven to be as good`,
      }
    }

    if (targetPid !== undefined) {
      // Each call ends by its own time limit, so a stuck helper stays recoverable.
      if (hasOtherActiveCall(sock, ctx.trigger)) {
        return {
          recovered: false,
          detail: `refused to stop daemon (pid ${targetPid}): it is busy with another call of this session`,
        }
      }
      const confirmedCaptureWedge = ctx.infraError === "capture_timeout"
      const otherLivePids = sweepLeases(sock, deps.sweepOpts).livePids.filter((p) => p !== selfPid)
      if (!confirmedCaptureWedge && otherLivePids.length > 0) {
        return {
          recovered: false,
          detail: `refused to stop daemon (pid ${targetPid}): held by ${otherLivePids.length} other live session(s)`,
        }
      }
      const stopRes = await stopPidWithEscalation(targetPid, {
        selfPid,
        // A call can start while this waits for the exit after SIGTERM.
        mayKill: () => !hasOtherActiveCall(sock, ctx.trigger),
        ...(deps.stopTimeoutMs !== undefined ? { stopTimeoutMs: deps.stopTimeoutMs } : {}),
        ...(deps.killTimeoutMs !== undefined ? { killTimeoutMs: deps.killTimeoutMs } : {}),
        ...(deps.kill !== undefined ? { kill: deps.kill } : {}),
        ...(deps.isPidAlive !== undefined ? { isPidAlive: deps.isPidAlive } : {}),
        ...(deps.wait !== undefined ? { wait: deps.wait } : {}),
        ...(ctx.abort ? { signal: ctx.abort } : {}),
      })
      if (!stopRes.stopped) {
        return { recovered: false, detail: stopRes.reason }
      }
    }

    if (ctx.abort?.aborted) return { recovered: false, detail: "recovery aborted" }
    doSpawn(bin)

    for (let i = 0; i < attempts; i++) {
      if (ctx.abort?.aborted) return { recovered: false, detail: "recovery aborted" }
      try {
        await waitWithAbort(300, deps.wait, ctx.abort)
      } catch {
        return { recovered: false, detail: "recovery aborted" }
      }
      let next: ProbeResult
      try {
        next = await probe()
      } catch {
        if (ctx.abort?.aborted) return { recovered: false, detail: "recovery aborted" }
        continue
      }
      if (next.kind !== "answer") continue
      if (judgePing(next.info, HELPER_PROTOCOL, binary, HELPER_VERSION) === "ok") {
        if (typeof next.info.pid === "number") {
          lastObservedPidBySock.set(sock, next.info.pid)
        }
        resetConsecutiveTimeouts(sock)
        applyLeaseTouch(sock, deps, env)
        return {
          recovered: true,
          detail: `restarted ComputerUseHelper (pid ${next.info.pid ?? "unknown"})`,
        }
      }
    }

    return { recovered: false, detail: "restarted daemon did not answer /ping in time" }
  } catch (e) {
    if (e instanceof LeaseFileError) return { recovered: false, detail: e.message }
    throw e
  } finally {
    release()
  }
}

/**
 * Core-wired tool-layer recovery hook (`ToolRecover`). Invoked by
 * `PluginLoader` when a tool call returns `infraError` or times out.
 */
export async function recover(ctx: ToolRecoveryContext): Promise<ToolRecoveryResult> {
  return recoverWithDeps(ctx, {})
}

export default handler
