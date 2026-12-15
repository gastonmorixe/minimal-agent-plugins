/**
 * The headless hold of a lead (S6 D2): the logic of the `turn.willStop` hook
 * (`handlers/on_turn_will_stop.ts`).
 *
 * In `-p` the lead has no input stream. When its turn stops while workers
 * run, the process exits and `agent.willStop` kills the workers. This module
 * holds the stop (bounded) and halts when an urgent mail or a digest is
 * ready, so the model gets one more round and the lead drain gives it the
 * items. The headless supervisor timer ticks during the wait on the same event
 * loop, so probes, budgets and digests keep working.
 *
 * The headless test is a copy of `ma-background-plugin/lib/headless-wait.ts`
 * (`isHeadlessRun`). Plugins do not import each other.
 *
 * @module sub-agents/lib/lead-wait
 */

/** Env: `0` disables the headless hold. */
export const ENV_HEADLESS_WAIT = "MINIMAL_AGENT_SUBAGENT_HEADLESS_WAIT"
/** Env: the longest total hold of one turn, in ms. */
export const ENV_HEADLESS_WAIT_MS = "MINIMAL_AGENT_SUBAGENT_HEADLESS_WAIT_MS"
/** Default longest total hold of one turn: 20 min. */
export const DEFAULT_HEADLESS_WAIT_MS = 20 * 60_000
/** Upper clamp. The manifest `timeoutMs` of the hook (25 min) must stay above it. */
export const MAX_HEADLESS_WAIT_MS = 24 * 60_000
/** Poll period of the hold. */
export const POLL_MS = 1000
/**
 * After the first ready item, wait this long for more items (when workers
 * still run), so many workers that end near the same time give one halt (E3).
 */
export const SETTLE_MS = 2000

/** The halt reason when items are ready (ASD-STE100). */
export const HALT_READY = "Sub-agent updates are ready. Read them and act."

/** The run-mode fact (structural mirror of core `RunModeFact`). */
export interface RunFact {
  readonly mode: string
  readonly interactive: boolean
}

/** The modes where a stop can end the process. `host` and `repl` are excluded. */
const HEADLESS_MODES: ReadonlySet<string> = new Set(["one-shot", "stream-json", "subagent"])

/**
 * True when this run is headless and a stop can end the process. Copy of
 * `isHeadlessRun` in `ma-background-plugin/lib/headless-wait.ts`.
 */
export function isHeadlessRun(
  run: RunFact | undefined,
  payload: { readonly agentId?: string } | undefined,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  if (run) return run.interactive === false && HEADLESS_MODES.has(run.mode)
  if (payload?.agentId?.trim()) return true
  return (env.MINIMAL_AGENT_WRAP_UP_TOOLS ?? "").trim().length > 0
}

/** True when the env disables the hold (or the whole plugin). */
export function waitDisabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.MINIMAL_AGENT_DISABLE_SUBAGENTS === "1" || env[ENV_HEADLESS_WAIT]?.trim() === "0"
}

/** The longest total hold of one turn from the env, clamped to {@link MAX_HEADLESS_WAIT_MS}. */
export function maxWaitMs(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env[ENV_HEADLESS_WAIT_MS]?.trim()
  const n = raw ? Number(raw) : Number.NaN
  if (!Number.isFinite(n) || n < 0) return DEFAULT_HEADLESS_WAIT_MS
  return Math.min(Math.floor(n), MAX_HEADLESS_WAIT_MS)
}

/** The halt reason at the wait limit (ASD-STE100). */
export function deadlineReason(active: number, waitedMs: number): string {
  const min = Math.max(1, Math.round(waitedMs / 60_000))
  const who = active === 1 ? "1 sub-agent still runs" : `${active} sub-agents still run`
  const them = active === 1 ? "it" : "them"
  return `${who} after ${min} min. Read the status with SubAgentsAgentStatus, or stop ${them} with SubAgentsStopAgent.`
}

/** A stable key of the active worker set, for the loop guard. */
export function stateKey(activeIds: readonly string[]): string {
  return [...activeIds].sort().join(",")
}

/** Injected collaborators of {@link holdForItems}. */
export interface HoldDeps {
  /** True when an urgent mail or a digest waits for the lead. Changes no state. */
  readonly itemsReady: () => boolean
  /** The ids of the active workers. */
  readonly activeIds: () => string[]
  /** Epoch ms. */
  readonly now: () => number
  /** Resolve after `ms`, or at once when `signal` aborts. */
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
  readonly signal: AbortSignal
}

/** The result of {@link holdForItems}. */
export type HoldOutcome =
  | { readonly kind: "ready"; readonly waitedMs: number }
  | { readonly kind: "idle"; readonly waitedMs: number }
  | { readonly kind: "aborted"; readonly waitedMs: number }
  | { readonly kind: "deadline"; readonly waitedMs: number; readonly active: readonly string[] }

/**
 * Hold until an item is ready (then settle for {@link SETTLE_MS} while
 * workers run), no worker is active, the signal aborts, or `deadlineAt`
 * comes. The first check runs at once (no sleep).
 */
export async function holdForItems(deps: HoldDeps, deadlineAt: number): Promise<HoldOutcome> {
  const start = deps.now()
  const waited = (): number => Math.max(0, deps.now() - start)
  for (;;) {
    if (deps.signal.aborted) return { kind: "aborted", waitedMs: waited() }
    if (deps.itemsReady()) {
      if (waited() > 0 && deps.activeIds().length > 0) {
        await deps.sleep(Math.max(0, Math.min(SETTLE_MS, deadlineAt - deps.now())), deps.signal)
        if (deps.signal.aborted) return { kind: "aborted", waitedMs: waited() }
      }
      return { kind: "ready", waitedMs: waited() }
    }
    const active = deps.activeIds()
    if (active.length === 0) return { kind: "idle", waitedMs: waited() }
    if (deps.now() >= deadlineAt) return { kind: "deadline", waitedMs: waited(), active }
    await deps.sleep(Math.min(POLL_MS, Math.max(0, deadlineAt - deps.now())), deps.signal)
  }
}
