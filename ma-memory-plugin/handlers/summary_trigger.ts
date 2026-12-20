/**
 * `turn.didEnd` hook of the memory plugin (`summary_idle`, SPEC 5.1 item 4),
 * and `turn.aborted` hook (`summary_inline_aborted`, SPEC 5.2 step 8).
 *
 * On both channels the handler first settles a pending `inline-turn`
 * request when the turn end has the source `memory-summary`. A normal end
 * reaches `turn.didEnd`. A user abort and a failed turn reach
 * `turn.aborted`. On `turn.aborted` the handler arms no idle timer.
 *
 * Each turn end arms one idle timer per session and cwd
 * (`plugins.memory.summary.trigger.idleMs`). A new turn end resets it. A new
 * turn start cancels it (`summary_turn_start`), so the job runs only when no
 * new turn starts in that time. When the timer fires, the handler runs the
 * background summary job for the project scope and the global scope. A scope
 * runs when it is dirty, when its save count reaches
 * `plugins.memory.summary.trigger.saves`, or when it has no summary file yet
 * (the job checks the size thresholds). An `inline-turn` arm (or a pending
 * request) ends the idle: the other scope waits for a later idle.
 *
 * The handler returns at once. It arms no timer and makes no LLM call with
 * strategy `off`, in a dry run, or in a sub-agent.
 *
 * @module memory/handlers/summary_trigger
 */

import { existsSync } from "node:fs"

import type { HookHandlerContext, RunModeFact, TurnEndPayload } from "../lib/host-types.ts"
import { noteSession, settleInline } from "../lib/inline-turn.ts"
import {
  loadMemoryConfig,
  type MemoryConfig,
  readStrategyEnv,
  resolveStrategyChain,
} from "../lib/memory-config.ts"
import { globalMemoryPath, projectMemoryPath } from "../lib/store.ts"
import {
  cancelSummaryJob,
  getSaveCount,
  runSummaryJob,
  scheduleSummaryJob,
  warnSummaryNoSlug,
} from "../lib/summary-job.ts"
import { type DirtyScope, isDirty, summaryPathFor } from "../lib/summary-refresh.ts"

/** Hook context of the trigger. Alias of the local host mirror. */
export type SummaryTriggerContext = HookHandlerContext

/** Injectable dependencies. Production callers pass nothing. */
export interface SummaryTriggerDeps {
  /** Override the config loader. Defaults to {@link loadMemoryConfig}. */
  loadConfig?: () => MemoryConfig
}

/** Env vars that mark a sub-agent worker (same as the title plugin). */
const SUBAGENT_ENV_KEYS = ["MINIMAL_AGENT_SUBAGENT_ID", "MINIMAL_AGENT_SUBAGENT_SID"] as const

/** Keys of the timers that an abort signal cancels. */
const hookedKeys = new WeakMap<AbortSignal, Set<string>>()

/** Timer key of the idle timer of one session and cwd. */
export function idleTimerKey(ctx: Pick<HookHandlerContext, "agent" | "cwd">): string {
  return `memory.summary.idle:${ctx.agent?.sessionId ?? ""}:${ctx.cwd}`
}

/** True when this run is a sub-agent worker (run fact, then handler env). */
function isSubagentRun(run: RunModeFact | undefined, env: Record<string, string> | undefined) {
  if (run?.mode === "subagent" || run?.subagent !== undefined) return true
  return SUBAGENT_ENV_KEYS.some((k) => (env?.[k]?.trim() ?? "") !== "")
}

function shouldRun(scope: DirtyScope, memoryPath: string, savesNeeded: number): boolean {
  if (isDirty(scope) || isDirty({ scope: scope.scope, cwd: scope.cwd })) return true
  if (getSaveCount(memoryPath) >= savesNeeded) return true
  return existsSync(memoryPath) && !existsSync(summaryPathFor(memoryPath))
}

async function runIdle(ctx: SummaryTriggerContext, cfg: MemoryConfig): Promise<void> {
  const sid = ctx.agent?.sessionId
  // The live provider. `ctx.agent` has no provider.
  const providerId = ctx.run?.providerId
  // The boot model. The job uses it only when the live provider serves it.
  const model = ctx.agent?.model
  // The live target at dispatch time: the cold-fork header fallback.
  const target = ctx.run?.target
  const scopes = [
    { scope: "project" as const, memoryPath: projectMemoryPath(ctx.cwd) },
    { scope: "global" as const, memoryPath: globalMemoryPath() },
  ]
  // Project first, then global. `inline-turn` arms one scope per idle: after
  // an arm, the other scope waits for a later idle. `side-call` and
  // `cold-fork` run both scopes in one idle.
  for (const s of scopes) {
    if (ctx.abort?.aborted) return
    const key: DirtyScope = { scope: s.scope, cwd: ctx.cwd, ...(sid ? { sid } : {}) }
    if (!shouldRun(key, s.memoryPath, cfg.summary.trigger.saves)) continue
    const res = await runSummaryJob({
      scope: s.scope,
      memoryPath: s.memoryPath,
      cwd: ctx.cwd,
      ...(sid ? { sid } : {}),
      cfg: cfg.summary,
      ...(ctx.env ? { env: ctx.env } : {}),
      ...(ctx.host ? { host: ctx.host } : {}),
      ...(providerId ? { providerId } : {}),
      ...(model ? { parent: { model } } : {}),
      ...(target ? { target } : {}),
      ...(ctx.emit ? { emit: ctx.emit } : {}),
      ...(ctx.run?.mode ? { runMode: ctx.run.mode } : {}),
      log: ctx.log,
      abortSignal: ctx.abort,
    })
    if (res.reason === "pending" && res.strategy === "inline-turn") return
  }
}

function cancelOnAbort(signal: AbortSignal, key: string): void {
  let keys = hookedKeys.get(signal)
  if (!keys) {
    const own = new Set<string>()
    keys = own
    hookedKeys.set(signal, own)
    signal.addEventListener(
      "abort",
      () => {
        for (const k of own) cancelSummaryJob(k)
      },
      { once: true },
    )
  }
  keys.add(key)
}

/**
 * Settle a pending `inline-turn` request on a turn end, on both channels.
 * Only the source `memory-summary` settles. Never throws.
 */
function settlePending(payload: TurnEndPayload, ctx: SummaryTriggerContext): void {
  const sid = ctx.agent?.sessionId
  if (!sid) return
  try {
    noteSession(sid)
    settleInline(sid, payload ?? { ok: false }, () => warnSummaryNoSlug(ctx.log))
  } catch {
    // A settle failure must not stop the hook.
  }
}

/**
 * On `turn.didEnd`: settle a pending `inline-turn` request, then arm (or
 * reset) the idle summary timer. On `turn.aborted` (a user abort or a failed
 * turn): settle only. Returns at once.
 */
export default function summaryTrigger(
  payload: TurnEndPayload,
  ctx: SummaryTriggerContext,
  deps: SummaryTriggerDeps = {},
): void {
  settlePending(payload, ctx)
  if (ctx.channel === "turn.aborted") return
  if (ctx.run?.dryRun === true) return
  if (isSubagentRun(ctx.run, ctx.env)) return
  const cfg = (deps.loadConfig ?? loadMemoryConfig)()
  if (resolveStrategyChain(cfg.summary.strategy, readStrategyEnv(ctx.env)).off) return
  if (ctx.abort?.aborted) return

  const key = idleTimerKey(ctx)
  if (ctx.abort) cancelOnAbort(ctx.abort, key)
  scheduleSummaryJob(key, cfg.summary.trigger.idleMs, () => runIdle(ctx, cfg))
}
