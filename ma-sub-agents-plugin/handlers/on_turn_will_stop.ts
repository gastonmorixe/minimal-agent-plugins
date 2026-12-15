/**
 * `turn.willStop` hook: in a headless lead run (`-p`), do not let the turn end
 * while workers run (S6 D2).
 *
 * Thin shell over `lib/lead-wait.ts`. Rule, in this order:
 * - A worker process (`ENV_LEAD` set): do nothing. A worker must not wait for workers.
 * - Not headless, or `MINIMAL_AGENT_SUBAGENT_HEADLESS_WAIT=0`: do nothing.
 * - An urgent mail or a digest is ready: run the lead drain
 *   (`lib/lead-delivery.ts`, this marks the items) and halt with the drained
 *   text in the halt reason. Core appends only the reason on a halt and runs
 *   no drain there, so the reason must carry the items. No text: no halt.
 * - No active worker: do nothing (the turn stops as before).
 * - Else hold (poll 1000 ms) until an item is ready (halt), no worker is
 *   active, the abort or a signal fires, or the wait limit comes. At the limit,
 *   halt one time. The loop guard allows the next stop for the same worker set.
 *
 * The signal listeners have the fan-out tag, like ma-background, so they never
 * own the exit. The timers are unref'd. `agent.willStop` still reaps what is
 * left after the hold.
 *
 * @module sub-agents/handlers/on_turn_will_stop
 */

import type { AgentContext } from "../lib/host-types.ts"
import { createLeadDrain, leadItemsReady } from "../lib/lead-delivery.ts"
import {
  deadlineReason,
  HALT_READY,
  type HoldDeps,
  holdForItems,
  isHeadlessRun,
  maxWaitMs,
  type RunFact,
  stateKey,
  waitDisabled,
} from "../lib/lead-wait.ts"
import { mailboxPathFor } from "../lib/mailbox.ts"
import { resolveSessionsDir } from "../lib/runtime.ts"
import { ENV_LEAD } from "../lib/spawn-plan.ts"
import { SubagentStore } from "../lib/store.ts"
import { isActive } from "../lib/types.ts"

/** The `turn.willStop` payload fields this hook reads. */
export interface TurnWillStopPayload {
  readonly stopHookActive?: boolean
  readonly agentId?: string
  readonly sid?: string
}

/** The hook context fields this hook reads (mirror of core `HookHandlerContext`). */
export interface StopHookContext {
  readonly env: Record<string, string>
  readonly abort?: AbortSignal
  readonly agent?: AgentContext
  readonly run?: RunFact
}

/** A halt of the stop chain. */
export interface StopHalt {
  readonly halt: true
  readonly reason: string
}

/** Test seams: replace the item check, the worker list, the clock, the sleep and the signals. */
export interface StopHookSeams {
  readonly itemsReady?: () => boolean
  /** Drain the ready items (marks them) and give their text. Empty: nothing drained. */
  readonly drain?: () => string
  readonly activeIds?: () => string[]
  readonly now?: () => number
  readonly sleep?: HoldDeps["sleep"]
  readonly signals?: Pick<NodeJS.Process, "on" | "off" | "listeners" | "kill" | "pid">
}

/** The fan-out tag of core `plugin-api/utils/file-lock.ts` (`SIGNAL_FANOUT`). */
const FANOUT: unique symbol = Symbol.for("minimal-agent.signal-fanout")
type FanOutListener = ((...args: unknown[]) => void) & { [FANOUT]?: true }
const WAIT_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const

/** Per lead: the worker set at the last deadline halt (the loop guard). */
const deadlineHalts = new Map<string, string>()
/** Per lead: the total hold (ms) of the current turn. */
const waitedTotal = new Map<string, number>()

/** Test seam: forget the loop-guard state and the hold totals. */
export function resetForTests(): void {
  deadlineHalts.clear()
  waitedTotal.clear()
}

/** Resolve after `ms` or when `signal` aborts. The timer is unref'd. */
export function unrefSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const done = (): void => {
      clearTimeout(t)
      signal.removeEventListener("abort", done)
      resolve()
    }
    const t = setTimeout(done, ms)
    t.unref?.()
    signal.addEventListener("abort", done, { once: true })
  })
}

