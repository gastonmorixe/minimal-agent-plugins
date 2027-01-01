/**
 * `LockStatus` : model-facing CRUD-ish tool for cooperative file locks.
 *
 * Companion to the auto-locking wired into `Edit` / `Write` in `src/tools.ts`.
 * The locks themselves are written + parsed by `src/file-lock.ts`; this
 * handler is a thin facade that exposes inventory, inspection, and clearance
 * operations to the model and (via the CLI) the human.
 *
 * Actions:
 *   - `list`        : every `*.locked` under `path` (default cwd), with holder
 *                     details and an inferred status (see {@link LockStatus}).
 *   - `inspect`     : one lock by file path.
 *   - `clear-stale` : auto-prune locks whose owner is gone: a dead PID on
 *                     this host, or a lock older than `staleAfterMs` whose PID
 *                     is reused or a zombie, whose owner we cannot identify,
 *                     or that is a cut record (its mtime gives the age).
 *                     It reads each lock again just before the removal, and
 *                     keeps a lock that changed.
 *   - `clear`       : force-remove a specific lock. Loud when the lock can be
 *                     in use, so the model can tell the user.
 *
 * Only a regular file that is a lock record in exactly our form, or the cut start
 * of one, is removed. All else that has the lock name can belong to the user and
 * stays: other content, a file that we cannot read, a symlink, a folder, and a
 * special file. An empty file can be both, so only an explicit `clear` removes it.
 *
 * The handler is read-mostly by design: only `clear` and `clear-stale`
 * mutate disk state, and both refuse to operate outside the requested
 * `path` subtree.
 *
 * Result shape: `tool_result` with both `content` (compact text/JSON for
 * the model) and `display` (pretty ANSI for the transcript). The two are
 * always semantically equivalent : the audience differs only in
 * formatting.
 *
 * @module file-lock/handlers/lock_status
 */

import { existsSync, unlinkSync } from "node:fs"
import { hostname } from "node:os"
import { isAbsolute, resolve } from "node:path"

import { parseJsonc } from "@minimal-agent/core/plugin-api/utils/jsonc"

import {
  DEFAULT_STALE_AFTER_MS,
  defaultPidAlive,
  inspectLockFile,
  isStaleLock,
  isUnchanged,
  type ListedLock,
  type LockHolder,
  listLocksUnder,
  lockPathFor,
  readListedLock,
  removeIfUnchanged,
} from "../lib/file-lock.ts"
import type { TUIContext, TUIResult } from "../lib/host-types.ts"
import { slots } from "../lib/style.ts"

const c = slots.styles

// ---------------------------------------------------------------------------
// Input shape
// ---------------------------------------------------------------------------

const VALID_ACTIONS = new Set(["list", "inspect", "clear-stale", "clear"])
const VALID_FORMATS = new Set(["text", "json"])

type Action = "list" | "inspect" | "clear-stale" | "clear"

interface ParsedInput {
  action: Action
  path?: string
  format: "text" | "json"
}

interface Validation {
  ok: boolean
  value?: ParsedInput
  error?: string
}

function validate(raw: Record<string, unknown>): Validation {
  if (typeof raw.action !== "string" || !VALID_ACTIONS.has(raw.action)) {
    return {
      ok: false,
      error: `\`action\` must be one of: ${[...VALID_ACTIONS].join(", ")}`,
    }
  }
  const action = raw.action as Action

  let path: string | undefined
  if (raw.path !== undefined) {
    if (typeof raw.path !== "string" || raw.path.length === 0) {
      return { ok: false, error: "`path` must be a non-empty string" }
    }
    path = raw.path
  }

  // `inspect` and `clear` require an explicit absolute path : without one
  // we can't unambiguously pick "the lock". `list` and `clear-stale` allow
  // omitting it (defaults to cwd).
  if ((action === "inspect" || action === "clear") && (!path || !isAbsolute(path))) {
    return {
      ok: false,
      error: `\`path\` is required for action="${action}" and must be absolute.`,
    }
  }

  let format: "text" | "json" = "text"
  if (raw.format !== undefined) {
    if (typeof raw.format !== "string" || !VALID_FORMATS.has(raw.format)) {
      return { ok: false, error: `\`format\` must be one of: text, json` }
    }
    format = raw.format as "text" | "json"
  }

  return { ok: true, value: { action, path, format } }
}

