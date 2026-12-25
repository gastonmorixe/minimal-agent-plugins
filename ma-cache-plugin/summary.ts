/**
 * Cache-miss classification and quiet summary (todo 009).
 *
 * Each `cache.didBreak` payload is one miss. This module sorts a miss into
 * four action groups, counts misses of a session, and produces ONE
 * {@link CacheSummaryPayload} for the session instead of one warning per
 * turn. A miss is a cost, never an error: this module never asks for a
 * resend, and it changes no request.
 *
 * | Cause | Group | Action |
 * | --- | --- | --- |
 * | old history changed, a marker was not sent | `fixable` | After 3 misses with the same cause, record the intended strategy and log it. This version does not apply or save it. One log line. |
 * | model switch, compaction, new tools or system prompt | `expected` | Accept. Info line only. |
 * | TTL expiry, eviction, server fault | `external` | Accept. Record quietly. |
 * | unknown | `unknown` | Accept. Keep the full diagnostics. One summary notice. |
 *
 * @module cache/summary
 */

import type {
  CacheBreakPayload,
  CacheMissCategory,
  CacheSummaryMiss,
  CacheSummaryPayload,
  CacheSummaryStrategy,
} from "@minimal-agent/core/plugin-api"

/** How many misses with the same cause record an intended strategy. */
export const STRATEGY_AFTER = 3

/**
 * Sort one break into a {@link CacheMissCategory}. The table of todo 009:
 *
 * - `external`: not ours. `ttl_expired` (the cache expired after an idle
 *   time) and `server_miss` (eviction, server fault).
 * - `expected`: ours but expected. A changed tools, system prompt or request
 *   options, a shorter history (compaction), or the small normal thinking
 *   removal (`thinking_older_entry` with `actionable` false).
 * - `fixable`: ours and we can fix it. A change to a message or to the
 *   thinking of a message (`prefix_changed` with `changed` message or
 *   thinking, or no diff shown), or a large `thinking_older_entry` or
 *   `thinking_lookback` (`actionable` true).
 * - `unknown`: the cause cannot be decided. Keep the full diagnostics.
 *
 * A miss is a cost, never an error. This function never asks for a resend.
 */
export function classifyMiss(
  p: Pick<CacheBreakPayload, "cause" | "changed" | "actionable">,
): CacheMissCategory {
  switch (p.cause) {
    case "ttl_expired":
    case "server_miss":
      return "external"
    case "prefix_changed":
      // Tools, system prompt, options and a shorter history are changes the
      // user or the harness asked for (model switch, compaction, a new tool).
      if (
        p.changed === "tools" ||
        p.changed === "system" ||
        p.changed === "tools_system" ||
        p.changed === "options" ||
        p.changed === "shorter"
      ) {
        return "expected"
      }
      // `message`, `thinking`, or no diff shown: old history changed, or a
      // marker did not reach the wire.
      return "fixable"
    case "thinking_older_entry":
    case "thinking_lookback":
      return p.actionable === false ? "expected" : "fixable"
    case "unknown":
      return "unknown"
  }
}

/** Cost of the tokens lost, in USD, when the model rates are known. */
export function missCostUSD(
  p: CacheBreakPayload,
  rates?: { cacheWriteUSD: number; cacheWrite1hUSD?: number },
): number | undefined {
  if (!rates) return undefined
  const perMTok =
    p.ttlSec >= 3600 ? (rates.cacheWrite1hUSD ?? rates.cacheWriteUSD) : rates.cacheWriteUSD
  return (p.lost / 1_000_000) * perMTok
}

/** Cache write rates of one model, in USD per MTok. */
export interface CacheRates {
  cacheWriteUSD: number
  cacheWrite1hUSD?: number
}

/** Options of {@link CacheSummaryTracker}. */
export interface CacheSummaryOptions {
  /**
   * USD per MTok cache write of one model. Used when no rate lookup is
   * given. Undefined: no cost in the text.
   */
  rates?: CacheRates
  /**
   * Rate lookup by model id. A miss of a model with a rate gets its cost;
   * a model switch inside one session gives each miss its own rate.
   */
  ratesFor?: (model: string) => CacheRates | undefined
  /** A miss with a cost at or above this USD is a "real" cost. Default 0.5. */
  realCostUSD?: number
  /**
   * Check whether a model supports keeping thinking history. Return `undefined`
   * when model capabilities are not known.
   */
  supportsKeepThinking?: (model: string) => boolean | undefined
}

