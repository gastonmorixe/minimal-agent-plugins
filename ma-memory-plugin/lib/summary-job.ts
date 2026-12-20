/**
 * Background summary job (SPEC 5.1 items 4 to 8, 5.4, 5.5).
 *
 * The job writes `memory.summary.md` for one scope. It runs only for a
 * strategy chain that is not `off`. It tries each slug in order and stops
 * at the first slug that writes. It implements `side-call`, `cold-fork`
 * (`cold-fork.ts`) and `inline-turn` (`inline-turn.ts`). A `busy` fork
 * stops the whole run. An `inline-turn` arm queues an inject and also stops
 * the run: the result comes later, at the turn end (reason `pending`).
 *
 * Invariants:
 *   1. The input is always the full `memory.md`, never an old summary.
 *   2. One lock file per scope (`memory.summary.md.lock`, exclusive create).
 *   3. The write is atomic (tmp file, then rename).
 *   4. {@link runSummaryJob} never throws.
 *   5. After a failed paid call, the scope waits until `memory.md` changes
 *      or {@link FAILED_SEND_BACKOFF_MS} passes.
 *
 * Hook contexts have no `ctx.prompts`. So the prompt renderer comes from
 * another handler of this plugin through {@link setSummaryRenderer}. Module
 * handlers of one plugin share one module instance (the loader imports each
 * handler by its absolute path, and the ES module cache keys by path).
 *
 * @module memory/lib/summary-job
 */

import { createHash } from "node:crypto"
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs"

import { resetColdForkState, runColdFork } from "./cold-fork.ts"
import type { PluginHost, PluginLogger, PromptInjectPayload, TargetSnapshot } from "./host-types.ts"
import {
  armInline,
  emitInlineRow,
  getPendingInline,
  INLINE_INJECT_SOURCE,
  INLINE_INJECT_TEXT,
  INLINE_MAX_CHARS,
  noteSession,
  resetInlineState,
  takeSlugFailed,
} from "./inline-turn.ts"
import {
  type MemorySummaryParams,
  readStrategyEnv,
  resolveStrategyChain,
  type SummaryStrategySlug,
} from "./memory-config.ts"
import { parseFile } from "./parse.ts"
import {
  type RenderFn,
  type RequestFn,
  SummarizeError,
  type SummarizeResult,
  summarize,
} from "./summarize.ts"
import {
  atomicWrite,
  clearAllDirty,
  clearDirty,
  entryBodyHash8,
  formatSummaryHeader,
  summaryPathFor,
} from "./summary-refresh.ts"
import { inlineStartedRow } from "./summary-rows.ts"

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Max estimated tokens (input plus output) of one parent-target run. */
export const PER_RUN_TOKEN_CAP = 120_000

/** A lock older than this is stale, in ms (10 min). */
export const LOCK_STALE_MS = 10 * 60 * 1000

/** Wait after a failed paid call, in ms (30 min). A new `memory.md` ends it at once. */
export const FAILED_SEND_BACKOFF_MS = 30 * 60 * 1000

/** Ceiling value that bypasses the side-call price check for one request. */
const BYPASS_CEILING = 1_000_000_000

/** Output budget added to the input estimate for the token cap. */
const OUTPUT_TOKEN_BUDGET = 8192

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Options of {@link runSummaryJob}. */
export interface SummaryJobOpts {
  /** Scope of the memory file. */
  scope: "global" | "project"
  /** Absolute path of the source `memory.md`. */
  memoryPath: string
  /** Session cwd (dirty marker key). */
  cwd: string
  /** Session id (dirty marker key and lock body). */
  sid?: string
  /** Resolved summary params (`cfg.summary`). */
  cfg: MemorySummaryParams
  /** Env for the strategy override. `process.env` is the fallback. */
  env?: Readonly<Record<string, string | undefined>>
  /** Capability host (`ctx.host`): `llm.request` and `models`. */
  host?: PluginHost
  /** Live session provider id (`ctx.run.providerId`). */
  providerId?: string
  /**
   * Parent target: the fallback model when no utility model exists. The job
   * uses it only when `models.findForProvider` confirms that the live
   * provider serves it.
   */
  parent?: { model: string }
  /** Live target (`ctx.run.target`): the header fallback of `cold-fork`. Never the boot model. */
  target?: TargetSnapshot
  /** Bus emit (`ctx.emit`) for the TUI rows and the `inline-turn` inject. */
  emit?: (channel: string, payload?: unknown) => void
  /** Run mode (`ctx.run.mode`). `inline-turn` runs only in `repl`: only the REPL reads `prompt.inject`. */
  runMode?: string
  /** Logger for the once-only warnings. */
  log: Pick<PluginLogger, "warn">
  /** Abort signal of the job. */
  abortSignal?: AbortSignal
  /** Prompt renderer override. Defaults to the module renderer. */
  render?: RenderFn
  /** Clock in ms. For tests. */
  now?: () => number
  /** Liveness check of a pid. For tests. */
  pidAlive?: (pid: number) => boolean
}

