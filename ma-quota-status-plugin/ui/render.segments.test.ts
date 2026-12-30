/**
 * Config-driven status-bar segment ordering + visibility.
 *
 * @module quota-status/render.segments.test
 */

import { describe, expect, it } from "bun:test"

import { stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"

import type { QuotaWindow, SessionTokens } from "./host-types.ts"
import {
  DEFAULT_SEGMENT_ORDER,
  normalizeSegmentOrder,
  renderQuotaFooter,
  renderQuotaParts,
} from "./render.ts"

const TOKENS: SessionTokens = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheCreate: 0,
  total: 0,
  turns: 0,
  contextSize: 24_000,
  contextSizeEstimated: false,
}

const WINDOWS: QuotaWindow[] = [
  { id: "5h", utilization: 0.21 },
  { id: "7d", utilization: 0.08 },
]

const baseOpts = {
  contextWindow: 200_000,
  effort: "high",
  modelLabel: "anth-4.8",
  sid: "5d7ee448",
} as const

describe("renderQuotaParts", () => {
  it("offers styled readings without applying host layout or identity", () => {
    const windows = [{ ...WINDOWS[0]!, resetAtMs: 60_000 }, WINDOWS[1]!]
    const opts = { ...baseOpts, now: () => 0, showOverage: true, overage: { active: false } }
    const before = structuredClone(windows)
    const parts = renderQuotaParts(windows, TOKENS, {
      ...opts,
      name: "Jacob",
      cols: 0,
      segments: ["sid"],
    })
    expect(windows).toEqual(before)
    expect(parts.map((p) => p.role)).toEqual(["quota", "quota", "extra", "context", "model"])
    expect(parts.map((p) => p.variants[0]).join("    ")).toBe(
      renderQuotaFooter(windows, TOKENS, { ...opts, sid: undefined })!,
    )
    expect(parts.map((p) => stripAnsi(p.variants.at(-1)!))).toEqual([
      "5h 21%",
      "7d 8%",
      "overage off",
      "ctx 24k",
      "anth-4.8",
    ])
    for (const { role, variants } of parts) {
      const widths = variants.map((s) => Bun.stringWidth(stripAnsi(s)))
      for (let i = 1; i < widths.length; i++) expect(widths[i]!).toBeLessThan(widths[i - 1]!)
      if (role === "quota" || role === "context") {
        expect(stripAnsi(variants[0]!)).toMatch(/[█▏▎▍▌▋▊▉░]{8}/)
        expect(stripAnsi(variants[1]!)).toMatch(/ [█▏▎▍▌▋▊▉░]{4,7} /)
      }
    }
  })

  it("keeps the supplied model tag intact even at the shortest effort setting", () => {
    const modelLabel = "oai-6.3-astra"
    const variants = (effort?: string, label?: string) =>
      renderQuotaParts([], TOKENS, {
        showSession: false,
        effort,
        modelLabel: label,
      })[0]!.variants.map((s) => stripAnsi(s))
    expect(variants("high", modelLabel)).toEqual([
      "oai-6.3-astra:high",
      "oai-6.3-astra:hi",
      modelLabel,
    ])
    expect(variants("max", modelLabel)).toEqual(["oai-6.3-astra:max", modelLabel])
    expect(variants(undefined, modelLabel)).toEqual([modelLabel])
    expect(variants("high")).toEqual(["effort high", "high", "hi"])
  })

  it("keeps context capacity, percentage and usage together without a bar", () => {
    for (const estimated of [false, true]) {
      const session = { ...TOKENS, contextSize: 562_800, contextSizeEstimated: estimated }
      const [context] = renderQuotaParts([], session, { contextWindow: 1_051_000 })
      const marker = estimated ? "~ " : ""
      expect(context!.variants.slice(2).map((s) => stripAnsi(s))).toEqual([
        `1.1M 54% ${marker}562.8k`,
        `ctx ${marker}562.8k`,
        `ctx ${marker}54%`,
      ])
    }
  })

  it("labels estimated usage without inventing a context limit or percentage", () => {
    const parts = renderQuotaParts([], { ...TOKENS, contextSizeEstimated: true })
    expect(parts.map((p) => p.role)).toEqual(["context"])
    expect(parts[0]!.variants.map((s) => stripAnsi(s))).toEqual(["ctx ~ 24k"])
  })

  it("omits disabled or absent readings and avoids duplicate model variants", () => {
    const opts = { showSession: false, overage: { active: false } }
    expect(renderQuotaParts([], TOKENS, opts)).toEqual([])
    const parts = renderQuotaParts([], TOKENS, {
      ...opts,
      showOverage: true,
      overage: { active: true },
      modelLabel: "auto",
    })
    expect(parts.map((p) => p.role)).toEqual(["model"])
    expect(parts[0]!.variants.map((s) => stripAnsi(s))).toEqual(["auto"])
  })
})

function order(out: string): { quota: number; context: number; model: number; sid: number } {
  const s = stripAnsi(out)
  return {
    quota: s.indexOf("5h"),
    context: s.indexOf("k"), // session token count ends with k/M; rough anchor
    model: s.indexOf("anth-4.8"),
    sid: s.indexOf("5d7ee448"),
  }
}