// ---------------------------------------------------------------------------
// Status inference
// ---------------------------------------------------------------------------

/**
 * Inferred status of a lock, from the stale rules in `lib/file-lock.ts`:
 *
 * - `held`: the owner is alive on this host, or can be.
 * - `cross-host`: held on another host, where we cannot examine the pid.
 * - `in-progress`: an empty file or a cut record, and the file is recent.
 * - `unreadable`: the owner is unknown. The read failed, the file changed during
 *   the read, or the lock name is not a regular file. Never stale.
 * - `stale-pid`: the pid is dead, or the lock is old and the pid is a
 *   different process or a zombie now.
 * - `stale-time`: an owner that we cannot identify, and the lock is old.
 * - `corrupt`: a cut record, and the file is old.
 * - `empty`: an empty file, and the file is old. It can be a file of the user.
 * - `not-a-lock`: the file has other content, or is too large for a lock. It is a
 *   file of the user.
 */
export type LockStatus =
  | "held"
  | "cross-host"
  | "in-progress"
  | "unreadable"
  | "stale-pid"
  | "stale-time"
  | "corrupt"
  | "empty"
  | "not-a-lock"

/** The statuses that `clear-stale` removes. */
const STALE_STATUSES: ReadonlySet<LockStatus> = new Set(["stale-pid", "stale-time", "corrupt"])

export interface AnnotatedLock extends Omit<ListedLock, "state"> {
  status: LockStatus
  ageMs: number | null
  reason?: string
}

/**
 * Annotate a listed lock with its status. A lock with no holder and no `state`
 * (a caller that did not read the file) is `corrupt` with an unknown age.
 */
export function annotate(
  lock: ListedLock,
  ourHost: string,
  staleAfterMs: number,
  pidAlive: (pid: number) => boolean = defaultPidAlive,
  now: () => number = Date.now,
  readStartTime?: (pid: number) => number | null,
  isZombie?: (pid: number) => boolean,
): AnnotatedLock {
  const { state, ...base } = lock
  if (lock.holder !== null) {
    const args = { ourHost, staleAfterMs, pidAlive, now, readStartTime, isZombie }
    return { ...base, ...holderStatus(lock.holder, args) }
  }
  if (state?.kind === "unreadable") {
    const what = state.err
      ? `cannot read the lock file: ${state.err.message}`
      : `a ${state.fileType} has the name of the lock file`
    return { ...base, status: "unreadable", ageMs: null, reason: what }
  }
  if (state?.kind === "changed") {
    const reason = "the lock file changed during the examination"
    return { ...base, status: "unreadable", ageMs: null, reason }
  }
  if (state?.kind === "foreign") {
    const reason = "the file has other content, so it is not a lock of ours"
    return { ...base, status: "not-a-lock", ageMs: null, reason }
  }
  if (state?.kind === "incomplete") {
    // An mtime in the future (clock skew) counts as age 0, so the lock stays.
    const ageMs = Math.max(0, now() - state.mtimeMs)
    const isOld = ageMs > staleAfterMs
    const what = state.text === "" ? "the file is empty" : "no valid record, file is"
    const age = `${what}${state.text === "" ? ", and is" : ""} ${Math.round(ageMs / 1000)}s old`
    if (isOld && state.text === "") {
      const reason = `${age}. It can be a file of the user, and only \`clear\` removes it`
      return { ...base, status: "empty", ageMs, reason }
    }
    return isOld
      ? {
          ...base,
          status: "corrupt",
          ageMs,
          reason: `${age} (>${Math.round(staleAfterMs / 1000)}s)`,
        }
      : { ...base, status: "in-progress", ageMs, reason: `${age}, the owner can still write it` }
  }
  return { ...base, status: "corrupt", ageMs: null, reason: "lock file is unreadable / corrupt" }
}