/**
 * The strategy change that repeated misses asked for. This version only
 * records and logs it: nothing saves it, and core does not read it yet.
 */
export interface CacheStrategyChange {
  /** The cause that repeated. */
  cause: string
  /** The number of misses with that cause. */
  count: number
  /**
   * The intended strategy for a repeated `thinking_older_entry` or
   * `thinking_lookback`: keep the thinking history append-only (no strip).
   * `inspected_by_owner` for any other fixable cause (a changed message, a
   * missing marker): the strategy is not a thinking setting.
   */
  strategy: CacheSummaryStrategy
}

/** Default floor of a "real" cost, in USD. */
export const DEFAULT_REAL_COST_USD = 0.5

/**
 * Counts the misses of one session and makes its one summary.
 *
 * `add` records a miss. `summary` gives the current summary without changing
 * the count. `strategyChange` gives the intended strategy change when 3
 * misses had the same fixable cause, or `undefined`. It is recorded only; the
 * caller logs it, and this version does not save or apply it.
 */
export class CacheSummaryTracker {
  private readonly items: CacheSummaryMiss[] = []
  private readonly byCause = new Map<string, number>()
  /** Fixable thinking misses of models that support keep. */
  private keepMisses = 0
  /** The value of `keepMisses` when the last keep summary went out. */
  private keepMissesSent = 0
  private strategy: CacheStrategyChange | undefined
  private readonly realCostUSD: number
  private readonly rates: CacheSummaryOptions["rates"]
  private readonly ratesFor: CacheSummaryOptions["ratesFor"]
  private readonly supportsKeepThinking: CacheSummaryOptions["supportsKeepThinking"]
  /** Session, model, origin and time of the newest miss. */
  private newest: Pick<CacheBreakPayload, "sessionId" | "model" | "origin" | "at"> | undefined

  constructor(opts: CacheSummaryOptions = {}) {
    this.realCostUSD = opts.realCostUSD ?? DEFAULT_REAL_COST_USD
    this.rates = opts.rates
    this.ratesFor = opts.ratesFor
    this.supportsKeepThinking = opts.supportsKeepThinking
  }

  /**
   * Record one break payload.
   *
   * @returns The summary after this miss.
   */
  add(p: CacheBreakPayload): CacheSummaryPayload {
    const category = classifyMiss(p)
    const costUSD = missCostUSD(p, this.ratesFor ? this.ratesFor(p.model) : this.rates)
    this.items.push({
      turn: p.turn,
      cause: p.cause,
      category,
      lost: p.lost,
      ...(costUSD !== undefined ? { costUSD } : {}),
      ...(p.changed !== undefined ? { changed: p.changed } : {}),
      ...(p.changedIndex !== undefined ? { changedIndex: p.changedIndex } : {}),
      ...(p.serverReason !== undefined ? { serverReason: p.serverReason } : {}),
      ...(p.serverMissedTokens !== undefined ? { serverMissedTokens: p.serverMissedTokens } : {}),
      at: p.at,
    })
    this.newest = { sessionId: p.sessionId, model: p.model, origin: p.origin, at: p.at }
    if (category === "fixable") {
      const n = (this.byCause.get(p.cause) ?? 0) + 1
      this.byCause.set(p.cause, n)
      const thinking = p.cause === "thinking_older_entry" || p.cause === "thinking_lookback"
      // Keep cannot stop the misses of a model that does not support it.
      const canKeep = this.supportsKeepThinking ? this.supportsKeepThinking(p.model) === true : true
      if (thinking && canKeep) this.keepMisses++
      if (!this.strategy && n >= STRATEGY_AFTER) {
        this.strategy = {
          cause: p.cause,
          count: n,
          strategy: thinking ? "keep_thinking_history" : "inspected_by_owner",
        }
        // (inspected_by_owner: not a thinking setting, nothing applies it)
      }
    }
    return this.summary()
  }

