/**
 * Plugin start: attach the cache wire watcher to the host network client.
 *
 * The loader runs this module as a prompt fragment at load time, in every
 * frontend (TUI, print, web, ACP). A prompt fragment is the headless entry
 * that gets `ctx.host`. The fragment returns an empty string, so it adds no
 * text to the system prompt.
 *
 * Target switch: a change of credential, provider, model or effort starts a
 * cold cache. The detector key (session, model, endpoint) covers a model or
 * endpoint change. A credential or effort change keeps all three, so the
 * `target.didSwitch` event handler (`on_target_switch.ts`) calls
 * {@link resetAllDetectors}. The host sends that event only in a process with
 * one session (TUI, ACP), so a reset of all detectors is correct there.
 *
 * Diagnostics: each warning (`prefix_changed`, `server_miss`, the cold
 * codes) goes through `ctx.log.warn`, and each info diagnostic
 * (`ttl_expired`) through `ctx.log.info`, the plugin logger of the loader.
 * Its source is `cache.anomaly`. The loader routes it to the session of the
 * run that made the request, so each frontend shows it in its own way (the
 * TUI shows warnings only).
 *
 * Break events: every cache break also goes to the bus as `cache.didBreak`
 * through `ctx.emit` (a {@link CacheBreakPayload}), with the session, model
 * and origin of its history. A frontend shows breaks from this event, not
 * from the log level. A host without `ctx.emit` drops the events.
 *
 * Break diagnostic: every break also writes one diagnostic with source
 * `cache.break` at notice level (`ctx.log.notice`), with the payload message
 * and its scalar fields ({@link breakDiagData}). It is the same fact on the
 * session-routed log, for a host without bus access (ACP turns it into a
 * notice, `ma-acp-plugin/diag-notices.ts`). The TUI does not show notice
 * diagnostics (it uses the bus event), so a break is not shown two times.
 *
 * @module cache/start
 */

import {
  CACHE_DID_BREAK,
  CACHE_DID_SUMMARY,
  type CacheBreakPayload,
  type CacheSummaryPayload,
} from "@minimal-agent/core/plugin-api"

import type { CacheDiagData, RequestFacts } from "./detector.ts"
import { CacheAnomalyDetector, type CacheWarnSink, isStreakMilestone } from "./detector.ts"
import strategyMd from "./prompts/strategy.md" with { type: "text" }
import { type CacheRates, CacheSummaryTracker } from "./summary.ts"
import { createWireWatch, type WireObserver, type WireRequest } from "./wire-watch.ts"

/** The slice of the fragment context this module reads. */
export interface StartContext {
  /** The plugin logger. `notice` is optional: an older sink has none. */
  log: CacheWarnSink & { notice?(source: string, message: string, sd?: CacheDiagData): void }
  /** Bus emit of the fragment context. Optional: an older host has none. */
  emit?: (channel: string, payload: unknown) => void
  host?: {
    network?: { observe(observer: WireObserver): () => void }
    models?: {
      find(idOrAlias: string):
        | {
            capabilities?: {
              caching?: { minPrefixTokens?: number; explicit?: boolean }
              thinkingHistoryKeep?: boolean
              priorThinking?: "keep-all" | "last-turn-only"
            }
            pricing?: { cacheWriteUSD: number; cacheWrite1hUSD?: number }
          }
        | undefined
    }
  }
}

/** Header that carries the session id of a Messages request. */
const SESSION_HEADERS = ["x-claude-code-session-id", "x-session-id"] as const

/** Network APIs that already have a watcher (a loader can load two times in one process). */
const attached = new WeakSet<object>()

/**
 * Reset functions of the started watchers. Module state: the event handler
 * runs in a different call than the fragment, and both import this module.
 */
const resetters = new Set<() => void>()

/**
 * Forget the history of every detector. The next turn of each key starts
 * fresh. It can hide one warning, and it never makes a false one.
 *
 * @returns The number of watchers that were reset.
 */
export function resetAllDetectors(): number {
  for (const reset of resetters) reset()
  return resetters.size
}

/** Logger source of the break diagnostic. The loader prefixes the plugin id: `cache.break`. */
export const BREAK_SOURCE = "break"

