/**
 * Tests for the disk-only summary renderer and its helpers (SPEC 5.1).
 *
 * Strategy: write a fake memory.md and memory.summary.md to a temp dir,
 * call renderSummaryFromDisk, and assert the state, text and dirty flag.
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import { DEFAULT_MEMORY_CONFIG, type MemorySummaryParams } from "./memory-config.ts"
import {
  atomicWrite,
  clearAllDirty,
  entryBodyHash8,
  formatSummaryHeader,
  headlineOf,
  isDirty,
  markDirty,
  parseSummaryHeader,
  renderPendingSection,
  renderSummaryFromDisk,
  SUMMARY_HEADER_VERSION,
  stripSummaryHeader,
  summaryPathFor,
} from "./summary-refresh.ts"

const tempDirs: string[] = []
function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "summary-refresh-test-"))
  tempDirs.push(d)
  return d
}
afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()
    if (d) {
      try {
        rmSync(d, { recursive: true, force: true })
      } catch {}
    }
  }
  clearAllDirty()
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mkBullet(id: string, ts: string | null, body: string): string {
  if (ts === null) return `- ${body}`
  return `- [#${id}] [${ts}] ${body}`
}

function bulletBody(id: string, i: number): string {
  return `body for bullet ${id}: `.padEnd(120, "x") + ` ${i}`
}

function memoryText(ids: string[], bodyOf: (id: string, i: number) => string = bulletBody): string {
  return ids.map((id, i) => mkBullet(id, "2026-05-01T00:00:00-04:00", bodyOf(id, i))).join("\n")
}

/**
 * Build a v2 summary file matched to `memoryContent` for the given
 * covered ids. `sourceSha` overrides the source hash (to simulate a
 * changed memory.md).
 */
function summaryText(
  memoryContent: string,
  ids: string[],
  opts: { bodyOf?: (id: string, i: number) => string; sourceSha?: string } = {},
): string {
  const bodyOf = opts.bodyOf ?? bulletBody
  const entries: Record<string, string> = {}
  for (const id of ids) entries[id] = entryBodyHash8(bodyOf(id, ids.indexOf(id)))
  const sourceSha =
    opts.sourceSha ?? createHash("sha256").update(Buffer.from(memoryContent, "utf-8")).digest("hex")
  const header = formatSummaryHeader({
    sourceSha256: sourceSha,
    entries,
    strategy: "side-call",
    model: "anthropic/claude-haiku",
    generatedAt: "2026-05-01T00:00:00.000Z",
  })
  return `${header}## Summary\n\n- takeaway. Sources: #${ids[0] ?? "none"}\n`
}

// Test config tuned so tests are fast.
const CFG: MemorySummaryParams = {
  ...DEFAULT_MEMORY_CONFIG.summary,
  minBullets: 5,
  minBytes: 100,
}

const IDS = ["b0", "b1", "b2", "b3", "b4", "b5"]

// ---------------------------------------------------------------------------
// Header v2
// ---------------------------------------------------------------------------