  /** The strategy change that repeated evidence asked for, if any. */
  strategyChange(): CacheStrategyChange | undefined {
    return this.strategy
  }

  /** True when the misses that keep can stop reached {@link STRATEGY_AFTER}. */
  hasKeepThinkingStrategy(): boolean {
    return this.keepMisses >= STRATEGY_AFTER
  }

  /**
   * Record that a summary went out. After a summary that asks for keep, the
   * next one asks again only when a new miss came that keep can stop.
   */
  markSent(sent: Pick<CacheSummaryPayload, "strategy" | "modelSupportsKeepThinking">): void {
    // A host shows no hint for a model without keep, so that summary does not count.
    if (sent.strategy !== "keep_thinking_history" || sent.modelSupportsKeepThinking === false)
      return
    this.keepMissesSent = this.keepMisses
  }

  /** True when the summary has a fixable miss with a real cost. */
  isLoud(summary: Pick<CacheSummaryPayload, "items">): boolean {
    return summary.items.some(
      (m) => m.category === "fixable" && (m.costUSD ?? 0) >= this.realCostUSD,
    )
  }

  /** The `strategy` field of the summary at this time. */
  private summaryStrategy(): CacheSummaryStrategy | undefined {
    if (this.hasKeepThinkingStrategy() && this.keepMisses > this.keepMissesSent) {
      return "keep_thinking_history"
    }
    return this.strategy?.strategy === "inspected_by_owner" ? "inspected_by_owner" : undefined
  }

  /** The summary of every miss so far. Empty before the first `add`. */
  summary(): CacheSummaryPayload {
    const items = [...this.items]
    const misses = items.length
    const tokensLost = items.reduce((n, m) => n + m.lost, 0)
    const costUSD = items.reduce((n, m) => n + (m.costUSD ?? 0), 0)
    const topCause = mostFrequent(items, (m) => m.cause) ?? ""
    const topCategory = mostFrequent(items, (m) => m.category) ?? "unknown"
    const at = this.newest?.at ?? 0
    const strategy = this.summaryStrategy()
    const modelSupportsKeepThinking =
      this.newest?.model && this.supportsKeepThinking
        ? this.supportsKeepThinking(this.newest.model)
        : undefined
    const payload: CacheSummaryPayload = {
      v: 1,
      sessionId: this.newest?.sessionId ?? "",
      model: this.newest?.model ?? "",
      origin: this.newest?.origin ?? "",
      misses,
      tokensLost,
      costUSD: Math.round(costUSD * 100) / 100,
      topCause,
      topCategory,
      loud: false,
      items,
      message: summaryText(misses, tokensLost, costUSD, topCause),
      at,
      ...(strategy !== undefined ? { strategy } : {}),
      ...(modelSupportsKeepThinking !== undefined ? { modelSupportsKeepThinking } : {}),
    }
    payload.loud = this.isLoud(payload)
    return payload
  }
}

/** The most frequent value of items, or undefined when empty. Ties: first seen. */
function mostFrequent<T, K extends string>(items: readonly T[], key: (t: T) => K): K | undefined {
  const counts = new Map<K, number>()
  let best: K | undefined
  let bestN = 0
  for (const it of items) {
    const k = key(it)
    const n = (counts.get(k) ?? 0) + 1
    counts.set(k, n)
    if (n > bestN) {
      best = k
      bestN = n
    }
  }
  return best
}

/** One-line human summary, for example "Cache: 18 misses, about $40, cause thinking_older_entry". */
export function summaryText(
  misses: number,
  tokensLost: number,
  costUSD: number,
  topCause: string,
): string {
  const cost = costUSD > 0 ? `, about $${Math.round(costUSD * 100) / 100}` : ""
  const cause = topCause ? `, cause ${topCause}` : ""
  return `Cache: ${misses} ${misses === 1 ? "miss" : "misses"} (${tokensLost.toLocaleString("en-US")} tok)${cost}${cause}`
}
