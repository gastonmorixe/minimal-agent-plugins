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
 * | old history changed, a marker was not sent | `fixable` | After 3 misses with the same cause, change the strategy and save it. One log line. |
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
} from "@minimal-agent/core/plugin-api"

/** How many misses with the same cause make the strategy change. */
export const STRATEGY_AFTER = 3

/**
 * Sort one break cause (with its `changed` and `actionable` hints) into a
 * {@link CacheMissCategory}.
 *
 * - `ttl_expired` and `server_miss`: `external`.
 * - `prefix_changed`: `expected` when the change is tools, system, options,
 *   message removal or a small normal thinking removal; `fixable` when the
 *   miss is a change to old history that we cause (a message index above the
 *   previous latest assistant message, an older thinking removal, or a
 *   `thinking_older_entry` / `thinking_lookback` break).
 * - `thinking_older_entry`, `thinking_lookback`: `fixable` when large,
 *   `expected` when the small normal removal (`actionable` false).
 * - `unknown`: `unknown`.
 */
export function classifyMiss(p: CacheBreakPayload): CacheMissCategory {
  switch (p.cause) {
    case "ttl_expired":
    case "server_miss":
      return "external"
    case "thinking_older_entry":
    case "thinking_lookback":
      return p.actionable ? "fixable" : "expected"
    case "prefix_changed": {
      // A changed tools, system prompt or options is expected: the user or the
      // harness asked for it (model switch, compaction, a new tool).
      if (p.changed === "tools" || p.changed === "system" || p.changed === "tools_system") {
        return "expected"
      }
      if (p.changed === "options" || p.changed === "shorter") return "expected"
      return "fixable"
    }
    case "unknown":
      return "unknown"
    default: {
      const _exhaustive: never = p.cause
      return _exhaustive === undefined ? "unknown" : "unknown"
    }
  }
}

/** Cost of the tokens lost, in USD, when the model rates are known. */
export function missCostUSD(
  p: CacheBreakPayload,
  rates?: { cacheWriteUSD: number; cacheWrite1hUSD?: number },
): number | undefined {
  if (!rates) return undefined
  const perMTok = p.ttlSec >= 3600 ? (rates.cacheWrite1hUSD ?? rates.cacheWriteUSD) : rates.cacheWriteUSD
  return (p.lost / 1_000_000) * perMTok
}

/** Options of {@link CacheSummaryTracker}. */
export interface CacheSummaryOptions {
  /** USD per MTok cache write of the model. Undefined: no cost in the text. */
  rates?: { cacheWriteUSD: number; cacheWrite1hUSD?: number }
  /** A miss with a cost at or above this USD is a "real" cost. Default 0.5. */
  realCostUSD?: number
}

/** The strategy change that repeated misses asked for. */
export interface CacheStrategyChange {
  /** The cause that repeated. */
  cause: string
  /** The number of misses with that cause. */
  count: number
  /** The new strategy: keep the thinking history append-only (no strip). */
  strategy: "keep_thinking_history"
}

/** Default floor of a "real" cost, in USD. */
export const DEFAULT_REAL_COST_USD = 0.5

/**
 * Counts the misses of one session and makes its one summary.
 *
 * `add` records a miss. `summary` gives the current summary without changing
 * the count. `strategyChange` gives the saved strategy change when 3 misses
 * had the same fixable cause, or `undefined`.
 */
export class CacheSummaryTracker {
  private readonly items: CacheSummaryMiss[] = []
  private readonly byCause = new Map<string, number>()
  private strategy: CacheStrategyChange | undefined
  private readonly realCostUSD: number
  private readonly rates: CacheSummaryOptions["rates"]

  constructor(opts: CacheSummaryOptions = {}) {
    this.realCostUSD = opts.realCostUSD ?? DEFAULT_REAL_COST_USD
    this.rates = opts.rates
  }

  /**
   * Record one break payload.
   *
   * @returns The summary after this miss.
   */
  add(p: CacheBreakPayload): CacheSummaryPayload {
    const category = classifyMiss(p)
    const costUSD = missCostUSD(p, this.rates)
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
    if (category === "fixable") {
      const n = (this.byCause.get(p.cause) ?? 0) + 1
      this.byCause.set(p.cause, n)
      if (!this.strategy && n >= STRATEGY_AFTER) {
        this.strategy = { cause: p.cause, count: n, strategy: "keep_thinking_history" }
      }
    }
    return this.summary(p)
  }

  /** The strategy change that repeated evidence asked for, if any. */
  strategyChange(): CacheStrategyChange | undefined {
    return this.strategy
  }

  /** True when the summary has a fixable miss with a real cost. */
  isLoud(summary: Pick<CacheSummaryPayload, "items">): boolean {
    return summary.items.some(
      (m) => m.category === "fixable" && (m.costUSD ?? 0) >= this.realCostUSD,
    )
  }

  /** The summary of every miss so far. */
  summary(last?: CacheBreakPayload): CacheSummaryPayload {
    const items = [...this.items]
    const misses = items.length
    const tokensLost = items.reduce((n, m) => n + m.lost, 0)
    const costUSD = items.reduce((n, m) => n + (m.costUSD ?? 0), 0)
    const top = mostFrequent(items, (m) => m.cause)
    const topCategory = mostFrequent(items, (m) => m.category) as CacheMissCategory | undefined
    const at = last?.at ?? items[items.length - 1]?.at ?? Date.now()
    const topCause = (top ?? "") as CacheBreakPayload["cause"] | ""
    const payload: CacheSummaryPayload = {
      v: 1,
      sessionId: last?.sessionId ?? "",
      model: last?.model ?? "",
      origin: last?.origin ?? "",
      misses,
      tokensLost,
      costUSD: Math.round(costUSD * 100) / 100,
      topCause,
      topCategory: topCategory ?? "unknown",
      loud: false,
      items,
      message: summaryText(misses, tokensLost, costUSD, topCause),
      at,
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
