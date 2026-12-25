import { describe, expect, it } from "bun:test"

import {
  CACHE_DID_SUMMARY,
  type CacheBreakPayload,
  type CacheMissCategory,
  type CacheSummaryPayload,
} from "@minimal-agent/core/plugin-api"

import {
  drive,
  MARKED,
  missSse,
  recorder,
  SYSTEM,
  TOOLS,
  thinking,
  toolResult,
  toolUse,
  usageSse,
} from "./__fixtures__/cache-test-kit.ts"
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

  it("sets summary.strategy to keep_thinking_history at 3 fixable thinking misses, including mixed causes", () => {
    const t = new CacheSummaryTracker()
    const s1 = t.add(brk({ cause: "thinking_older_entry", actionable: true }))
    const s2 = t.add(brk({ cause: "thinking_lookback", actionable: true }))
    expect(s1.strategy).toBeUndefined()
    expect(Object.hasOwn(s1, "strategy")).toBe(false)
    expect(s2.strategy).toBeUndefined()
    expect(t.hasKeepThinkingStrategy()).toBe(false)

    const s3 = t.add(brk({ cause: "thinking_older_entry", actionable: true }))
    expect(s3.strategy).toBe("keep_thinking_history")
    expect(t.hasKeepThinkingStrategy()).toBe(true)
    // The log line names one cause, so it needs 3 misses of that cause.
    expect(t.strategyChange()).toBeUndefined()
    t.add(brk({ cause: "thinking_older_entry", actionable: true }))
    expect(t.strategyChange()).toEqual({
      cause: "thinking_older_entry",
      count: 3,
      strategy: "keep_thinking_history",
    })
  })

  it("asks for keep again only when a new thinking miss came after the last sent summary", () => {
    const t = new CacheSummaryTracker({ supportsKeepThinking: () => true })
    const think = brk({ cause: "thinking_older_entry", actionable: true })
    t.add(think)
    t.add(think)
    const s3 = t.add(think)
    expect(s3.strategy).toBe("keep_thinking_history")
    t.markSent(s3)
    let s = s3
    for (let i = 0; i < 7; i++) s = t.add(brk({ cause: "ttl_expired", idle: true }))
    expect(s.misses).toBe(10)
    expect(Object.hasOwn(s, "strategy")).toBe(false)
    expect(t.add(think).strategy).toBe("keep_thinking_history")
  })

  it("does not count thinking misses of a model that does not support keep, or that is not known", () => {
    const support: Record<string, boolean> = { "m-keep": true, "m-strip": false }
    for (const model of ["m-strip", "m-unknown"]) {
      const t = new CacheSummaryTracker({ supportsKeepThinking: (m) => support[m] })
      for (let i = 0; i < 3; i++) t.add(brk({ cause: "thinking_older_entry", model }))
      // The switch to a keep model does not make the old misses fixable by keep.
      const s = t.add(brk({ cause: "ttl_expired", idle: true, model: "m-keep" }))
      expect(s.modelSupportsKeepThinking).toBe(true)
      expect(s.strategy).toBeUndefined()
      expect(t.hasKeepThinkingStrategy()).toBe(false)
    }
  })

  it("does not use up the request for keep on a summary of a model without keep", () => {
    const t = new CacheSummaryTracker({ supportsKeepThinking: (m) => m === "m-keep" })
    for (let i = 0; i < 3; i++) t.add(brk({ cause: "thinking_older_entry", model: "m-keep" }))
    const other = t.add(brk({ cause: "server_miss", model: "m-strip" }))
    expect(other.modelSupportsKeepThinking).toBe(false)
    t.markSent(other)
    const back = t.add(brk({ cause: "server_miss", model: "m-keep" }))
    expect(back.strategy).toBe("keep_thinking_history")
  })

  it("sets summary.strategy to keep_thinking_history even if 3 prefix_changed misses happened first", () => {
    const t = new CacheSummaryTracker()
    const pChanged = brk({ cause: "prefix_changed", changed: "message" })
    t.add(pChanged)
    t.add(pChanged)
    const s3 = t.add(pChanged)
    expect(s3.strategy).toBe("inspected_by_owner")
    expect(t.hasKeepThinkingStrategy()).toBe(false)

    t.add(brk({ cause: "thinking_older_entry", actionable: true }))
    const s5 = t.add(brk({ cause: "thinking_lookback", actionable: true }))
    expect(s5.strategy).toBe("inspected_by_owner")

    const s6 = t.add(brk({ cause: "thinking_older_entry", actionable: true }))
    expect(s6.strategy).toBe("keep_thinking_history")
    expect(t.hasKeepThinkingStrategy()).toBe(true)
    expect(t.strategyChange()).toEqual({
      cause: "prefix_changed",
      count: 3,
      strategy: "inspected_by_owner",
    })
  })

  it("does not set keep_thinking_history for expected thinking, ttl_expired, server_miss, or prefix_changed", () => {
    for (const p of [
      brk({ cause: "thinking_older_entry", actionable: false }),
      brk({ cause: "thinking_lookback", actionable: false }),
      brk({ cause: "ttl_expired", idle: true }),
      brk({ cause: "server_miss" }),
    ]) {
      const t = new CacheSummaryTracker()
      t.add(p)
      t.add(p)
      const s = t.add(p)
      expect(s.strategy).toBeUndefined()
      expect(t.hasKeepThinkingStrategy()).toBe(false)
    }

    const prefixTracker = new CacheSummaryTracker()
    const pPrefix = brk({ cause: "prefix_changed", changed: "message" })
    prefixTracker.add(pPrefix)
    prefixTracker.add(pPrefix)
    const sPrefix = prefixTracker.add(pPrefix)
    expect(sPrefix.strategy).toBe("inspected_by_owner")
    expect(sPrefix.strategy).not.toBe("keep_thinking_history")
    expect(prefixTracker.hasKeepThinkingStrategy()).toBe(false)
  })

  it("populates modelSupportsKeepThinking from supportsKeepThinking or omits it when undefined", () => {
    const tTrue = new CacheSummaryTracker({ supportsKeepThinking: () => true })
    expect(tTrue.add(brk({ model: "m-keep" })).modelSupportsKeepThinking).toBe(true)

    const tFalse = new CacheSummaryTracker({ supportsKeepThinking: () => false })
    expect(tFalse.add(brk({ model: "m-strip" })).modelSupportsKeepThinking).toBe(false)

    const tUndef = new CacheSummaryTracker({ supportsKeepThinking: () => undefined })
    const sUndef = tUndef.add(brk({ model: "m-unknown" }))
    expect(sUndef.modelSupportsKeepThinking).toBeUndefined()
    expect(Object.hasOwn(sUndef, "modelSupportsKeepThinking")).toBe(false)
  })
})

