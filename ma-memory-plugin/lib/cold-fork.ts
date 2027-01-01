/**
 * Strategy B (`cold-fork`) of the background summary job (SPEC 5.3, fork
 * API contract sections 1 and 2).
 *
 * The job asks the core to replay the last live request of the session
 * with one summary instruction after it (`ctx.host.llmFork.forkLive`). The
 * replay reads the provider cache of the live prefix, so the call is cheap.
 *
 * Rules:
 *   1. Call each fork method on the host object (`fork.forkLive(req)`). The
 *      core provider uses `this`. A detached call fails.
 *   2. A kind that sent nothing goes to the next slug and does not count for
 *      the day cap. `busy` stops the whole run.
 *   3. `tool-call` retries once with a stronger instruction. `tail-invalid`
 *      retries once with tail `merge`. The day cap is checked before each
 *      call, also before a retry.
 *   4. An `error` with reason `auth` sets the backoff of a failed paid call.
 *   5. A row failure or a fork throw never stops the job.
 *
 * @module memory/lib/cold-fork
 */

import type { LlmForkApi, LlmForkRequest, LlmForkResult, TargetSnapshot } from "./host-types.ts"
import {
  type MemorySummaryParams,
  readForkTailEnv,
  resolveForkTail,
  type SummaryForkTail,
} from "./memory-config.ts"
import type { RenderFn } from "./summarize.ts"
import {
  forkBusyRow,
  forkDoneRow,
  forkFailedRow,
  forkStartedRow,
  ROW_CHANNEL,
  type SummaryRowPayload,
} from "./summary-rows.ts"

/** Hard timeout of one fork call, in ms. */
export const FORK_TIMEOUT_MS = 120_000

/** Template of the fork instruction. */
const TAIL_TEMPLATE = "summarize-fork-tail.tmpl.md"

/** Stronger suffix for the retry after a tool call. */
const RETRY_SUFFIX = "summarize-fork-retry.md"

/** Kinds that sent no request. Each goes to the next slug. */
const CANNOT_RUN: ReadonlySet<string> = new Set([
  "unavailable",
  "unsupported",
  "no-snapshot",
  "stale-snapshot",
  "prefix-too-small",
  "privacy-blocked",
  "prefix-changed",
])

/** Kinds that sent a request: each one counts for the day cap. */
const SENT: ReadonlySet<string> = new Set(["ok", "tool-call", "error", "aborted"])

/** Kinds that sent nothing: they never count for the day cap. */
const NOT_SENT: ReadonlySet<string> = new Set([...CANNOT_RUN, "tail-invalid", "busy"])

/**
 * Fork requests per day cap key (`<sid>:<local date>`).
 *
 * The cap counts the forks of each session on each local day, in this
 * process only. The map is in memory: a restart resets the counts.
 *
 * Each scope runs its own fork, and each fork counts for the cap. So one
 * idle can use up to 2 forks: one for the project scope and one for the
 * global scope.
 */
const dayCounts = new Map<string, number>()

/** Reset the day cap counts. For tests. */
export function resetColdForkState(): void {
  dayCounts.clear()
}

/** Input of {@link runColdFork}. */
export interface ColdForkInput {
  scope: "global" | "project"
  sid?: string
  cfg: MemorySummaryParams
  env?: Readonly<Record<string, string | undefined>>
  /** `ctx.host.llmFork`. Absent when `llm:fork` is not granted. */
  fork?: LlmForkApi
  /** `ctx.run.target`: the live target, for the header fallback and the warnings. */
  target?: TargetSnapshot
  /** Live provider id (`ctx.run.providerId`). */
  providerId?: string
  /** `ctx.emit`, for the rows. */
  emit?: (channel: string, payload?: unknown) => void
  abortSignal?: AbortSignal
  /** Full `memory.md` text. */
  sourceText: string
  /** Size of `memory.md`, in bytes. */
  sourceBytes: number
  /** Number of entries in `memory.md`. */
  entryCount: number
  /** Slug after `cold-fork` in the chain, for the failed row. */
  next?: string
  render: RenderFn
  now: () => number
  warnOnce: (id: string, message: string) => void
  /** Write the summary file with this model label and body. */
  write: (model: string, body: string) => void
}

/** Outcome of {@link runColdFork}. */
export type ColdForkOutcome =
  | { wrote: true }
  | { wrote: false; reason: string; sent?: boolean; stop?: boolean }

function dayKey(sid: string, now: number): string {
  const d = new Date(now)
  const mm = String(d.getMonth() + 1).padStart(2, "0")
  const dd = String(d.getDate()).padStart(2, "0")
  return `${sid}:${d.getFullYear()}-${mm}-${dd}`
}

function countSend(key: string): void {
  const date = key.slice(key.lastIndexOf(":") + 1)
  for (const k of dayCounts.keys()) {
    if (!k.endsWith(`:${date}`)) dayCounts.delete(k)
  }
  dayCounts.set(key, (dayCounts.get(key) ?? 0) + 1)
}

function emitRow(input: ColdForkInput, row: SummaryRowPayload): void {
  if (!input.cfg.showRows || !input.emit) return
  try {
    input.emit(ROW_CHANNEL, row)
  } catch {
    // A row failure must not stop the job.
  }
}

function targetLabel(input: ColdForkInput): string {
  const t = input.target
  return `${t?.providerId || input.providerId || "unknown"}/${t?.model || "unknown"}`
}

function headerModel(input: ColdForkInput, res: LlmForkResult): string {
  const provider = res.provider || input.target?.providerId || input.providerId || "unknown"
  return `${provider}/${res.model || input.target?.model || "unknown"}`
}