/**
 * Abort `ac` on SIGTERM / SIGINT / SIGHUP with fan-out listeners. When no
 * owner listener exists, raise the signal again so the default exit runs
 * (the rule of ma-background). Gives a function that removes the listeners.
 */
function linkSignals(ac: AbortController, src: NonNullable<StopHookSeams["signals"]>): () => void {
  const installed = new Map<string, () => void>()
  for (const sig of WAIT_SIGNALS) {
    const listener: FanOutListener = (): void => {
      const owners = src.listeners(sig).filter((l) => (l as FanOutListener)[FANOUT] !== true).length
      ac.abort()
      src.off(sig, listener)
      installed.delete(sig)
      if (owners === 0) src.kill(src.pid, sig)
    }
    listener[FANOUT] = true
    installed.set(sig, listener)
    src.on(sig, listener)
  }
  return () => {
    for (const [sig, l] of installed) src.off(sig, l)
    installed.clear()
  }
}

/** The hook handler, with test seams. */
export async function onTurnWillStop(
  payload: TurnWillStopPayload | undefined,
  ctx: StopHookContext,
  seams: StopHookSeams = {},
): Promise<StopHalt | undefined> {
  if (ctx.env[ENV_LEAD]?.trim()) return undefined
  if (!isHeadlessRun(ctx.run, payload, ctx.env)) return undefined
  if (waitDisabled(ctx.env)) return undefined
  const leadSid = ctx.agent?.sessionId?.trim()
  if (!leadSid) return undefined
  const dir = resolveSessionsDir(ctx.env)
  const mailPath = mailboxPathFor(dir, leadSid)
  const itemsReady = seams.itemsReady ?? (() => leadItemsReady(mailPath, leadSid))
  const drain =
    seams.drain ??
    ((): string =>
      createLeadDrain(mailPath, leadSid)
        .consumeAll()
        .map((b) => b.text)
        .join("\n\n"))
  // Halt on ready only with drained text: the reason is the only text the model gets.
  const readyHalt = (): StopHalt | undefined => {
    const text = drain().trim()
    return text ? { halt: true, reason: `${HALT_READY}\n\n${text}` } : undefined
  }
  const activeIds =
    seams.activeIds ??
    (() => {
      const store = new SubagentStore(leadSid, { dir })
      return store
        .all()
        .filter((r) => isActive(r.status))
        .map((r) => r.id as string)
    })
  const now = seams.now ?? Date.now
  if (payload?.stopHookActive !== true) waitedTotal.delete(leadSid)

  if (itemsReady()) {
    const halt = readyHalt()
    if (halt) return halt
  }
  const firstActive = activeIds()
  if (firstActive.length === 0) {
    deadlineHalts.delete(leadSid)
    waitedTotal.delete(leadSid)
    return undefined
  }
  // The loop guard: no new item and the same workers as at the last deadline halt.
  if (payload?.stopHookActive === true && deadlineHalts.get(leadSid) === stateKey(firstActive)) {
    deadlineHalts.delete(leadSid)
    return undefined
  }

  const ac = new AbortController()
  const onAbort = (): void => ac.abort()
  if (ctx.abort?.aborted) ac.abort()
  else ctx.abort?.addEventListener("abort", onAbort, { once: true })
  const unlink = linkSignals(ac, seams.signals ?? process)
  const before = waitedTotal.get(leadSid) ?? 0
  let waitedMs = 0
  try {
    const deadlineAt = now() + Math.max(0, maxWaitMs(ctx.env) - before)
    const outcome = await holdForItems(
      { itemsReady, activeIds, now, sleep: seams.sleep ?? unrefSleep, signal: ac.signal },
      deadlineAt,
    )
    waitedMs = outcome.waitedMs
    if (outcome.kind === "ready") {
      deadlineHalts.delete(leadSid)
      return readyHalt()
    }
    if (outcome.kind === "deadline") {
      deadlineHalts.set(leadSid, stateKey(outcome.active))
      return { halt: true, reason: deadlineReason(outcome.active.length, before + waitedMs) }
    }
    return undefined
  } finally {
    waitedTotal.set(leadSid, before + waitedMs)
    unlink()
    ctx.abort?.removeEventListener("abort", onAbort)
  }
}

const handler = (payload: unknown, ctx: StopHookContext): Promise<StopHalt | undefined> =>
  onTurnWillStop(payload as TurnWillStopPayload | undefined, ctx)

export default handler