/** Build a request body where only the latest assistant turn keeps its thinking block. */
function thinkingTurnBody(step: number, model = "m-keep") {
  const messages: unknown[] = [{ role: "user", content: "start" }]
  for (let i = 0; i < step; i++) {
    messages.push({ role: "assistant", content: [toolUse(`t${i}`)] })
    messages.push({ role: "user", content: [toolResult(`t${i}`)] })
  }
  messages.push({ role: "assistant", content: [thinking(`plan ${step}`), toolUse(`t${step}`)] })
  messages.push({ role: "user", content: [toolResult(`t${step}`, true)] })
  return { model, tools: TOOLS, system: SYSTEM, messages }
}

describe("start(): thinking strategy emission and capability wiring", () => {
  it("wires host.models.find capabilities and emits on the 3rd thinking miss even at total miss 4", () => {
    const realNow = Date.now
    let now = 1_000_000
    Date.now = () => now
    let stop: (() => void) | undefined
    try {
      let observer: WireObserver | undefined
      const sink = recorder()
      const emitted: CacheSummaryPayload[] = []
      stop = start({
        log: sink,
        emit: (channel, payload) => {
          if (channel === CACHE_DID_SUMMARY) emitted.push(payload as CacheSummaryPayload)
        },
        host: {
          network: { observe: (o: WireObserver) => ((observer = o), () => {}) },
          models: {
            find: (id) => {
              if (id === "m-keep") {
                return {
                  capabilities: {
                    thinkingHistoryKeep: true,
                    priorThinking: "keep-all",
                    caching: { explicit: true },
                  },
                }
              }
              if (id === "m-last-turn") {
                return {
                  capabilities: {
                    thinkingHistoryKeep: true,
                    priorThinking: "last-turn-only",
                  },
                }
              }
              if (id === "m-implicit") {
                return {
                  capabilities: {
                    thinkingHistoryKeep: true,
                    caching: { explicit: false },
                  },
                }
              }
              return undefined
            },
          },
        },
      })
      if (!observer || !stop) throw new Error("no observer")
      const wire = observer

      // Turn 1 writes the cache.
      drive(wire, {
        id: "1",
        body: thinkingTurnBody(0, "m-keep"),
        sse: usageSse(0, 50_000),
        session: "s-keep",
      })
      // Turn 2 expires after 6 minutes: miss #1 (ttl_expired), milestone 1.
      now += 360_000
      drive(wire, {
        id: "2",
        body: thinkingTurnBody(0, "m-keep"),
        sse: usageSse(0, 50_000),
        session: "s-keep",
      })
      // Turns 3..6 strip prior thinking with a large write each turn (misses #2..#5).
      for (let step = 1; step <= 4; step++) {
        now += 1_000
        drive(wire, {
          id: `strip-${step}`,
          body: thinkingTurnBody(step, "m-keep"),
          sse: missSse(5_000, 50_000, "messages_changed", 50_000),
          session: "s-keep",
        })
      }

      // Summary emits at miss 1 (milestone), miss 3 (milestone), and miss 4 (3rd thinking miss).
      // Miss 5 does not emit again.
      expect(emitted.map((s) => [s.misses, s.strategy, s.modelSupportsKeepThinking])).toEqual([
        [1, undefined, true],
        [3, undefined, true],
        [4, "keep_thinking_history", true],
      ])
      // The strategy info line logs once at miss 4, not again at miss 5.
      const strategyLogs = sink.infos.filter((i) => i.source === "summary")
      expect(strategyLogs.length).toBe(1)

      // Misses 6..10 are TTL expiries: the milestone at 10 asks for keep one more
      // time (miss 5 came after the last summary), the milestone at 30 does not.
      for (let i = 6; i <= 30; i++) {
        now += 360_000
        drive(wire, {
          id: `ttl-${i}`,
          body: thinkingTurnBody(4, "m-keep"),
          sse: usageSse(0, 50_000),
          session: "s-keep",
        })
      }
      expect(emitted.slice(3).map((s) => [s.misses, s.strategy])).toEqual([
        [10, "keep_thinking_history"],
        [30, undefined],
      ])

      // Check capability gating for false and unknown models.
      const checkModel = (model: string, session: string) => {
        const before = emitted.length
        drive(wire, {
          id: `${session}-1`,
          body: { ...MARKED, model },
          sse: usageSse(5_000, 100),
          session,
        })
        now += 1_000
        drive(wire, {
          id: `${session}-2`,
          body: { ...MARKED, model },
          sse: usageSse(0, 5_100),
          session,
        })
        return emitted[before]
      }

      expect(checkModel("m-last-turn", "s-last-turn")?.modelSupportsKeepThinking).toBe(false)
      expect(checkModel("m-implicit", "s-implicit")?.modelSupportsKeepThinking).toBe(false)
      const unknownSummary = checkModel("m-unknown", "s-unknown")
      if (!unknownSummary) throw new Error("expected summary for unknown model")
      expect(unknownSummary.modelSupportsKeepThinking).toBeUndefined()
      expect(Object.hasOwn(unknownSummary, "modelSupportsKeepThinking")).toBe(false)
    } finally {
      stop?.()
      Date.now = realNow
    }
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
