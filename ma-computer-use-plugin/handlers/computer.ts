/**
 * Tool-call handler for `Computer`.
 *
 * Talks to the ComputerUseHelper daemon over its unix domain socket. If the
 * daemon isn't running it auto-spawns the helper binary, then forwards the
 * validated action and shapes the response into a TUIResult. In a compiled
 * CLI, the handler first extracts the embedded helper to
 * `<packageDir>/native/build/ComputerUseHelper` (lib/embedded-helper.ts), so
 * the normal lookup finds it. macOS gives the helper the Accessibility and
 * Screen Recording grants of the terminal app that runs minimal-agent. The
 * helper signature does not change that.
 *
 * Multi-session supervision (Tier B): acquires/refreshes a lease in
 * `<sock>.leases/<pid>` on tool calls and releases it cleanly in `dispose()`.
 * Detects both HTTP 200 `{ code: "capture_timeout" }` responses and socket
 * `HelperTimeoutError` failures, tagging results with `infraError` so core's
 * bounded `recover()` hook can recycle a wedged daemon safely.
 *
 * @module handlers/computer
 */

import { spawn } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs"
import { dirname } from "node:path"

import {
  createSessionLeaseHandle,
  type SessionLeaseHandle,
  type SweepLeasesOptions,
  shouldBootSweep,
  sweepLeases,
} from "@minimal-agent/core/plugin-api/utils/daemon-lease"

import { executeBatch, executeWait } from "../lib/batch.ts"
import {
  ABSENT,
  binaryIdentityOf,
  binaryKeyOf,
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
  readDaemonLockPid,
  type SocketFetch,
  stopPidWithEscalation,
} from "../lib/client.ts"
import { type ExtractResult, extractHelper, isCompiledHost } from "../lib/embedded-helper.ts"
import { isSourceCheckout, missingHelperText, REBUILD_HINT } from "../lib/missing-helper.ts"
import { logPath, socketPath, spawnLockPath, supportDir } from "../lib/paths.ts"
import {
  dim,
  isErrorBody,
  red,
  renderContent,
  screenshotAttachments,
  summarize,
} from "../lib/render.ts"
import { validateToolInput } from "../lib/routes.ts"
import { acquireLockWait, SpawnLockBusyError } from "../lib/spawn-lock.ts"
import type {
  PluginLogger,
  ToolRecoveryContext,
  ToolRecoveryResult,
  TUIContext,
  TUIResult,
} from "../lib/types.ts"

/** Active session leases held by this process, keyed by socket path. */
const sessionLeases = new Map<string, SessionLeaseHandle>()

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

/** Whether the process-exit lease cleanup safety net is currently attached. */
let exitHookAttached = false

/** Sync safety-net cleanup on process exit if `dispose()` was bypassed. */
function onProcessExitReleaseLeases(): void {
  dispose()
}

/** Acquire or refresh this process's session lease for `sock`. */
function touchSessionLease(sock: string): void {
  const existing = sessionLeases.get(sock)
  if (existing) {
    existing.refresh()
    return
  }
  const handle = createSessionLeaseHandle(sock)
  sessionLeases.set(sock, handle)
  if (!exitHookAttached) {
    exitHookAttached = true
    process.on("exit", onProcessExitReleaseLeases)
  }
}

/**
 * Release all session leases held by this process without signaling the shared
 * daemon. Wired into `PluginLoader.dispose()` on shutdown.
 */