describe("header v2", () => {
  it("formatSummaryHeader -> parseSummaryHeader round-trips", () => {
    const header = formatSummaryHeader({
      sourceSha256: "abc123",
      entries: { b0: "11111111", "legacy:deadbeef0000": "22222222" },
      strategy: "cold-fork",
      model: "anthropic/claude-sonnet",
      generatedAt: "2026-05-14T03:45:00.000Z",
    })
    expect(header.startsWith("<!-- memory-summary v2\n")).toBe(true)
    const parsed = parseSummaryHeader(header + "\n## Body\n")
    expect(parsed).not.toBeNull()
    if (!parsed || parsed.kind !== "v2") throw new Error("expected v2")
    expect(parsed.version).toBe(SUMMARY_HEADER_VERSION)
    expect(parsed.sourceSha256).toBe("abc123")
    expect(parsed.entries).toEqual({ b0: "11111111", "legacy:deadbeef0000": "22222222" })
    expect(parsed.strategy).toBe("cold-fork")
    expect(parsed.model).toBe("anthropic/claude-sonnet")
    expect(parsed.generatedAt).toBe("2026-05-14T03:45:00.000Z")
  })

  it("strips the v2 header from the body", () => {
    const content = `${formatSummaryHeader({
      sourceSha256: "h",
      entries: {},
      strategy: "side-call",
      model: "p/m",
      generatedAt: "2026-05-14T03:45:00.000Z",
    })}## Body\n- x\n`
    expect(stripSummaryHeader(content)).toBe("## Body\n- x\n")
  })

  it("parses a legacy regen-cutoff header", () => {
    const parsed = parseSummaryHeader(
      "<!-- regen-cutoff: 2026-05-14T03:45:00.123-04:00 -->\n\n## x",
    )
    expect(parsed).toEqual({ kind: "legacy-cutoff", cutoff: "2026-05-14T03:45:00.123-04:00" })
  })

  it("returns null when no header", () => {
    expect(parseSummaryHeader("just some markdown")).toBeNull()
    expect(parseSummaryHeader("")).toBeNull()
  })

  it("strips a legacy cutoff header", () => {
    expect(
      stripSummaryHeader("<!-- regen-cutoff: 2026-05-14T00:00:00Z -->\n\n## stuff\nbody"),
    ).toBe("## stuff\nbody")
    expect(stripSummaryHeader("## stuff\nbody")).toBe("## stuff\nbody")
  })

  it("entryBodyHash8 is 8 hex chars of sha256 of the trimmed body", () => {
    const expected = createHash("sha256").update("hello body").digest("hex").slice(0, 8)
    expect(entryBodyHash8("  hello body  ")).toBe(expected)
    expect(entryBodyHash8("hello body")).toMatch(/^[0-9a-f]{8}$/)
  })
})

// ---------------------------------------------------------------------------
// Headline helpers
// ---------------------------------------------------------------------------

describe("headlineOf", () => {
  it("returns short bodies as-is", () => {
    expect(headlineOf("short body")).toBe("short body")
  })

  it("returns the first sentence when present", () => {
    const body =
      "The compositor caps blank lines at 3. Otherwise the agent's status row drifts up. Tests at src/ui/compositor.test.ts."
    const out = headlineOf(body)
    expect(out).toBe("The compositor caps blank lines at 3.")
  })

  it("hard-truncates with ellipsis when no sentence boundary in range", () => {
    const body = "x".repeat(200)
    const out = headlineOf(body, 100)
    expect(out.length).toBeLessThanOrEqual(101)
    expect(out.endsWith("…")).toBe(true)
  })

  it("backs off to a word boundary if one exists in the second half", () => {
    const body = "word word word word word word word word word word word word word word"
    const out = headlineOf(body, 30)
    // No trailing space before the ellipsis.
    expect(out.endsWith(" …")).toBe(false)
    expect(out.endsWith("…")).toBe(true)
    // Output should not exceed maxChars + 1 (for the ellipsis).
    expect(out.length).toBeLessThanOrEqual(31)
    // Should end on a full word, not mid-word.
    expect(out).toMatch(/word…$/)
  })
})

describe("renderPendingSection", () => {
  it("returns empty string when pending is empty", () => {
    expect(renderPendingSection([])).toBe("")
  })

  it("renders a markdown section with #id · headline lines", () => {
    const out = renderPendingSection([
      {
        id: "abc-123",
        ts: "2026-05-14T00:00:00-04:00",
        sid: null,
        body: "First lesson learned.",
        isLegacy: false,
        raw: "",
      },
    ])
    expect(out).toContain("### Recent saves (not yet in summary)")
    expect(out).toContain("- #abc-123 · First lesson learned.")
  })
})