/** Result of {@link runSummaryJob}. */
export interface SummaryJobResult {
  /** True when a summary file was written. */
  wrote: boolean
  /** True when the job did not write. */
  skipped?: boolean
  /** Slug that wrote, or the last slug that was tried. */
  strategy?: SummaryStrategySlug
  /** Why the job skipped. */
  reason?: string
}

/** Body of a lock file. */
interface LockBody {
  pid: number
  sid: string
  startedAt: string
}

/** Proof of lock ownership, given by {@link acquireLock}. */
export interface LockHandle {
  /** Path of the lock file. */
  path: string
  /** Exact body this job wrote. */
  body: string
}

/** Options of {@link acquireLock}. */
export interface AcquireLockOpts {
  /** Session id for the lock body. */
  sid?: string
  /** Clock in ms. */
  now?: () => number
  /** Liveness check of a pid. */
  pidAlive?: (pid: number) => boolean
}

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let summaryRenderer: RenderFn | null = null
const warned = new Set<string>()
const saveCounts = new Map<string, number>()
const timers = new Map<string, ReturnType<typeof setTimeout>>()
/** Last failed paid call per `memory.md` path: source sha256 and time. */
const failedSends = new Map<string, { sha256: string; at: number }>()

/**
 * Keep the prompt renderer of this plugin for the background job. A
 * handler with `ctx.prompts` (the load fragment, a TUI handler) calls it.
 */
export function setSummaryRenderer(render: RenderFn): void {
  summaryRenderer = render
}

/** Reset all module state: renderer, warnings, save counts, timers, dirty markers. For tests. */
export function resetSummaryJobState(): void {
  summaryRenderer = null
  warned.clear()
  saveCounts.clear()
  failedSends.clear()
  resetColdForkState()
  resetInlineState()
  cancelAllSummaryJobs()
  clearAllDirty()
}

/**
 * Clear the dirty marker, the save count and the backoff of a scope after a
 * write. The `inline-turn` capture calls it after its own write.
 */
export function noteSummaryWritten(s: {
  scope: "global" | "project"
  memoryPath: string
  cwd: string
  sid?: string
}): void {
  clearDirty({ scope: s.scope, cwd: s.cwd })
  if (s.sid) clearDirty({ scope: s.scope, cwd: s.cwd, sid: s.sid })
  saveCounts.delete(s.memoryPath)
  failedSends.delete(s.memoryPath)
}

/**
 * Note a failed paid call for the scope of `memoryPath`: the scope waits
 * until `memory.md` changes or {@link FAILED_SEND_BACKOFF_MS} passes. A failed
 * `inline-turn` request calls it when the inject turn started.
 */
export function noteSummarySendFailed(memoryPath: string, sourceSha256: string, now: number): void {
  failedSends.set(memoryPath, { sha256: sourceSha256, at: now })
}

/** Log a warning one time for each id in this process. Never throws. */
export function warnSummaryOnce(
  log: Pick<PluginLogger, "warn">,
  id: string,
  message: string,
): void {
  warnOnce(log, id, message)
}

/** Warn one time that no slug of the chain could run. Never throws. */
export function warnSummaryNoSlug(log: Pick<PluginLogger, "warn">): void {
  warnOnce(log, "memory.summary_no_slug", "no summary strategy of the chain could run")
}

function warnOnce(log: Pick<PluginLogger, "warn">, id: string, message: string): void {
  if (warned.has(id)) return
  warned.add(id)
  try {
    log.warn(id, message)
  } catch {
    // A logger failure must not stop the job.
  }
}

// ---------------------------------------------------------------------------
// Save count
// ---------------------------------------------------------------------------