function holderStatus(
  holder: LockHolder,
  args: Parameters<typeof isStaleLock>[1],
): Pick<AnnotatedLock, "status" | "ageMs" | "reason"> {
  const ageMs = args.now() - holder.acquiredAtMs
  const crossHost = holder.host !== args.ourHost
  const verdict = isStaleLock(holder, args)
  if (verdict.stale) {
    const where = crossHost ? ` on ${holder.host}` : ""
    const status = verdict.cause === "pid" ? "stale-pid" : "stale-time"
    return { status, ageMs, reason: verdict.reason + where }
  }
  if (crossHost) return { status: "cross-host", ageMs, reason: `held on ${holder.host}` }
  return { status: "held", ageMs }
}

// ---------------------------------------------------------------------------
// Action implementations (pure logic with injectable seams; the default
// export wires them through `TUIContext`)
// ---------------------------------------------------------------------------

export interface RunDeps {
  /** Where to look. */
  cwd: string
  /** Our hostname; injectable for tests. */
  hostname: () => string
  /** Stale time threshold in ms. */
  staleAfterMs: number
  /** PID liveness probe; injectable for tests. */
  pidAlive?: (pid: number) => boolean
  /** Time provider; injectable for tests. */
  now?: () => number
  /** Process start time reader (epoch ms); injectable for tests. */
  readStartTime?: (pid: number) => number | null
  /** Test seam: `clear-stale` calls it just before the final check of a lock. */
  beforeRemove?: (lockPath: string) => void
}

export interface RunResult {
  content: string
  display: string
  is_error?: boolean
}

function annotateWith(lock: ListedLock, deps: RunDeps): AnnotatedLock {
  return annotate(
    lock,
    deps.hostname(),
    deps.staleAfterMs,
    deps.pidAlive,
    deps.now,
    deps.readStartTime,
  )
}

/** `list` action: walk the tree under the input path and report every lock. */
export function runList(input: ParsedInput, deps: RunDeps): RunResult {
  const root = input.path ?? deps.cwd
  if (!existsSync(root)) {
    return errorResult(`path does not exist: ${root}`)
  }
  const annotated = listLocksUnder(root).map((l) => annotateWith(l, deps))
  if (input.format === "json") {
    return {
      content: JSON.stringify({ root, count: annotated.length, locks: annotated }, null, 2),
      display: renderListText(root, annotated),
    }
  }
  const text = renderListText(root, annotated)
  return { content: text, display: text }
}

/** `inspect` action: report one lock's holder metadata by file path. */
export function runInspect(input: ParsedInput, deps: RunDeps): RunResult {
  const filePath = input.path
  if (!filePath) return errorResult("`path` required for inspect")
  const lockPath = lockPathFor(filePath)
  const lock = readListedLock(lockPath, filePath)
  if (!lock) {
    const msg = `No lock at ${lockPath}`
    return { content: msg, display: msg }
  }
  const ann = annotateWith(lock, deps)
  if (input.format === "json") {
    return {
      content: JSON.stringify(ann, null, 2),
      display: renderInspectText(ann),
    }
  }
  const text = renderInspectText(ann)
  return { content: text, display: text }
}

/**
 * `clear-stale` action: remove the locks whose status is in
 * {@link STALE_STATUSES}. The final check in `removeIfUnchanged` is not atomic
 * with the unlink: see the comment there.
 */