describe("summaryPathFor", () => {
  it("appends '.summary' before the .md extension", () => {
    expect(summaryPathFor("/home/u/.minimal-agent/memory.md")).toBe(
      "/home/u/.minimal-agent/memory.summary.md",
    )
    expect(summaryPathFor("/x/projects/foo/bar/memory.md")).toBe(
      "/x/projects/foo/bar/memory.summary.md",
    )
  })
})

describe("atomicWrite", () => {
  it("writes the file in one rename and leaves no tmp file", () => {
    const dir = makeTempDir()
    const path = join(dir, "memory.summary.md")
    atomicWrite(path, "hello\n")
    expect(readFileSync(path, "utf-8")).toBe("hello\n")
    expect(existsSync(`${path}.tmp-${process.pid}`)).toBe(false)
  })

  it("removes the tmp file and rethrows when the rename fails", () => {
    const dir = makeTempDir()
    // The target is a non-empty directory, so the rename throws.
    const path = join(dir, "target")
    mkdirSync(join(path, "child"), { recursive: true })
    expect(() => atomicWrite(path, "hello\n")).toThrow()
    expect(existsSync(`${path}.tmp-${process.pid}`)).toBe(false)
  })
})

describe("dirty marker", () => {
  it("marks, reads and clears a scope key", () => {
    const s = { scope: "global" as const, cwd: "/p", sid: "s1" }
    expect(isDirty(s)).toBe(false)
    markDirty(s)
    expect(isDirty(s)).toBe(true)
    expect(isDirty({ ...s, cwd: "/other" })).toBe(false)
    clearAllDirty()
    expect(isDirty(s)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// renderSummaryFromDisk: outcomes
// ---------------------------------------------------------------------------

describe("renderSummaryFromDisk: short-circuits", () => {
  it("returns no-memory when memory file is absent", () => {
    const dir = makeTempDir()
    const r = renderSummaryFromDisk({
      memoryPath: join(dir, "memory.md"),
      summaryPath: join(dir, "memory.summary.md"),
      cfg: CFG,
    })
    expect(r).toEqual({ text: "", state: "no-memory", dirty: false })
  })

  it("returns empty when memory file is empty", () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, "memory.md"), "  \n \n")
    const r = renderSummaryFromDisk({
      memoryPath: join(dir, "memory.md"),
      summaryPath: join(dir, "memory.summary.md"),
      cfg: CFG,
    })
    expect(r).toEqual({ text: "", state: "empty", dirty: false })
  })

  it("returns verbatim when below minBullets threshold", () => {
    const dir = makeTempDir()
    const mem = memoryText(IDS.slice(0, 3))
    writeFileSync(join(dir, "memory.md"), mem)
    const r = renderSummaryFromDisk({
      memoryPath: join(dir, "memory.md"),
      summaryPath: join(dir, "memory.summary.md"),
      cfg: CFG,
    })
    expect(r.state).toBe("below-threshold")
    expect(r.dirty).toBe(false)
    expect(r.text).toBe(mem)
  })

  it("returns verbatim when below minBytes threshold", () => {
    const dir = makeTempDir()
    // 6 bullets clear minBullets=5, but the file (~900 bytes) is under
    // a high minBytes setting.
    const mem = memoryText(IDS)
    writeFileSync(join(dir, "memory.md"), mem)
    const r = renderSummaryFromDisk({
      memoryPath: join(dir, "memory.md"),
      summaryPath: join(dir, "memory.summary.md"),
      cfg: { ...CFG, minBytes: 100_000 },
    })
    expect(r.state).toBe("below-threshold")
    expect(r.text).toBe(mem.trim())
  })
})

describe("renderSummaryFromDisk: staleness (SPEC 7 plugin test 2)", () => {
  it("same hash: fresh, summary body only", () => {
    const dir = makeTempDir()
    const mem = memoryText(IDS)
    writeFileSync(join(dir, "memory.md"), mem)
    writeFileSync(join(dir, "memory.summary.md"), summaryText(mem, IDS))
    const r = renderSummaryFromDisk({
      memoryPath: join(dir, "memory.md"),
      summaryPath: join(dir, "memory.summary.md"),
      cfg: CFG,
    })
    expect(r.state).toBe("fresh")
    expect(r.dirty).toBe(false)
    expect(r.text).toBe("## Summary\n\n- takeaway. Sources: #b0")
    expect(r.text).not.toContain("Recent saves")
  })

  it("new entry: summary body plus Recent saves headline", () => {
    const dir = makeTempDir()
    // The summary covers b0..b4, made from the 5-entry file. Then b5 is saved.
    const before = memoryText(IDS.slice(0, 5))
    writeFileSync(join(dir, "memory.summary.md"), summaryText(before, IDS.slice(0, 5)))
    writeFileSync(join(dir, "memory.md"), memoryText(IDS))
    const r = renderSummaryFromDisk({
      memoryPath: join(dir, "memory.md"),
      summaryPath: join(dir, "memory.summary.md"),
      cfg: CFG,
    })
    expect(r.state).toBe("new-entries")
    expect(r.dirty).toBe(false)
    expect(r.text).toContain("## Summary")
    expect(r.text).toContain("### Recent saves (not yet in summary)")
    expect(r.text).toContain("#b5")
    expect(r.text).not.toContain("#b0 ·")
  })

  it("edited entry: stale-edited, empty text, dirty", () => {
    const dir = makeTempDir()
    const mem = memoryText(IDS)
    writeFileSync(join(dir, "memory.md"), mem)
    writeFileSync(join(dir, "memory.summary.md"), summaryText(mem, IDS))
    // Edit a covered entry body.
    const edited = memoryText(IDS, (id, i) =>
      id === "b2" ? "totally different body" : bulletBody(id, i),
    )
    writeFileSync(join(dir, "memory.md"), edited)
    const r = renderSummaryFromDisk({
      memoryPath: join(dir, "memory.md"),
      summaryPath: join(dir, "memory.summary.md"),
      cfg: CFG,
    })
    expect(r).toEqual({ text: "", state: "stale-edited", dirty: true })
  })

  it("removed entry: stale-edited, empty text, dirty", () => {
    const dir = makeTempDir()
    const mem = memoryText(IDS)
    writeFileSync(join(dir, "memory.md"), mem)
    writeFileSync(join(dir, "memory.summary.md"), summaryText(mem, IDS))
    // Remove covered entry b3 (5 bullets remain, above minBullets).
    const removed = memoryText(IDS.filter((id) => id !== "b3"))
    writeFileSync(join(dir, "memory.md"), removed)
    const r = renderSummaryFromDisk({
      memoryPath: join(dir, "memory.md"),
      summaryPath: join(dir, "memory.summary.md"),
      cfg: CFG,
    })
    expect(r).toEqual({ text: "", state: "stale-edited", dirty: true })
  })

  it("no summary file: no-summary, empty text, dirty", () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, "memory.md"), memoryText(IDS))
    const r = renderSummaryFromDisk({
      memoryPath: join(dir, "memory.md"),
      summaryPath: join(dir, "memory.summary.md"),
      cfg: CFG,
    })
    expect(r).toEqual({ text: "", state: "no-summary", dirty: true })
  })

  it("legacy regen-cutoff summary: no-summary, empty text, dirty", () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, "memory.md"), memoryText(IDS))
    writeFileSync(
      join(dir, "memory.summary.md"),
      "<!-- regen-cutoff: 2026-05-01T00:00:00+00:00 -->\n\n## Old\n- x\n",
    )
    const r = renderSummaryFromDisk({
      memoryPath: join(dir, "memory.md"),
      summaryPath: join(dir, "memory.summary.md"),
      cfg: CFG,
    })
    expect(r).toEqual({ text: "", state: "no-summary", dirty: true })
  })
})