/** Logger source of the one-per-session summary. The loader prefixes it: `cache.summary`. */
export const SUMMARY_SOURCE = "summary"

/** Payload fields copied to the break diagnostic, in this order. */
const BREAK_DIAG_FIELDS = [
  "cause",
  "turn",
  "prevTurn",
  "read",
  "written",
  "lost",
  "expectedRead",
  "gapSec",
  "ttlSec",
  "idle",
  "changed",
  "changedIndex",
  "serverReason",
  "serverMissedTokens",
  "requestId",
  "streak",
  "streakLost",
  "actionable",
] as const satisfies readonly (keyof CacheBreakPayload)[]

/** The structured data of the break diagnostic: the scalar payload fields that are set. */
export function breakDiagData(payload: CacheBreakPayload): CacheDiagData {
  const sd: Record<string, string | number | boolean> = {}
  for (const k of BREAK_DIAG_FIELDS) {
    const v = payload[k]
    if (v !== undefined) sd[k] = v
  }
  return sd
}

/** Most detectors kept at one time. The oldest goes first. */
export const MAX_DETECTORS = 64

/** The session key of a request. One key for requests without a session header. */
export function sessionKeyOf(req: WireRequest): string {
  for (const name of SESSION_HEADERS) {
    const v = req.headers[name]
    if (v && v !== "[REDACTED]") return v
  }
  return ""
}

/**
 * The detector key of a request: session, model and endpoint.
 *
 * A cache is for one model on one endpoint. A switch of model, provider or
 * credential starts a cold cache, and the first turn after it reads 0. That
 * is correct, not a problem. With one key for each target, the history of
 * the old target does not make a false `prefix_changed` warning.
 */
export function detectorKeyOf(req: WireRequest, snapshot: RequestFacts): string {
  return [sessionKeyOf(req), snapshot.model, originOf(req)].join("\u0000")
}

/** The endpoint origin of a request, or "" for a bad URL. */
function originOf(req: WireRequest): string {
  try {
    return new URL(req.url).origin
  } catch {
    // A bad URL gives no endpoint part.
    return ""
  }
}

/**
 * Attach the watcher.
 *
 * @returns The function that removes the watcher, or undefined when the host
 *   has no `network:observe` capability or the watcher is already attached.
 */