export function runClearStale(input: ParsedInput, deps: RunDeps): RunResult {
  const root = input.path ?? deps.cwd
  if (!existsSync(root)) return errorResult(`path does not exist: ${root}`)
  const removed: AnnotatedLock[] = []
  const kept: AnnotatedLock[] = []
  for (const lock of listLocksUnder(root)) {
    const a = annotateWith(lock, deps)
    if (!STALE_STATUSES.has(a.status)) {
      kept.push(a)
      continue
    }
    const result = removeIfUnchanged(lock.lockPath, lock.state, deps.beforeRemove)
    if (result.removed) {
      removed.push(a)
      continue
    }
    // The lock changed, or the unlink failed. Report what is there now.
    const current = readListedLock(lock.lockPath, lock.filePath)
    if (!current) continue
    const now = annotateWith(current, deps)
    if (result.err) now.reason = `${now.reason ?? now.status}, unlink failed: ${result.err.message}`
    kept.push(now)
  }
  if (input.format === "json") {
    return {
      content: JSON.stringify(
        {
          root,
          removed: removed.length,
          kept: kept.length,
          removedLocks: removed,
          keptLocks: kept,
        },
        null,
        2,
      ),
      display: renderClearStaleText(root, removed, kept),
    }
  }
  const text = renderClearStaleText(root, removed, kept)
  return { content: text, display: text }
}

/**
 * Why `clear` must keep what has the lock name now, or `null`. Only a regular
 * file whose text shows that it is a lock goes: our code makes nothing else.
 */
function clearRefusal(lockPath: string): string | null {
  const state = inspectLockFile(lockPath)
  const keep = "Nothing was changed. The user must examine it, and move or rename it."
  if (state.kind === "foreign") return `is not a lock of ours: it has other content. ${keep}`
  if (state.kind === "unreadable") {
    if (state.fileType && state.fileType !== "file") {
      return `is a ${state.fileType}, so it is not a lock of ours. ${keep}`
    }
    const code = state.err?.code ?? "unknown error"
    const other =
      code === "EACCES" || code === "EPERM"
        ? " It can be a lock of another user of this computer."
        : ""
    return `cannot be read (${code}).${other} Nothing was changed. The user must examine it first.`
  }
  if (state.kind === "changed") return "changed during the examination. Nothing was changed."
  return null
}

/** `clear` action: force-remove one lock by file path (unsafe escape hatch). */
export function runClear(input: ParsedInput, deps: RunDeps): RunResult {
  const filePath = input.path
  if (!filePath) return errorResult("`path` required for clear")
  const lockPath = lockPathFor(filePath)
  const lock = readListedLock(lockPath, filePath)
  const noLock = `No lock to clear at ${lockPath}`
  if (!lock) return { content: noLock, display: noLock }
  const ann = annotateWith(lock, deps)
  // The start time read in `annotate` can take some time. Do not say "OK" about
  // a lock that a new owner took since then.
  const changed = !isUnchanged(lockPath, lock.state)
  // The last look before the unlink: a user file can also replace a lock.
  const refusal = clearRefusal(lockPath)
  if (refusal) return errorResult(`lock not removed: ${lockPath} ${refusal}`)
  try {
    unlinkSync(lockPath)
  } catch (e) {
    // The owner released the lock during the examination.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { content: noLock, display: noLock }
    const detail = e instanceof Error ? e.message : String(e)
    return errorResult(`lock not removed: ${lockPath}. unlink failed: ${detail}`)
  }
  // Loud diagnostic when the lock can be in use : model should see this in the
  // result so it can flag the action to the user.
  const verdict = changed
    ? "WARNING: the lock changed during the examination, so a new owner can be alive"
    : clearVerdict(ann.status)
  if (input.format === "json") {
    return {
      content: JSON.stringify({ removed: true, verdict, ...ann }, null, 2),
      display: renderClearText(ann, verdict),
    }
  }
  const text = renderClearText(ann, verdict)
  return { content: text, display: text }
}