/** Count one persistent save to `memoryPath` since the last summary. */
export function noteSave(memoryPath: string): void {
  saveCounts.set(memoryPath, (saveCounts.get(memoryPath) ?? 0) + 1)
}

/** Saves to `memoryPath` since the last summary. */
export function getSaveCount(memoryPath: string): number {
  return saveCounts.get(memoryPath) ?? 0
}

// ---------------------------------------------------------------------------
// Timers
// ---------------------------------------------------------------------------

/**
 * Run `fn` after `delayMs`. A new call with the same key cancels the old
 * timer. Timers are unref'd, so they never keep the process alive.
 */
export function scheduleSummaryJob(key: string, delayMs: number, fn: () => unknown): void {
  const old = timers.get(key)
  if (old !== undefined) clearTimeout(old)
  const t = setTimeout(() => {
    timers.delete(key)
    try {
      const r = fn()
      if (r instanceof Promise) r.catch(() => {})
    } catch {
      // The scheduled function owns its errors.
    }
  }, delayMs)
  ;(t as { unref?: () => void }).unref?.()
  timers.set(key, t)
}

/** Cancel the timer of `key`, if one is scheduled. */
export function cancelSummaryJob(key: string): void {
  const t = timers.get(key)
  if (t === undefined) return
  clearTimeout(t)
  timers.delete(key)
}

/** Cancel every scheduled summary timer. */
export function cancelAllSummaryJobs(): void {
  for (const t of timers.values()) clearTimeout(t)
  timers.clear()
}

/** Number of scheduled summary timers. For tests and diagnostics. */
export function scheduledSummaryJobCount(): number {
  return timers.size
}

// ---------------------------------------------------------------------------
// Lock
// ---------------------------------------------------------------------------

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as { code?: string }).code !== "ESRCH"
  }
}

function tryCreate(path: string, body: string): boolean {
  let fd: number
  try {
    fd = openSync(path, "wx")
  } catch {
    return false
  }
  try {
    writeSync(fd, body)
  } finally {
    closeSync(fd)
  }
  return true
}

function readLock(path: string): string | null {
  try {
    return readFileSync(path, "utf-8")
  } catch {
    return null
  }
}

function isStale(
  path: string,
  body: string,
  now: number,
  pidAlive: (pid: number) => boolean,
): boolean {
  let parsed: Partial<LockBody> | null = null
  try {
    parsed = JSON.parse(body) as Partial<LockBody>
  } catch {
    parsed = null
  }
  if (parsed && typeof parsed.pid === "number" && typeof parsed.startedAt === "string") {
    const started = Date.parse(parsed.startedAt)
    if (!Number.isFinite(started) || now - started > LOCK_STALE_MS) return true
    return !pidAlive(parsed.pid)
  }
  // Unreadable body: the writer can be mid-write. Use the file age.
  try {
    return now - statSync(path).mtimeMs > LOCK_STALE_MS
  } catch {
    return true
  }
}

/**
 * Take the lock at `path` with an exclusive create. A stale lock (older
 * than {@link LOCK_STALE_MS}, or with a dead pid) is removed and the
 * create is tried once more. Returns null when another job holds it.
 *
 * Takeover race: two jobs can judge the same lock stale. The first one
 * removes it and writes its own lock. So the job reads the body again
 * before the unlink, and unlinks only when the body is still the stale
 * body. A small window stays between that read and the unlink, because
 * the file system has no compare-and-delete.
 */
export function acquireLock(path: string, opts: AcquireLockOpts = {}): LockHandle | null {
  const now = opts.now ?? Date.now
  const pidAlive = opts.pidAlive ?? defaultPidAlive
  const body = JSON.stringify({
    pid: process.pid,
    sid: opts.sid ?? "",
    startedAt: new Date(now()).toISOString(),
  } satisfies LockBody)
  if (tryCreate(path, body)) return { path, body }
  const seen = readLock(path)
  if (seen !== null) {
    if (!isStale(path, seen, now(), pidAlive)) return null
    // Another job took the lock over after the check: keep its lock.
    if (readLock(path) !== seen) return null
    try {
      unlinkSync(path)
    } catch {
      // Another job removed it first. The create below decides.
    }
  }
  return tryCreate(path, body) ? { path, body } : null
}

/** Remove the lock only when its body is still the body this job wrote. */
export function releaseLock(handle: LockHandle): void {
  try {
    if (readFileSync(handle.path, "utf-8") !== handle.body) return
    unlinkSync(handle.path)
  } catch {
    // Already gone.
  }
}