function buildInstruction(input: ColdForkInput): string {
  const framing = input.scope === "global" ? "framing.global.md" : "framing.project.md"
  const head = input.render(TAIL_TEMPLATE, { scopeFraming: input.render(framing) })
  return `${head}\n${input.sourceText}`
}

/** Pre-checks that send nothing. Returns a reason, or null when the fork can run. */
function gate(input: ColdForkInput, fork: LlmForkApi | undefined, sid: string): string | null {
  if (!fork) {
    input.warnOnce(
      "memory.summary_fork_unavailable",
      "cold-fork cannot run: the host gives no llmFork (capability llm:fork)",
    )
    return "unavailable"
  }
  // With no session id, the day cap has no key. So the fork does not run.
  if (sid.length === 0) {
    input.warnOnce("memory.summary_fork_no_sid", "cold-fork cannot run: no session id")
    return "unavailable"
  }
  const key = dayKey(sid, input.now())
  if ((dayCounts.get(key) ?? 0) >= input.cfg.fork.perDay) {
    input.warnOnce(
      `memory.summary_fork_day_cap:${key}`,
      `cold-fork skipped: ${input.cfg.fork.perDay} fork requests today in this session`,
    )
    return "day-cap"
  }
  let ready = false
  try {
    ready = fork.available().ok === true
  } catch {
    ready = false
  }
  if (!ready) {
    input.warnOnce(
      "memory.summary_fork_not_ready",
      "cold-fork cannot run: no fresh live request to replay",
    )
    return "unavailable"
  }
  return null
}

async function callFork(fork: LlmForkApi, req: LlmForkRequest): Promise<LlmForkResult> {
  try {
    return await fork.forkLive(req)
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    return {
      kind: "error",
      ok: false,
      text: "",
      durationMs: 0,
      prefixHash: "",
      model: "",
      provider: "",
      reason: "other",
      detail: detail.slice(0, 200),
    }
  }
}

function failLabel(res: LlmForkResult): string {
  return res.kind === "error" ? `error: ${res.reason ?? "other"}` : res.kind
}

/**
 * Run strategy B for one scope. Never throws. The caller holds the lock and
 * clears the dirty marker on a write.
 */
export async function runColdFork(input: ColdForkInput): Promise<ColdForkOutcome> {
  const fork = input.fork
  const sid = input.sid ?? ""
  const blocked = gate(input, fork, sid)
  if (blocked !== null || !fork) return { wrote: false, reason: blocked ?? "unavailable" }

  const envTail = readForkTailEnv(input.env)
  const tailPick = resolveForkTail(input.cfg.fork.tail, envTail)
  // The env value wins. A bad config value is not used when the env is set.
  const unknownTail =
    tailPick.unknown ?? (envTail === undefined ? (input.cfg.fork.tailUnknown ?? null) : null)
  if (unknownTail !== null) {
    input.warnOnce(
      "memory.summary_fork_tail_unknown",
      `unknown cold-fork tail "${unknownTail}": using ${tailPick.tail}`,
    )
  }
  let tail: SummaryForkTail = tailPick.tail
  const base = buildInstruction(input)
  let instruction = base
  let toolRetried = false
  let tailRetried = false
  const signal = input.abortSignal ?? new AbortController().signal
  const minPrefix = input.cfg.fork.minPrefixTokens
  const fail = (label: string, reason: string, sent = false): ColdForkOutcome => {
    emitRow(input, forkFailedRow(label, input.next))
    return { wrote: false, reason, ...(sent ? { sent } : {}) }
  }

  emitRow(input, forkStartedRow(input.scope, input.entryCount, input.sourceBytes))
  for (;;) {
    if (signal.aborted) {
      // The job stops on an abort, so the row names no next slug.
      emitRow(input, forkFailedRow("aborted", undefined))
      return { wrote: false, reason: "aborted" }
    }
    const key = dayKey(sid, input.now())
    if ((dayCounts.get(key) ?? 0) >= input.cfg.fork.perDay) return fail("day-cap", "day-cap")
    const req: LlmForkRequest = {
      instruction,
      purpose: "summary",
      tail,
      signal,
      timeoutMs: FORK_TIMEOUT_MS,
      ...(minPrefix !== undefined && minPrefix > 0 ? { minPrefixTokens: minPrefix } : {}),
    }
    const res = await callFork(fork, req)
    // An unknown kind counts only when it reports usage (a request was sent).
    if (SENT.has(res.kind) || (!NOT_SENT.has(res.kind) && res.usage)) countSend(key)

    // A cut reply with text is saved too, or each later job pays again.
    const text = res.kind === "ok" ? res.text : res.partialText
    if (text !== undefined) {
      if (text.trim().length === 0) return fail("empty", "empty")
      input.write(headerModel(input, res), text)
      emitRow(input, forkDoneRow(res))
      return { wrote: true }
    }
    if (res.kind === "busy") {
      emitRow(input, forkBusyRow())
      return { wrote: false, reason: "busy", stop: true }
    }
    if (res.kind === "tool-call" && !toolRetried) {
      toolRetried = true
      instruction = `${base}\n\n${input.render(RETRY_SUFFIX)}`
      continue
    }
    if (res.kind === "tail-invalid" && !tailRetried && tail !== "merge") {
      tailRetried = true
      tail = "merge"
      continue
    }
    const label = failLabel(res)
    const where = targetLabel(input)
    const detail = res.detail ? `: ${res.detail}` : ""
    input.warnOnce(
      `memory.summary_fork_failed:${label}`,
      `cold-fork failed (${label}) on ${where}${detail}`,
    )
    // Only an auth failure starts the backoff of a failed paid call.
    return fail(label, res.kind, res.kind === "error" && res.reason === "auth")
  }
}