export function start(ctx: StartContext): (() => void) | undefined {
  const network = ctx.host?.network
  if (!network || attached.has(network)) return undefined
  attached.add(network)
  const models = ctx.host?.models
  const detectors = new Map<string, CacheAnomalyDetector>()
  // One summary tracker for each session id (todo 009): the session shows
  // ONE summary, not one warning for each turn.
  const trackers = new Map<string, CacheSummaryTracker>()
  // A ModelInfo pricing object has exactly the CacheRates fields; a model
  // switch inside one session then gives each miss its own rate.
  const ratesFor = (model: string): CacheRates | undefined => models?.find(model)?.pricing
  const supportsKeepThinking = (model: string): boolean | undefined => {
    const caps = models?.find(model)?.capabilities
    if (!caps) return undefined
    return (
      caps.thinkingHistoryKeep === true &&
      (caps.priorThinking === undefined || caps.priorThinking === "keep-all") &&
      (caps.caching?.explicit === undefined || caps.caching.explicit === true)
    )
  }
  const trackerFor = (sessionId: string): CacheSummaryTracker => {
    const k = sessionId || "\u0000"
    let t = trackers.get(k)
    if (t) {
      // Delete and set again: the map order is the use order (least recent first).
      trackers.delete(k)
    } else {
      if (trackers.size >= MAX_DETECTORS) {
        const oldest = trackers.keys().next().value
        if (oldest !== undefined) trackers.delete(oldest)
      }
      t = new CacheSummaryTracker({ ratesFor, supportsKeepThinking })
    }
    trackers.set(k, t)
    return t
  }
  const detectorFor = (req: WireRequest, snapshot: RequestFacts): CacheAnomalyDetector => {
    const key = detectorKeyOf(req, snapshot)
    let d = detectors.get(key)
    // Delete and set again: the map order is the use order (least recent first).
    if (d) detectors.delete(key)
    else {
      if (detectors.size >= MAX_DETECTORS) {
        const oldest = detectors.keys().next().value
        if (oldest !== undefined) detectors.delete(oldest)
      }
      d = new CacheAnomalyDetector({
        sink: missQuietSink(ctx.log),
        minPrefixTokens: (model) => models?.find(model)?.capabilities?.caching?.minPrefixTokens,
        onBreak: (payload: CacheBreakPayload) => {
          ctx.emit?.(CACHE_DID_BREAK, payload)
          const tracker = trackerFor(payload.sessionId)
          const hadStrategy = tracker.strategyChange() !== undefined
          const hadKeep = tracker.hasKeepThinkingStrategy()
          const summary = tracker.add(payload)
          // The intended strategy change: one log line when 3 fixable misses
          // had the same cause. Never a resend. This version only records and
          // logs it, and nothing saves it.
          const change = tracker.strategyChange()
          if (!hadStrategy && change) {
            ctx.log.info?.(SUMMARY_SOURCE, strategyLine(change), {
              cause: change.cause,
              count: change.count,
              strategy: change.strategy,
            })
          }
          // A miss is a cost, never an error. Emit the summary at milestones
          // (1, 3, 10, 30, ...) and when the misses that keep can stop first
          // reach the threshold.
          if (
            isStreakMilestone(summary.misses) ||
            (!hadKeep && summary.strategy === "keep_thinking_history")
          ) {
            ctx.emit?.(CACHE_DID_SUMMARY, summary)
            tracker.markSent(summary)
            if (summary.loud) {
              ctx.log.warn?.(SUMMARY_SOURCE, summary.message, summaryDiagData(summary))
            } else {
              ctx.log.notice?.(SUMMARY_SOURCE, summary.message, summaryDiagData(summary))
            }
          }
          // The full fields stay in the break event and the diagnostics.
          ctx.log.notice?.(BREAK_SOURCE, payload.message, breakDiagData(payload))
        },
        history: { sessionId: sessionKeyOf(req), model: snapshot.model, origin: originOf(req) },
      })
    }
    detectors.set(key, d)
    return d
  }
  // Moves on each reset, so a response that was in flight during the reset
  // is not counted in the new history (createWireWatch drops it).
  let epoch = 0
  const stop = network.observe(createWireWatch(detectorFor, () => epoch))
  const reset = () => {
    epoch++
    detectors.clear()
  }
  resetters.add(reset)
  return () => {
    stop()
    resetters.delete(reset)
    attached.delete(network)
  }
}

/**
 * Route per-turn miss warnings (todo 009) to info: a miss is a cost, not an
 * error. The one summary notice at milestones is the only loud signal, and it
 * is loud only for a fixable miss with a real cost. Cold-code warnings
 * (`markers_ignored_cold`, `below_min_block_size`) stay warnings.
 */
function missQuietSink(log: StartContext["log"]): CacheWarnSink {
  return {
    warn(source, message, sd) {
      const code = sd?.code
      if (code === "prefix_changed" || code === "server_miss") {
        ;(log.info ?? log.warn)(source, message, sd)
      } else log.warn(source, message, sd)
    },
    ...(log.info ? { info: log.info.bind(log) } : {}),
    ...(log.breakEvent ? { breakEvent: log.breakEvent.bind(log) } : {}),
  }
}
/** The structured data of a summary diagnostic. */
export function summaryDiagData(s: CacheSummaryPayload): Record<string, string | number | boolean> {
  return {
    misses: s.misses,
    tokensLost: s.tokensLost,
    costUSD: s.costUSD,
    topCause: s.topCause,
    topCategory: s.topCategory,
    loud: s.loud,
  }
}

/**
 * One log line for an intended strategy change (recorded only, not saved).
 * The fixed words live in `prompts/strategy.md`, so the STE gate reads them.
 */
export function strategyLine(c: { cause: string; count: number; strategy: string }): string {
  return strategyMd
    .trim()
    .replaceAll("%%strategy%%", () => c.strategy)
    .replaceAll("%%count%%", () => String(c.count))
    .replaceAll("%%cause%%", () => c.cause)
}
/** Prompt fragment entry. Returns no prompt text. */
export default function startFragment(ctx: StartContext): string {
  start(ctx)
  return ""
}