// ---------------------------------------------------------------------------
// Side call (strategy C)
// ---------------------------------------------------------------------------

/** Resolved side-call target. */
interface SideTarget {
  model: string
  thinking?: "off"
  maxUsdPerMTokIn: number
  maxUsdPerMTokOut: number
  parent: boolean
  allowOtherProvider?: boolean
}

/** True when the live provider serves `model` (`models.findForProvider`). */
function servedByLiveProvider(opts: SummaryJobOpts, model: string): boolean {
  const { providerId } = opts
  const find = opts.host?.models?.findForProvider
  if (!providerId || !find) return false
  try {
    return find.call(opts.host?.models, model, providerId) !== undefined
  } catch {
    return false
  }
}

function resolveSideTarget(opts: SummaryJobOpts): SideTarget | null {
  const { cfg, providerId } = opts
  const ceilings = { maxUsdPerMTokIn: cfg.maxUsdPerMTokIn, maxUsdPerMTokOut: cfg.maxUsdPerMTokOut }
  if (cfg.model) {
    if (servedByLiveProvider(opts, cfg.model)) {
      return { model: cfg.model, ...ceilings, parent: false }
    }
    warnOnce(
      opts.log,
      "memory.summary_model_other_provider",
      `summary model ${cfg.model} is not a model of the live provider: the side call allows another provider`,
    )
    return { model: cfg.model, ...ceilings, parent: false, allowOtherProvider: true }
  }
  let rec: ReturnType<NonNullable<NonNullable<PluginHost["models"]>["utilityFor"]>>
  try {
    rec = opts.host?.models?.utilityFor?.(providerId)
  } catch {
    rec = undefined
  }
  if (rec?.modelId && (!providerId || rec.providerId === providerId)) {
    return {
      model: rec.modelId,
      ...(rec.thinkingOff ? { thinking: "off" as const } : {}),
      ...ceilings,
      parent: false,
    }
  }
  if (opts.parent?.model) {
    // `ctx.agent.model` is the boot model. Use it only for the live provider.
    if (!servedByLiveProvider(opts, opts.parent.model)) {
      warnOnce(
        opts.log,
        "memory.summary_parent_other_provider",
        `parent model ${opts.parent.model} is not a model of the live provider: no fallback model`,
      )
      return null
    }
    return {
      model: opts.parent.model,
      maxUsdPerMTokIn: BYPASS_CEILING,
      maxUsdPerMTokOut: BYPASS_CEILING,
      parent: true,
    }
  }
  return null
}

/** Outcome of one slug: wrote, or the reason it did not. */
type SlugOutcome = { wrote: true } | { wrote: false; reason: string; sent?: boolean }

interface SourceSnapshot {
  buf: Buffer
  text: string
  sha256: string
}

async function runSideCall(
  opts: SummaryJobOpts,
  src: SourceSnapshot,
  render: RenderFn,
): Promise<SlugOutcome> {
  const request = opts.host?.llm?.request
  if (!request) {
    warnOnce(
      opts.log,
      "memory.summary_no_request",
      "side-call cannot run: the host gives no llm.request (capability llm:complete)",
    )
    return { wrote: false, reason: "no-request" }
  }
  const requestFn: RequestFn = (req) => request.call(opts.host?.llm, req)
  const target = resolveSideTarget(opts)
  if (!target) {
    warnOnce(opts.log, "memory.summary_no_model", "side-call cannot run: no summary model resolved")
    return { wrote: false, reason: "no-model" }
  }
  if (target.parent) {
    const estimate = Math.ceil(src.buf.length / 4) + OUTPUT_TOKEN_BUDGET
    if (estimate > PER_RUN_TOKEN_CAP) {
      warnOnce(
        opts.log,
        "memory.summary_token_cap",
        `side-call skipped: about ${estimate} tokens is over the per-run cap of ${PER_RUN_TOKEN_CAP}`,
      )
      return { wrote: false, reason: "token-cap" }
    }
  }
  let res: SummarizeResult
  try {
    res = await summarize(
      src.text,
      {
        model: target.model,
        scope: opts.scope,
        ...(target.thinking ? { thinking: target.thinking } : {}),
        maxUsdPerMTokIn: target.maxUsdPerMTokIn,
        maxUsdPerMTokOut: target.maxUsdPerMTokOut,
        ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
        ...(target.allowOtherProvider ? { allowOtherProvider: true } : {}),
      },
      { requestFn, render },
    )
  } catch (e) {
    const kind = e instanceof SummarizeError ? e.kind : "send-failed"
    const sent = e instanceof SummarizeError && e.sent
    const msg = e instanceof Error ? e.message : String(e)
    warnOnce(opts.log, `memory.summary_failed:${kind}`, `side-call failed (${kind}): ${msg}`)
    return { wrote: false, reason: kind, sent }
  }

  // The model that wrote the summary, from the side call result.
  const model = `${res.provider || opts.providerId || "unknown"}/${res.model || target.model}`
  writeSummary(opts, src, "side-call", model, res.text)
  return { wrote: true }
}

