import { describe, expect, it } from "bun:test"

import type { CacheBreakPayload, CacheMissCategory } from "@minimal-agent/core/plugin-api"

import { drive, MARKED, recorder, usageSse } from "./__fixtures__/cache-test-kit.ts"
import { start } from "./start.ts"
import { CacheSummaryTracker, classifyMiss } from "./summary.ts"
import type { WireObserver } from "./wire-watch.ts"

/** One break payload with the fields of a miss. */
function brk(over: Partial<CacheBreakPayload> = {}): CacheBreakPayload {
  return {
    v: 1,
    sessionId: "s",
    model: "m",
    origin: "o",
    turn: 2,
    prevTurn: 1,
    expectedRead: 100_000,
    read: 0,
    written: 100_000,
    lost: 100_000,
    ttlSec: 3600,
    idle: false,
    cause: "prefix_changed",
    changed: "message",
    changedIndex: 5,
    serverReason: "messages_changed",
    serverMissedTokens: 99_000,
    streak: 1,
    streakLost: 100_000,
    actionable: true,
    message: "cache broke",
    at: 1,
    ...over,
  }
}

describe("classifyMiss: one row of the todo 009 table each", () => {
  it("ours and fixable: old history changed -> fixable", () => {
    expect(classifyMiss(brk({ cause: "prefix_changed", changed: "message" }))).toBe("fixable")
    expect(classifyMiss(brk({ cause: "prefix_changed", changed: "thinking" }))).toBe("fixable")
    expect(classifyMiss(brk({ cause: "thinking_older_entry", actionable: true }))).toBe("fixable")
    expect(classifyMiss(brk({ cause: "thinking_lookback", actionable: true }))).toBe("fixable")
  })

  it("ours but expected: model switch, compaction, tools or system prompt -> expected", () => {
    expect(classifyMiss(brk({ cause: "prefix_changed", changed: "tools" }))).toBe("expected")
    expect(classifyMiss(brk({ cause: "prefix_changed", changed: "system" }))).toBe("expected")
    expect(classifyMiss(brk({ cause: "prefix_changed", changed: "options" }))).toBe("expected")
    expect(classifyMiss(brk({ cause: "prefix_changed", changed: "shorter" }))).toBe("expected")
    expect(classifyMiss(brk({ cause: "thinking_older_entry", actionable: false }))).toBe("expected")
  })

  it("not ours: expired, evicted, server fault -> external", () => {
    expect(classifyMiss(brk({ cause: "ttl_expired", idle: true }))).toBe("external")
    expect(classifyMiss(brk({ cause: "server_miss" }))).toBe("external")
  })

  it("unknown stays unknown and keeps the diagnostics", () => {
    const p = brk({ cause: "unknown", changed: undefined, changedIndex: undefined })
    expect(classifyMiss(p)).toBe("unknown")
    const tracker = new CacheSummaryTracker()
    const s = tracker.add(p)
    expect(s.items[0]?.serverReason).toBe("messages_changed")
    expect(s.items[0]?.serverMissedTokens).toBe(99_000)
    expect(s.items[0]?.cause).toBe("unknown")
  })
})

describe("CacheSummaryTracker", () => {
  it("changes the strategy once after 3 fixable misses with the same cause", () => {
    const t = new CacheSummaryTracker()
    const p = brk({ cause: "thinking_older_entry", actionable: true })
    t.add(p)
    t.add(p)
    expect(t.strategyChange()).toBeUndefined()
    t.add(p)
    expect(t.strategyChange()).toEqual({
      cause: "thinking_older_entry",
      count: 3,
      strategy: "keep_thinking_history",
    })
    // Saved: further misses do not make another change.
    t.add(p)
    expect(t.strategyChange()?.count).toBe(3)
  })

  it("does not name a thinking strategy for a changed message", () => {
    const t = new CacheSummaryTracker()
    const p = brk({ cause: "prefix_changed", changed: "message", actionable: false })
    t.add(p)
    t.add(p)
    t.add(p)
    expect(t.strategyChange()).toEqual({
      cause: "prefix_changed",
      count: 3,
      strategy: "inspected_by_owner",
    })
  })

  it("is loud only for a fixable miss with a real cost", () => {
    const rates = { cacheWriteUSD: 8 }
    // 100k tokens at $8/MTok = $0.80: real cost.
    expect(new CacheSummaryTracker({ rates }).add(brk())).toMatchObject({ loud: true })
    // 10k tokens = $0.08: no loud notice.
    const cheap = new CacheSummaryTracker({ rates }).add(brk({ lost: 10_000 }))
    expect(cheap.loud).toBe(false)
    // A server miss is never loud.
    const ext = new CacheSummaryTracker({ rates }).add(brk({ cause: "server_miss" }))
    expect(ext.loud).toBe(false)
  })

  it("makes one summary text with count, cost and top cause", () => {
    const t = new CacheSummaryTracker({ rates: { cacheWriteUSD: 8 } })
    let s = t.add(brk())
    for (let i = 0; i < 17; i++) s = t.add(brk({ turn: i + 3, cause: "thinking_older_entry" }))
    expect(s.misses).toBe(18)
    expect(s.topCause).toBe("thinking_older_entry")
    expect(s.message).toContain("Cache: 18 misses")
    expect(s.message).toContain("cause thinking_older_entry")
    expect(s.message).toContain("about $")
  })
})

describe("long session: one summary notice, not one warning per turn", () => {
  it("many prefix_changed misses in a row give at most one summary per milestone", () => {
    let observer: WireObserver | undefined
    const sink = recorder()
    const notices: { source: string; message: string }[] = []
    const stop = start({
      log: {
        ...sink,
        notice: (source, message) => notices.push({ source, message }),
      },
      host: { network: { observe: (o: WireObserver) => ((observer = o), () => {}) } },
    })
    if (!observer || !stop) throw new Error("no observer")
    // Turn 1 writes the cache; turns 2..21 rewrite the whole prefix each time
    // (a changed system prompt is not the case here: use zero read, write of
    // the same body inside the TTL, the server_miss shape).
    drive(observer, { id: "1", body: MARKED, sse: usageSse(5000, 100), session: "s-long" })
    for (let i = 0; i < 20; i++) {
      drive(observer, { id: `t${i}`, body: MARKED, sse: usageSse(0, 5100), session: "s-long" })
    }
    // No per-turn cache.anomaly warn spam: quiet on the live path.
    expect(sink.warnings.filter((w) => w.sd?.code === "prefix_changed").length).toBeLessThanOrEqual(
      1,
    )
    // One summary notice for the session, not one per turn.
    const summaries = notices.filter((n) => n.source === "summary")
    expect(summaries.length).toBeGreaterThanOrEqual(1)
    expect(summaries.length).toBeLessThanOrEqual(3)
    expect(summaries[summaries.length - 1]?.message).toContain("Cache:")
    stop()
  })
})

export type { CacheMissCategory }