/** The verdict of `clear`: "OK" only when the removed lock was stale. */
function clearVerdict(status: LockStatus): string {
  switch (status) {
    case "held":
      return "WARNING: holder appears alive"
    case "cross-host":
      return "WARNING: holder is on another host and can be alive"
    case "in-progress":
      return "WARNING: lock had no valid record yet, its owner can be alive"
    case "empty":
      return "WARNING: the file was empty, so it was possibly a file of the user"
    default:
      return "OK"
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function statusBadge(s: LockStatus): string {
  switch (s) {
    case "held":
      return c.red("● held")
    case "in-progress":
      return c.cyan("◌ in progress")
    case "unreadable":
      return c.red("● unreadable")
    case "stale-pid":
      return c.yellow("○ stale (pid)")
    case "stale-time":
      return c.yellow("○ stale (time)")
    case "corrupt":
      return c.yellow("○ corrupt")
    case "empty":
      return c.yellow("○ empty")
    case "not-a-lock":
      return c.cyan("◌ not a lock")
    case "cross-host":
      return c.cyan("◌ cross-host")
  }
  return c.green(s)
}

function formatAge(ms: number | null): string {
  if (ms === null) return "?"
  if (ms < 1000) return `${ms}ms`
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  if (s < 3600) return `${(s / 60).toFixed(1)}min`
  return `${(s / 3600).toFixed(1)}h`
}

function renderListText(root: string, locks: AnnotatedLock[]): string {
  if (locks.length === 0) return c.dim(`No locks under ${root}.`)
  const lines: string[] = []
  lines.push(c.bold(`Locks under ${root}: ${locks.length}`))
  for (const l of locks) {
    lines.push(formatLockLine(l))
  }
  return lines.join("\n")
}

function formatLockLine(l: AnnotatedLock): string {
  const age = formatAge(l.ageMs)
  if (!l.holder) {
    return `  ${statusBadge(l.status)}  ${l.filePath}  ${c.dim(`(${l.reason ?? "?"})`)}`
  }
  const owner = `${l.holder.harness}/${l.holder.tool} pid=${l.holder.pid} sid=${l.holder.sessionId.slice(0, 8)} host=${l.holder.host}`
  const trail = l.reason ? ` ${c.dim(`(${l.reason})`)}` : ""
  return `  ${statusBadge(l.status)}  ${l.filePath}  ${c.dim(`age=${age}`)}  ${c.dim(owner)}${trail}`
}

function renderInspectText(l: AnnotatedLock): string {
  const lines: string[] = []
  lines.push(c.bold(`Lock: ${l.filePath}`))
  lines.push(`  status:    ${statusBadge(l.status)}`)
  if (l.reason) lines.push(`  reason:    ${c.dim(l.reason)}`)
  lines.push(`  lockPath:  ${c.dim(l.lockPath)}`)
  if (l.holder) {
    lines.push(`  holder:`)
    lines.push(`    harness:    ${l.holder.harness}`)
    lines.push(`    sessionId:  ${l.holder.sessionId}`)
    lines.push(`    pid:        ${l.holder.pid}`)
    lines.push(`    host:       ${l.holder.host}`)
    lines.push(`    tool:       ${l.holder.tool}`)
    if (l.holder.callId) lines.push(`    callId:     ${l.holder.callId}`)
    lines.push(`    acquiredAt: ${l.holder.acquiredAt}`)
    if (l.ageMs !== null) lines.push(`    age:        ${formatAge(l.ageMs)}`)
  }
  return lines.join("\n")
}

function renderClearStaleText(
  root: string,
  removed: AnnotatedLock[],
  kept: AnnotatedLock[],
): string {
  const lines: string[] = []
  lines.push(c.bold(`clear-stale under ${root}`))
  lines.push(`  removed: ${removed.length}`)
  for (const r of removed) lines.push(`    ${c.green("✓")} ${r.filePath}  ${c.dim(r.reason ?? "")}`)
  lines.push(`  kept:    ${kept.length}`)
  for (const k of kept) lines.push(`    ${c.dim("·")} ${formatLockLine(k).trimStart()}`)
  return lines.join("\n")
}

function renderClearText(l: AnnotatedLock, verdict: string): string {
  const top =
    verdict === "OK"
      ? c.green(`✓ cleared lock on ${l.filePath}`)
      : c.red(`! cleared lock on ${l.filePath}`)
  const detail = l.reason ?? l.status
  const verdictLine = verdict === "OK" ? c.dim(`(${detail})`) : c.red(verdict)
  return [top, `  ${verdictLine}`].join("\n")
}

function errorResult(msg: string): RunResult {
  return {
    content: `LockStatus error: ${msg}`,
    display: c.red(`LockStatus error: ${msg}`),
    is_error: true,
  }
}

// ---------------------------------------------------------------------------
// Default export : adapter from TUIContext to runX functions
// ---------------------------------------------------------------------------

/**
 * Tool handler for `LockStatus`: parses the action input, runs the matching
 * lock operation against the cwd tree, and renders text or JSON output.
 */
export default async function lockStatusHandler(ctx: TUIContext): Promise<TUIResult> {
  if (ctx.trigger.type !== "tool") {
    return {
      kind: "tool_result",
      content: "LockStatus: unsupported trigger type (expected tool)",
      is_error: true,
    }
  }
  const v = validate(ctx.trigger.input)
  if (!v.ok || !v.value) {
    return {
      kind: "tool_result",
      content: `LockStatus error: ${v.error}`,
      is_error: true,
    }
  }
  const input = v.value
  const deps: RunDeps = {
    cwd: ctx.cwd,
    hostname: () => hostname(),
    staleAfterMs: resolveStaleAfterMs(ctx),
  }

  let r: RunResult
  switch (input.action) {
    case "list":
      r = runList(input, deps)
      break
    case "inspect":
      r = runInspect(input, deps)
      break
    case "clear-stale":
      r = runClearStale(input, deps)
      break
    case "clear":
      r = runClear(input, deps)
      break
    default: {
      // Exhaustiveness : should be unreachable given validate().
      const _never: never = input.action
      void _never
      return {
        kind: "tool_result",
        content: `LockStatus error: unknown action`,
        is_error: true,
      }
    }
  }
  return { kind: "tool_result", content: r.content, display: r.display, is_error: r.is_error }
}

/**
 * Resolve the stale threshold from the same config the auto-locker uses.
 * Read once per call (cheap; the config block is small) so the user can
 * tweak `staleAfterMs` between turns and `LockStatus` reflects it.
 *
 * The mismatch path : handler reads cwd/cwd/.minimal-agent/config.jsonc
 * but `tools.ts` reads $HOME/.minimal-agent/config.jsonc : is impossible
 * because both go through `configPath()` from `src/config.ts` which
 * reads `MINIMAL_AGENT_CONFIG` env first, then `os.homedir()`.
 */
function resolveStaleAfterMs(_ctx: TUIContext): number {
  // Lazy import: keeps the handler file's static dep set tight to
  // file-lock + types. The config helpers are tiny and synchronous.
  try {
    // Use a real require to keep this file ESM-compatible under bun-test.
    const cfg = require("../lib/config-path.ts") as typeof import("../lib/config-path.ts")
    const path = cfg.configPath()
    const fs = require("node:fs") as typeof import("node:fs")
    if (!fs.existsSync(path)) return DEFAULT_STALE_AFTER_MS
    const raw = fs.readFileSync(path, "utf-8")
    const parsed = parseJsonc(raw) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== "object") return DEFAULT_STALE_AFTER_MS
    const plugins = (parsed as Record<string, unknown>).plugins as
      | Record<string, unknown>
      | undefined
    const block = plugins?.["file-lock"] as Record<string, unknown> | undefined
    const v = block?.staleAfterMs
    if (typeof v === "number" && v > 0) return v
    return DEFAULT_STALE_AFTER_MS
  } catch {
    return DEFAULT_STALE_AFTER_MS
  }
}

// Re-export resolve helpers for tests / CLI reuse.
export { resolve as _resolvePath }