describe("normalizeSegmentOrder", () => {
  it("defaults when undefined/empty", () => {
    expect(normalizeSegmentOrder()).toEqual([...DEFAULT_SEGMENT_ORDER])
    expect(normalizeSegmentOrder([])).toEqual([...DEFAULT_SEGMENT_ORDER])
  })
  it("drops unknown ids and dedupes, preserving order", () => {
    expect(normalizeSegmentOrder(["sid", "bogus", "quota", "sid"])).toEqual(["sid", "quota"])
  })
  it("falls back to default when all ids are invalid", () => {
    expect(normalizeSegmentOrder(["nope", "zzz"])).toEqual([...DEFAULT_SEGMENT_ORDER])
  })
})

describe("renderQuotaFooter — configurable segments", () => {
  it("default order is quota → context → model → sid", () => {
    const out = renderQuotaFooter(WINDOWS, TOKENS, { ...baseOpts, cols: 200 })!
    const o = order(out)
    expect(o.quota).toBeGreaterThanOrEqual(0)
    expect(o.quota).toBeLessThan(o.model)
    expect(o.model).toBeLessThan(o.sid)
  })

  it("honors a custom order (sid → model → quota)", () => {
    const out = renderQuotaFooter(WINDOWS, TOKENS, {
      ...baseOpts,
      cols: 200,
      segments: ["sid", "model", "quota"],
    })!
    const s = stripAnsi(out)
    expect(s.indexOf("5d7ee448")).toBeLessThan(s.indexOf("anth-4.8"))
    expect(s.indexOf("anth-4.8")).toBeLessThan(s.indexOf("5h"))
  })

  it("hides segments not listed (quota-only)", () => {
    const out = renderQuotaFooter(WINDOWS, TOKENS, {
      ...baseOpts,
      cols: 200,
      segments: ["quota"],
    })!
    const s = stripAnsi(out)
    expect(s).toContain("5h")
    expect(s).not.toContain("anth-4.8") // model hidden
    expect(s).not.toContain("5d7ee448") // sid hidden
  })

  it("a provider with no quota windows renders context-only (capability-adaptive)", () => {
    const out = renderQuotaFooter([], TOKENS, {
      contextWindow: 200_000,
      cols: 200,
      segments: ["quota", "context"],
    })!
    const s = stripAnsi(out)
    expect(s).not.toContain("5h") // no quota segment (no windows)
    expect(s).toContain("k") // context token count present
  })

  it("unknown ids in the list are ignored (lenient)", () => {
    const out = renderQuotaFooter(WINDOWS, TOKENS, {
      ...baseOpts,
      cols: 200,
      segments: ["quota", "typo", "sid"],
    })!
    const s = stripAnsi(out)
    expect(s).toContain("5h")
    expect(s).toContain("5d7ee448")
    expect(s).not.toContain("anth-4.8") // model not listed
  })
})

describe("renderQuotaFooter — host-reserved width (full-line budget)", () => {
  // The handler computes `cols: terminalCols - footerReservedWidth` before
  // calling the renderer. These tests pin the CONTRACT that makes the bars
  // shrink as soon as the whole painted line (slot content + host-appended
  // tail block) would stop fitting — not only when the bare line overflows.

  it("bars stay at max width when the bare line fits cols", () => {
    const wide = renderQuotaFooter(WINDOWS, TOKENS, { ...baseOpts, cols: 120 })!
    const s = stripAnsi(wide)
    // Full-width bar run present (8-cell quota bars).
    expect(s).toMatch(/5h [█▏▎▍▌▋▊▉░]{8}/)
  })

  it("bars shrink when the caller passes a reduced budget (reserved width)", () => {
    // Same data; only the budget differs. With a reservation of, say, 20
    // cells for a tps tail + LSP badge, a 100-col terminal behaves like an
    // 80-col one and the ladder must walk further down.
    const bare = renderQuotaFooter(WINDOWS, TOKENS, { ...baseOpts, cols: 100 })!
    const reserved = renderQuotaFooter(WINDOWS, TOKENS, {
      ...baseOpts,
      cols: 100 - 20,
    })!
    const sb = stripAnsi(bare)
    const sr = stripAnsi(reserved)
    // The reserved-budget line is strictly leaner.
    expect(sr.length).toBeLessThan(sb.length)
    // And both still respect their own budgets (Rule 3 invariant).
    expect(sb.length).toBeLessThanOrEqual(100)
    expect(sr.length).toBeLessThanOrEqual(80)
  })

  it("the reduced-budget line never exceeds its usable width at any reservation", () => {
    // Sweep reservations from 0 to 40 cells against a fixed terminal:
    // every rendered form must fit within (cols - reservation).
    for (let resv = 0; resv <= 40; resv += 5) {
      const out = stripAnsi(renderQuotaFooter(WINDOWS, TOKENS, { ...baseOpts, cols: 90 - resv })!)
      expect(out.length).toBeLessThanOrEqual(90 - resv)
    }
  })
})