export function dispose(): void {
  if (exitHookAttached) {
    exitHookAttached = false
    process.off("exit", onProcessExitReleaseLeases)
  }
  for (const handle of sessionLeases.values()) {
    handle.dispose()
  }
  sessionLeases.clear()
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
  const child = spawn(bin, [], {
    detached: true,
    stdio: logFd === undefined ? "ignore" : ["ignore", logFd, logFd],
    env,
  })
  child.on("error", (err) => {
    log?.warn("spawn", "helper spawn failed", { bin, error: err.message })
  })
  child.unref()
  if (logFd !== undefined) closeSync(logFd)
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
  extract?: (packageDir: string) => ExtractResult
  /**
   * True when the host is a compiled CLI. Then the tool never gives the dev
   * build text (review H2). Default: `isCompiledHost`.
   */
  compiledHost?: () => boolean
  /** Override environment for dynamic path resolution in tests. Default: `process.env`. */
  env?: Record<string, string | undefined>
  /** Override boot-sweep guard for tests. Default: `shouldBootSweep(sock, true)`. */
  canBootSweep?: () => boolean
  /** Override `<sock>.lock` PID reader for tests. Default: `readDaemonLockPid(sock)`. */
  readDaemonPid?: () => number | undefined
  /** Override session lease behavior (`false` disables, object injects hooks). */
  lease?: LeaseHooks | false
  /** Override file reader for screenshot PNG attachments (for tests). */
  readFile?: (path: string) => Uint8Array
  /** Override clock for `wait` tests. */
  now?: () => number
  /** Override sleep for `wait` tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/** Injectable dependencies for {@link recoverWithDeps}. */
export interface RecoverDeps {
  socketFetch?: SocketFetch
  probe?: () => Promise<ProbeResult>
  spawnDaemon?: (bin: string) => void
  extract?: (packageDir: string) => ExtractResult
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

function abortedResult(signal: AbortSignal, sock: string): TUIResult {
  if (isAbortTimeoutError(signal.reason)) {
    recordTimeout(sock)
    return {
      kind: "tool_result",
      content: "Computer: request timed out before the helper answered.",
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

/** Test-injectable inner. */
export async function runWithDeps(ctx: TUIContext, deps: HandlerDeps): Promise<TUIResult> {
  if (ctx.trigger.type !== "tool") {
    return { kind: "tool_result", content: "Computer: wrong trigger type", is_error: true }
  }

  const env = deps.env ?? process.env
  const sock = socketPath(env)
  const daemonLog = logPath(env)
  const lockFile = spawnLockPath(env)

  if (ctx.abort?.aborted) {
    return abortedResult(ctx.abort, sock)
  }

  const v = validateToolInput(ctx.trigger.input, { cwd: ctx.cwd })
  if (!v.ok) {
    return {
      kind: "tool_result",
      content: `Computer: ${v.error}`,
      is_error: true,
      displayHeader: red("invalid input"),
      display: dim(v.error),
    }
  }

  const socketFetch = deps.socketFetch ?? makeBunSocketFetch(sock)
  const ensure = deps.ensure ?? ensureDaemon
  const doSpawn = deps.spawnDaemon ?? ((bin: string) => spawnDaemon(bin, env, ctx.log))
  const extract = deps.extract ?? extractHelper

  // A compiled CLI keeps the helper in its embedded table. Write it to disk
  // before the lookup. A dev checkout and a build with no helper write nothing.
  // The extract runs in this process and writes nothing to the helper log
  // (review L5), so the error has no log hint.
  const got = extract(ctx.packageDir)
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

  // If the helper is missing, give a precise instruction instead of a generic
  // "unreachable" (auto-spawn would silently fail). This check comes BEFORE
  // ensure, so a missing helper never kills the helper on the socket (H3).
  const bin = got.path
  if (!deps.socketFetch && !existsSync(bin)) {
    return {
      kind: "tool_result",
      content: missingHelperText(bin, source),
      is_error: true,
      displayHeader: red(source ? "helper not built" : "helper not included"),
    }
  }

  let observedFromProbe = false
  const up = await ensure({
    sock,
    lockPath: lockFile,
    probe: async () => {
      const p = await probePing(socketFetch, PING_TIMEOUT_MS, ctx.abort)
      if (p.kind === "answer" && typeof p.info.pid === "number") {
        observedFromProbe = true
        lastObservedPidBySock.set(sock, p.info.pid)
      }
      return p
    },
    spawn: () => doSpawn(bin),
    logPath: daemonLog,
    binary: binaryIdentityOf(bin),
    binaryKey: binaryKeyOf(bin),
    oldBinaryHint: source ? REBUILD_HINT : RELEASE_HINT,
    ...(ctx.abort ? { signal: ctx.abort } : {}),
    canBootSweep: deps.canBootSweep ?? (() => shouldBootSweep(sock, true)),
    readDaemonPid: deps.readDaemonPid ?? (() => readDaemonLockPid(sock)),
  })

  if (!up.ok) {
    if (ctx.abort?.aborted) {
      return abortedResult(ctx.abort, sock)
    }
    const infraError =
      up.header === "helper busy"
        ? "helper_timeout"
        : up.header === "daemon unreachable"
          ? "daemon_unreachable"
          : undefined
    return {
      kind: "tool_result",
      content: `Computer: ${up.error}`,
      is_error: true,
      ...(infraError !== undefined ? { infraError } : {}),
      displayHeader: red(up.header),
    }
  }

  if (!observedFromProbe) {
    const lockPid = (deps.readDaemonPid ?? (() => readDaemonLockPid(sock)))()
    if (lockPid !== undefined) lastObservedPidBySock.set(sock, lockPid)
  }

  applyLeaseTouch(sock, deps, env)

  if (v.route === "wait" || v.route === "batch") {
    const orchestratorDeps = {
      socketFetch,
      paths: { cwd: ctx.cwd },
      ...(ctx.abort ? { signal: ctx.abort } : {}),
      ...(deps.readFile ? { readFile: deps.readFile } : {}),
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    }
    try {
      if (v.route === "wait") {
        const w = await executeWait(v.body, orchestratorDeps)
        if (w.kind === "aborted") {
          return ctx.abort
            ? abortedResult(ctx.abort, sock)
            : {
                kind: "tool_result",
                content: "Computer: canceled",
                is_error: true,
                displayHeader: red("canceled"),
              }
        }
        if (!w.isError) resetConsecutiveTimeouts(sock)
        return {
          kind: "tool_result",
          content: renderContent(w.body),
          is_error: w.isError,
          displayHeader: w.isError ? red("wait") : dim("wait"),
          displayFooter: dim(summarize("wait", w.body)),
        }
      }
      const b = await executeBatch(v.body, orchestratorDeps)
      if (b.kind === "aborted") {
        return ctx.abort
          ? abortedResult(ctx.abort, sock)
          : {
              kind: "tool_result",
              content: "Computer: canceled",
              is_error: true,
              displayHeader: red("canceled"),
            }
      }
      if (b.kind === "capture_timeout") {
        const count = recordTimeout(sock)
        return {
          kind: "tool_result",
          content: renderContent(b.body),
          is_error: true,
          infraError: "capture_timeout",
          displayHeader: red("batch"),
          displayFooter: dim(
            count > 1
              ? `${summarize(b.route, b.body)} (timeout #${count})`
              : summarize(b.route, b.body),
          ),
        }
      }
      if (!b.isError) resetConsecutiveTimeouts(sock)
      return {
        kind: "tool_result",
        content: renderContent(b.body),
        is_error: b.isError,
        ...(b.attachments.length > 0 ? { attachments: b.attachments } : {}),
        displayHeader: b.isError ? red("batch") : dim("batch"),
        displayFooter: dim(summarize("batch", b.body)),
      }
    } catch (e) {
      if (ctx.abort?.aborted) {
        return abortedResult(ctx.abort, sock)
      }
      if (e instanceof HelperTimeoutError) {
        const count = recordTimeout(sock)
        return {
          kind: "tool_result",
          content: `Computer: ${e.message}`,
          is_error: true,
          infraError: "helper_timeout",
          displayHeader: red("helper timeout"),
          ...(count > 1 ? { displayFooter: dim(`consecutive timeouts: ${count}`) } : {}),
        }
      }
      return {
        kind: "tool_result",
        content: `Computer: request failed: ${e instanceof Error ? e.message : String(e)}`,
        is_error: true,
        displayHeader: red("request failed"),
      }
    }
  }

  let res: { status: number; body: unknown }
  try {
    res = await socketFetch(v.route, v.body, ctx.abort ? { signal: ctx.abort } : undefined)
  } catch (e) {
    if (ctx.abort?.aborted) {
      return abortedResult(ctx.abort, sock)
    }
    if (e instanceof HelperTimeoutError) {
      const count = recordTimeout(sock)
      return {
        kind: "tool_result",
        content: `Computer: ${e.message}`,
        is_error: true,
        infraError: "helper_timeout",
        displayHeader: red("helper timeout"),
        ...(count > 1 ? { displayFooter: dim(`consecutive timeouts: ${count}`) } : {}),
      }
    }
    return {
      kind: "tool_result",
      content: `Computer: request failed: ${e instanceof Error ? e.message : String(e)}`,
      is_error: true,
      displayHeader: red("request failed"),
    }
  }

  if (isCaptureTimeoutBody(res.body)) {
    const count = recordTimeout(sock)
    return {
      kind: "tool_result",
      content: renderContent(res.body),
      is_error: true,
      infraError: "capture_timeout",
      displayHeader: red(v.route),
      displayFooter: dim(
        count > 1
          ? `${summarize(v.route, res.body)} (timeout #${count})`
          : summarize(v.route, res.body),
      ),
    }
  }

  const isErr = isErrorBody(res.status, res.body)
  if (!isErr) {
    resetConsecutiveTimeouts(sock)
  }
  const attachments =
    !isErr && v.route === "screenshot" ? screenshotAttachments(res.body, deps.readFile) : []
  return {
    kind: "tool_result",
    content: renderContent(res.body),
    is_error: isErr,
    ...(attachments.length > 0 ? { attachments } : {}),
    displayHeader: isErr ? red(v.route) : dim(v.route),
    displayFooter: dim(summarize(v.route, res.body)),
  }
}

/** Abort-aware sleep used while polling a restarted daemon in {@link recoverWithDeps}. */
function sleepRecover(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("aborted"))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error("aborted"))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * Test-injectable recovery implementation for {@link recover}.
 *
 * Acquires `<sock>.spawn.lock`, stops a wedged daemon cleanly (`SIGTERM`, wait,
 * then `SIGKILL`) while respecting multi-session leases, respawns a fresh
 * daemon, and verifies `/ping`.
 */
export async function recoverWithDeps(
  ctx: ToolRecoveryContext,
  deps: RecoverDeps = {},
): Promise<ToolRecoveryResult> {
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
  const got = extract(ctx.packageDir)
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
          current.info.pid !== failedPid) ||
        (current.info.consecutiveTimeouts === 0 &&
          (failedPid === undefined || current.info.pid !== failedPid)))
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

    if (targetPid !== undefined) {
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
        if (deps.wait) {
          await deps.wait(300)
        } else {
          await sleepRecover(300, ctx.abort)
        }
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