// ---------------------------------------------------------------------------
// Cold fork (strategy B)
// ---------------------------------------------------------------------------

function writeSummary(
  opts: SummaryJobOpts,
  src: SourceSnapshot,
  strategy: SummaryStrategySlug,
  model: string,
  body: string,
): void {
  const entries: Record<string, string> = {}
  for (const b of parseFile(src.text)) {
    if (!(b.id in entries)) entries[b.id] = entryBodyHash8(b.body)
  }
  const now = opts.now ?? Date.now
  const header = formatSummaryHeader({
    sourceSha256: src.sha256,
    entries,
    strategy,
    model,
    generatedAt: new Date(now()).toISOString(),
  })
  atomicWrite(summaryPathFor(opts.memoryPath), `${header}${body}\n`)
}

function runForkSlug(
  opts: SummaryJobOpts,
  src: SourceSnapshot,
  render: RenderFn,
  entryCount: number,
  next: SummaryStrategySlug | undefined,
): ReturnType<typeof runColdFork> {
  return runColdFork({
    scope: opts.scope,
    ...(opts.sid ? { sid: opts.sid } : {}),
    cfg: opts.cfg,
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.host?.llmFork ? { fork: opts.host.llmFork } : {}),
    ...(opts.target ? { target: opts.target } : {}),
    ...(opts.providerId ? { providerId: opts.providerId } : {}),
    ...(opts.emit ? { emit: opts.emit } : {}),
    ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
    sourceText: src.text,
    sourceBytes: src.buf.length,
    entryCount,
    ...(next ? { next } : {}),
    render,
    now: opts.now ?? Date.now,
    warnOnce: (id, message) => warnOnce(opts.log, id, message),
    write: (model, body) => writeSummary(opts, src, "cold-fork", model, body),
  })
}

// ---------------------------------------------------------------------------
// Inline turn (strategy A)
// ---------------------------------------------------------------------------

/**
 * Arm strategy A for one scope: keep the request, queue the inject and emit
 * the started row. Returns null when the inject is queued, else the reason
 * to go to the next slug. A `memory.md` above {@link INLINE_MAX_CHARS} gives
 * `too-large`. The lock is not held across turns: the capture takes it at
 * write time. A failure after the inject turn started sets the failed-send
 * backoff.
 */
function armInlineSlug(
  opts: SummaryJobOpts,
  src: SourceSnapshot,
  render: RenderFn,
  entryCount: number,
  next: SummaryStrategySlug | undefined,
): string | null {
  const emit = opts.emit
  if (opts.runMode !== "repl" || !emit || !opts.sid) return "no-repl"
  if (src.text.length > INLINE_MAX_CHARS) return "too-large"
  if (takeSlugFailed(opts.memoryPath, "inline-turn")) return "failed-last"
  const now = opts.now ?? Date.now
  const p = armInline({
    sid: opts.sid,
    scope: opts.scope,
    memoryPath: opts.memoryPath,
    cwd: opts.cwd,
    sourceSha256: src.sha256,
    sourceText: src.text,
    ...(opts.target ? { target: opts.target } : {}),
    ...(opts.providerId ? { providerId: opts.providerId } : {}),
    emit,
    ...(next ? { nextSlug: next } : {}),
    showRows: opts.cfg.showRows,
    render,
    onPaidFail: () => noteSummarySendFailed(opts.memoryPath, src.sha256, now()),
  })
  const inject: PromptInjectPayload = {
    text: INLINE_INJECT_TEXT,
    source: INLINE_INJECT_SOURCE,
    ownTurn: true,
  }
  emit("prompt.inject", inject)
  emitInlineRow(p, inlineStartedRow(opts.scope, entryCount, src.buf.length))
  return null
}

// ---------------------------------------------------------------------------
// Job
// ---------------------------------------------------------------------------

function readSource(path: string): SourceSnapshot | null {
  try {
    const buf = readFileSync(path)
    const sha256 = createHash("sha256").update(buf).digest("hex")
    return { buf, text: buf.toString("utf-8"), sha256 }
  } catch {
    return null
  }
}

function skip(reason: string, strategy?: SummaryStrategySlug): SummaryJobResult {
  return { wrote: false, skipped: true, reason, ...(strategy ? { strategy } : {}) }
}

/**
 * Run the summary job for one scope. Never throws.
 *
 * Order: resolve the chain (off: no LLM call), read `memory.md` and check
 * the thresholds, check the renderer, take the lock, then try each slug.
 * On a write, clear the dirty marker and the save count of the scope.
 */
export async function runSummaryJob(opts: SummaryJobOpts): Promise<SummaryJobResult> {
  try {
    const parsed = resolveStrategyChain(opts.cfg.strategy, readStrategyEnv(opts.env))
    if (parsed.unknown !== null) {
      warnOnce(
        opts.log,
        "memory.summary_strategy_unknown",
        `unknown summary strategy "${parsed.unknown}": summary generation is off`,
      )
    }
    if (parsed.off) return skip("off")

    // A pending inline request blocks a new regen. One request per session,
    // so it blocks the other scope too: it runs at the next idle.
    noteSession(opts.sid)
    if (opts.sid && getPendingInline(opts.sid)) return skip("pending", "inline-turn")

    const src = readSource(opts.memoryPath)
    if (!src || src.text.trim().length === 0) return skip("no-memory")
    const bullets = parseFile(src.text)
    if (bullets.length < opts.cfg.minBullets || src.text.length < opts.cfg.minBytes) {
      return skip("below-threshold")
    }

    // Backoff after a failed paid call: wait for a new source or the delay.
    const now = opts.now ?? Date.now
    const failed = failedSends.get(opts.memoryPath)
    if (failed) {
      const fresh = failed.sha256 === src.sha256 && now() - failed.at < FAILED_SEND_BACKOFF_MS
      if (fresh) return skip("backoff")
      failedSends.delete(opts.memoryPath)
    }

    const render = opts.render ?? summaryRenderer
    if (!render) {
      warnOnce(
        opts.log,
        "memory.summary_no_renderer",
        "summary job cannot run: no prompt renderer (the load fragment did not run with ctx.prompts)",
      )
      return skip("no-renderer")
    }

    // Sync up to here: a second job in this process sees the lock.
    const lock = acquireLock(`${summaryPathFor(opts.memoryPath)}.lock`, {
      ...(opts.sid ? { sid: opts.sid } : {}),
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.pidAlive ? { pidAlive: opts.pidAlive } : {}),
    })
    if (!lock) return skip("locked")

    try {
      let last: { slug: SummaryStrategySlug; reason: string } | null = null
      for (const [i, slug] of parsed.chain.entries()) {
        if (opts.abortSignal?.aborted) return skip("aborted", slug)
        if (slug === "inline-turn") {
          const out = armInlineSlug(opts, src, render, bullets.length, parsed.chain[i + 1])
          // The inject is queued: the turn end gives the result. Stop the run.
          if (out === null) return skip("pending", slug)
          last = { slug, reason: out }
          continue
        }
        const out =
          slug === "cold-fork"
            ? await runForkSlug(opts, src, render, bullets.length, parsed.chain[i + 1])
            : await runSideCall(opts, src, render)
        // `busy`: a fork of this session runs. Keep the dirty mark, stop the run.
        if (!out.wrote && "stop" in out && out.stop) return skip(out.reason, slug)
        if (out.wrote) {
          noteSummaryWritten(opts)
          return { wrote: true, strategy: slug }
        }
        if (out.sent) noteSummarySendFailed(opts.memoryPath, src.sha256, now())
        last = { slug, reason: out.reason }
      }
      if (parsed.chain.length > 1) warnSummaryNoSlug(opts.log)
      return skip(last?.reason ?? "no-slug", last?.slug)
    } finally {
      releaseLock(lock)
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    warnOnce(opts.log, "memory.summary_error", `summary job failed: ${msg}`)
    return skip("error")
  }
}
