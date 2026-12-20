/**
 * Tests for the inject-mode strategy switch in {@link loadMemories}.
 *
 * Coverage:
 *   1. inject="none": empty string, no file reads.
 *   2. inject="verbatim": the full memory.md under a section header.
 *   3. inject="summary": reads the summary file from disk only (no LLM call),
 *      and falls back to the latest bullets when the summary is not usable.
 *   4. inject="latest" (default): the N newest bullets per scope.
 *
 * Legacy verbatim-mode tests with file-on-disk fixtures live in
 * `memory.test.ts` ("memory: load fragment" describe block). This file
 * focuses on the strategy dispatch + summary branch.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { PromptFragmentContext } from "../lib/host-types.ts"
import { DEFAULT_MEMORY_CONFIG, type MemoryConfig } from "../lib/memory-config.ts"
import {
  clearAllDirty,
  entryBodyHash8,
  formatSummaryHeader,
  isDirty,
  type renderSummaryFromDisk,
} from "../lib/summary-refresh.ts"

import loadMemories, { globalMemoryPath, resetLoadWarnings } from "./load.ts"

const tempDirs: string[] = []
function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "load-handler-test-"))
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
})

/**
 * Make a temp dir and point `process.env.HOME` at it. Every test calls
 * this before it resolves a memory path, so no test reads or writes the
 * real `~/.minimal-agent` tree. The `beforeEach` below clears
 * `MINIMAL_AGENT_HOME` and sets a default sandbox HOME, and the
 * `afterEach` restores both.
 */
function useTempHome(): string {
  const home = makeTempDir()
  process.env.HOME = home
  return home
}

function makeCtx(home: string, cwd: string): PromptFragmentContext {
  const noop = () => {}
  return {
    packageDir: "/fake/plugin",
    cwd,
    env: { HOME: home, MINIMAL_AGENT_MEMORY_NAMESPACE: "loadtest" },
    sessionId: "test-session",
    abort: new AbortController().signal,
    stderr: process.stderr as NodeJS.WriteStream,
    log: {
      emergency: noop,
      alert: noop,
      critical: noop,
      error: noop,
      warn: noop,
      notice: noop,
      info: noop,
      debug: noop,
    },
  }
}

/**
 * Prime the file layout under `<home>/.minimal-agent/namespaces/loadtest/...`
 *: matches what `globalMemoryPath` / `projectMemoryPath` resolve to when
 * `MINIMAL_AGENT_MEMORY_NAMESPACE=loadtest` is set in the env.
 *
 * We use a namespace so the helper paths don't accidentally touch the
 * user's real memory files. The namespace env var is read at every path
 * resolution (per `store.ts`), so setting it via `process.env` before
 * each test is sufficient.
 */
function primeNamespaced(home: string, cwd: string, opts: { global?: string; project?: string }) {
  process.env.HOME = home
  const ns = "loadtest"
  if (opts.global !== undefined) {
    const dir = join(home, ".minimal-agent", "namespaces", ns)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "memory.md"), opts.global)
  }
  if (opts.project !== undefined) {
    const rel = cwd.replace(/^\/+/, "")
    const dir = join(home, ".minimal-agent", "namespaces", ns, "projects", rel)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "memory.md"), opts.project)
  }
}

const ORIGINAL_NAMESPACE = process.env.MINIMAL_AGENT_MEMORY_NAMESPACE
const ORIGINAL_HOME = process.env.HOME
const ORIGINAL_MA_HOME = process.env.MINIMAL_AGENT_HOME

beforeEach(() => {
  // These tests redirect the data tree via `process.env.HOME`. An
  // inherited MINIMAL_AGENT_HOME (the harness exports one) would win
  // over HOME in the store's home resolver and route reads at the
  // user's real ~/.minimal-agent, so clear it for the duration.
  delete process.env.MINIMAL_AGENT_HOME
  // Point HOME at a sandbox before the test body runs. A test that sets
  // the namespace and resolves a path before it calls `useTempHome` then
  // still lands in a temp dir, not in the real ~/.minimal-agent.
  process.env.HOME = makeTempDir()
  // The strategy-off warning is once per process. Reset it so each test
  // starts from a known state.
  resetLoadWarnings()
  clearAllDirty()
})

afterEach(() => {
  if (ORIGINAL_NAMESPACE === undefined) {
    delete process.env.MINIMAL_AGENT_MEMORY_NAMESPACE
  } else {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = ORIGINAL_NAMESPACE
  }
  if (ORIGINAL_HOME === undefined) delete process.env.HOME
  else process.env.HOME = ORIGINAL_HOME
  if (ORIGINAL_MA_HOME === undefined) delete process.env.MINIMAL_AGENT_HOME
  else process.env.MINIMAL_AGENT_HOME = ORIGINAL_MA_HOME
})

/** Build a config with the given inject mode + summary defaults. */
function cfgWith(inject: MemoryConfig["inject"]): MemoryConfig {
  return {
    ...DEFAULT_MEMORY_CONFIG,
    inject,
    summary: { ...DEFAULT_MEMORY_CONFIG.summary, minBullets: 5, minBytes: 100, dirtyBullets: 2 },
  }
}

// ---------------------------------------------------------------------------
// inject="none": default
// ---------------------------------------------------------------------------

describe("loadMemories: inject='none' (default)", () => {
  it("returns empty string even when memory files have content", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    primeNamespaced(home, cwd, { global: "- global bullet", project: "- project bullet" })

    const out = await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfgWith("none"),
    })
    expect(out).toBe("")
  })

  it("does NOT invoke the disk renderer in 'none' mode", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    primeNamespaced(home, cwd, { global: "- bullet" })

    let called = false
    const fakeRender: typeof renderSummaryFromDisk = () => {
      called = true
      return { text: "should not run", state: "fresh", dirty: false }
    }
    await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfgWith("none"),
      renderSummaryFromDisk: fakeRender,
    })
    expect(called).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// inject="verbatim": legacy opt-in
// ---------------------------------------------------------------------------

describe("loadMemories: inject='verbatim'", () => {
  it("emits both scope sections when both files exist", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    primeNamespaced(home, cwd, {
      global: "- global bullet",
      project: "- project bullet",
    })

    const out = await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfgWith("verbatim"),
    })
    expect(out).toContain("## Saved memories")
    expect(out).toContain("### Global")
    expect(out).toContain("- global bullet")
    expect(out).toContain("### Project")
    expect(out).toContain("- project bullet")
  })

  it("includes the legacy freshness disclaimer", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    primeNamespaced(home, cwd, { global: "- bullet" })

    const out = await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfgWith("verbatim"),
    })
    expect(out).toContain("Entries at session start.")
    expect(out).toContain("MemoryTool")
  })

  it("does NOT include the summary-mode explanatory header", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    primeNamespaced(home, cwd, { global: "- bullet" })

    const out = await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfgWith("verbatim"),
    })
    expect(out).not.toContain("A summary of the entries.")
  })

  it("returns empty string when both files are absent", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    const out = await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfgWith("verbatim"),
    })
    expect(out).toBe("")
  })
})

// ---------------------------------------------------------------------------
// inject="summary": opt-in (LLM-driven)
// ---------------------------------------------------------------------------

describe("loadMemories: inject='summary' (disk only)", () => {
  it("calls renderSummaryFromDisk with the right per-scope args", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    primeNamespaced(home, cwd, { global: "- global bullet", project: "- project bullet" })
    const calls: Array<{ memoryPath: string; summaryPath: string }> = []
    const fakeRender: typeof renderSummaryFromDisk = (opts) => {
      calls.push({ memoryPath: opts.memoryPath, summaryPath: opts.summaryPath })
      const which = opts.memoryPath.includes("/projects/") ? "project" : "global"
      return { text: `summary for ${which}`, state: "fresh", dirty: false }
    }
    const out = await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfgWith("summary"),
      renderSummaryFromDisk: fakeRender,
    })
    expect(calls.length).toBe(2)
    expect(calls[0].memoryPath).toMatch(/memory\.md$/)
    expect(calls[0].summaryPath).toMatch(/memory\.summary\.md$/)
    expect(calls[1].memoryPath).toMatch(/projects\/.+\/memory\.md$/)
    expect(out).toContain("### Global")
    expect(out).toContain("summary for global")
    expect(out).toContain("### Project")
    expect(out).toContain("summary for project")
  })

  it("includes the summary-mode explanatory header", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    primeNamespaced(home, cwd, { global: "- bullet" })
    const out = await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfgWith("summary"),
      renderSummaryFromDisk: () => ({
        text: "## Cluster\n- t. Sources: #a",
        state: "fresh",
        dirty: false,
      }),
    })
    expect(out).toContain("A summary of the entries.")
    expect(out).toContain("Use `MemoryTool` with `read` and an id")
  })

  it("falls back to latest when the summary is missing (dirty empty text)", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    primeNamespaced(home, cwd, {
      global: "- [#g-001] [2026-06-20T10:00:00-04:00] global lesson",
      project: "- [#p-001] [2026-06-20T10:00:00-04:00] project lesson",
    })
    const out = await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfgWith("summary"),
      renderSummaryFromDisk: () => ({ text: "", state: "no-summary", dirty: true }),
    })
    // Disk renderer returned no text, so latest formatting applies.
    expect(out).toContain("### Global (latest 1 of 1, ")
    expect(out).toContain("### Project (latest 1 of 1, ")
    expect(out).toContain("#g-001")
  })

  it("omits scopes with no memory file", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    primeNamespaced(home, cwd, { project: "- only project" })
    const out = await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfgWith("summary"),
      renderSummaryFromDisk: () => ({ text: "", state: "no-memory", dirty: false }),
    })
    expect(out).not.toContain("### Global")
    expect(out).not.toContain("### Project")
  })

  it("returns empty string when both scopes are absent", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    const out = await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfgWith("summary"),
    })
    expect(out).toBe("")
  })

  it("forwards the summary params slice to renderSummaryFromDisk", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    primeNamespaced(home, cwd, { global: "- bullet" })

    let seenCfg: unknown = null
    const cfg = cfgWith("summary")
    await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfg,
      renderSummaryFromDisk: (opts) => {
        seenCfg = opts.cfg
        return { text: "x", state: "fresh", dirty: false }
      },
    })
    expect(seenCfg).toEqual(cfg.summary)
  })

  describe("SPEC 7 plugin test 1: summary file plus a changed memory.md, no LLM call", () => {
    /** Host stubs that throw when the fragment touches any LLM capability. */
    function throwingHost(calls: string[]): never {
      const fail = (name: string) => () => {
        calls.push(name)
        throw new Error(`${name} must not be called`)
      }
      return {
        llm: { complete: fail("llm.complete"), request: fail("llm.request") },
        llmFork: fail("llmFork"),
        models: { utilityFor: fail("models.utilityFor") },
      } as never
    }

    const BODY = (i: number) => `${"body ".repeat(20)}${i}`
    const line = (i: number, body = BODY(i)) => `- [#g-${i}] [2026-06-20T10:00:0${i}-04:00] ${body}`

    /**
     * Write a 6-entry memory.md and a v2 summary that covers all 6, with
     * real body hashes. Returns the global memory path.
     */
    function primeCoveredSummary(): string {
      const gp = globalMemoryPath()
      mkdirSync(join(gp, ".."), { recursive: true })
      writeFileSync(gp, Array.from({ length: 6 }, (_, i) => line(i)).join("\n"))
      const entries: Record<string, string> = {}
      for (let i = 0; i < 6; i++) entries[`g-${i}`] = entryBodyHash8(BODY(i))
      const header = formatSummaryHeader({
        sourceSha256: "0".repeat(64),
        entries,
        strategy: "side-call",
        model: "p/m",
        generatedAt: "2026-06-20T10:00:00Z",
      })
      writeFileSync(
        join(gp, "..", "memory.summary.md"),
        `${header}## Old summary\n- old. Sources: #g-0\n`,
      )
      return gp
    }

    it("new entry: renders the summary body plus Recent saves, no LLM call", async () => {
      process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
      const home = useTempHome()
      const cwd = "/Users/x/proj"
      const gp = primeCoveredSummary()
      writeFileSync(gp, `${Array.from({ length: 7 }, (_, i) => line(i)).join("\n")}\n`)
      const ctx = makeCtx(home, cwd)
      const calls: string[] = []
      ctx.host = throwingHost(calls)
      const out = await loadMemories(ctx, { loadConfig: () => cfgWith("summary") })
      expect(calls).toEqual([])
      expect(out).toContain("A summary of the entries.")
      expect(out).toContain("## Old summary")
      expect(out).toContain("### Recent saves (not yet in summary)")
      expect(out).toContain("#g-6")
      expect(isDirty({ scope: "global", cwd, sid: "test-session" })).toBe(false)
    })

    it("edited entry: falls back to latest and marks the scope dirty, no LLM call", async () => {
      process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
      const home = useTempHome()
      const cwd = "/Users/x/proj"
      const gp = primeCoveredSummary()
      const edited = Array.from({ length: 6 }, (_, i) =>
        i === 0 ? line(0, "edited body") : line(i),
      )
      writeFileSync(gp, edited.join("\n"))
      const ctx = makeCtx(home, cwd)
      const calls: string[] = []
      ctx.host = throwingHost(calls)
      const out = await loadMemories(ctx, { loadConfig: () => cfgWith("summary") })
      expect(calls).toEqual([])
      expect(out).toContain("A summary of the entries.")
      expect(out).toContain("### Global (latest 6 of 6, ")
      expect(out).not.toContain("## Old summary")
      expect(isDirty({ scope: "global", cwd, sid: "test-session" })).toBe(true)
    })
  })

  it("warns once when inject is summary and the strategy chain is off", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    primeNamespaced(home, cwd, { global: "- bullet" })
    const ctx = makeCtx(home, cwd)
    const warnings: string[] = []
    ctx.log.warn = (source) => {
      warnings.push(source)
    }
    const cfg = { ...cfgWith("summary"), summary: { ...cfgWith("summary").summary, strategy: "" } }
    const deps = { loadConfig: () => cfg, env: {} as NodeJS.ProcessEnv }
    await loadMemories(ctx, deps)
    await loadMemories(ctx, deps)
    expect(warnings.filter((w) => w === "memory.summary_strategy_off").length).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// inject="latest": default (top-N injection, formatted as MemoryTool.list)
// ---------------------------------------------------------------------------

/** Helper: build properly-formatted bullet lines for memory file fixtures. */
function bulletLine(id: string, ts: string, body: string): string {
  return `- [#${id}] [${ts}] ${body}`
}

describe("loadMemories: inject='latest'", () => {
  it("injects both scopes formatted as MemoryTool.list output", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    primeNamespaced(home, cwd, {
      global: [
        bulletLine("g-001", "2026-06-20T10:00:00-04:00", "global bullet one"),
        bulletLine("g-002", "2026-06-20T11:00:00-04:00", "global bullet two"),
        bulletLine("g-003", "2026-06-20T12:00:00-04:00", "global bullet three"),
      ].join("\n"),
      project: [
        bulletLine("p-001", "2026-06-20T09:00:00-04:00", "project bullet one"),
        bulletLine("p-002", "2026-06-20T10:30:00-04:00", "project bullet two"),
      ].join("\n"),
    })

    const out = await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfgWith("latest"),
    })

    expect(out).toContain("## Saved memories")
    expect(out).toContain("in the `list` format. Use `MemoryTool` with `list`")
    // Global scope: should show the header from formatList
    expect(out).toContain("### Global")
    expect(out).toContain("### Global (latest 3 of 3, ")
    expect(out).not.toContain("global (3 entries)")
    expect(out).toContain("#g-001")
    expect(out).toContain("global bullet one")
    expect(out).toContain("#g-003")
    expect(out).toContain("global bullet three")
    // Project scope
    expect(out).toContain("### Project")
    expect(out).toContain("### Project (latest 2 of 2, ")
    expect(out).toContain("#p-001")
    expect(out).toContain("project bullet one")
  })

  it("omits empty scopes silently", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    // Only project has bullets; global file is absent.
    primeNamespaced(home, cwd, {
      project: bulletLine("p-001", "2026-06-20T10:00:00-04:00", "only project"),
    })

    const out = await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfgWith("latest"),
    })

    expect(out).toContain("## Saved memories")
    expect(out).not.toContain("### Global")
    expect(out).toContain("### Project")
    expect(out).toContain("### Project (latest 1 of 1, ")
    expect(out).toContain("#p-001")
  })

  it("returns empty string when both scopes are absent", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    // No primeNamespaced call: both files are absent.

    const out = await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfgWith("latest"),
    })

    expect(out).toBe("")
  })

  it("returns empty string when both files exist but are empty", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    primeNamespaced(home, cwd, { global: "", project: "" })

    const out = await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfgWith("latest"),
    })

    expect(out).toBe("")
  })

  it("respects cfg.latest.top: shows only the N most-recent bullets", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    // 7 bullets, top=3: only the 3 latest appear.
    const bullets: string[] = []
    for (let i = 1; i <= 7; i++) {
      bullets.push(
        bulletLine(
          `g-${String(i).padStart(2, "0")}`,
          `2026-06-20T0${i}:00:00-04:00`,
          `bullet ${i}`,
        ),
      )
    }
    primeNamespaced(home, cwd, { global: bullets.join("\n") })

    const cfg = cfgWith("latest")
    cfg.latest.top = 3

    const out = await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfg,
    })

    expect(out).toContain("### Global (latest 3 of 7, ")
    expect(out).not.toContain("showing 3 of 7 entries")
    // Should contain bullets 5, 6, 7 (the latest 3) but not 1-4.
    expect(out).toContain("bullet 5")
    expect(out).toContain("bullet 6")
    expect(out).toContain("bullet 7")
    expect(out).not.toContain("bullet 1")
    expect(out).not.toContain("bullet 2")
    expect(out).not.toContain("bullet 4")

    // The `list` header line ("showing 3 of 7 entries, offset 0") is
    // dropped from the fragment. The `### Global (latest 3 of 7, ...)`
    // heading gives the same counts, so the model sees that there are
    // more entries it can query.
  })

  it("when top >= total bullets, shows all without pagination hint", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    primeNamespaced(home, cwd, {
      global: [
        bulletLine("g-001", "2026-06-20T10:00:00-04:00", "one"),
        bulletLine("g-002", "2026-06-20T11:00:00-04:00", "two"),
      ].join("\n"),
    })

    const cfg = cfgWith("latest")
    cfg.latest.top = 10 // way more than the 2 bullets that exist

    const out = await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfg,
    })

    expect(out).toContain("### Global (latest 2 of 2, ")
    expect(out).not.toContain("next: MemoryTool")
  })

  it("does NOT invoke the disk renderer (summary is a separate mode)", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    primeNamespaced(home, cwd, {
      global: bulletLine("g-001", "2026-06-20T10:00:00-04:00", "test"),
    })

    let called = false
    const fakeRender: typeof renderSummaryFromDisk = () => {
      called = true
      return { text: "should not run", state: "fresh", dirty: false }
    }
    await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfgWith("latest"),
      renderSummaryFromDisk: fakeRender,
    })
    expect(called).toBe(false)
  })

  it("includes the latest-mode framing (not summary or verbatim)", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    primeNamespaced(home, cwd, {
      global: bulletLine("g-001", "2026-06-20T10:00:00-04:00", "test"),
    })

    const out = await loadMemories(makeCtx(home, cwd), {
      loadConfig: () => cfgWith("latest"),
    })

    expect(out).toContain("in the `list` format. Use `MemoryTool` with `list`")
    expect(out).not.toContain("A summary of the entries.") // not summary mode
    expect(out).not.toContain("Entries at session start.") // not verbatim mode
  })
})

// ---------------------------------------------------------------------------
// Legacy cutoff summary: no usable v2 header, falls back to latest
// ---------------------------------------------------------------------------

describe("loadMemories: legacy regen-cutoff summary", () => {
  it("treats a legacy summary as no usable summary and falls back to latest", async () => {
    process.env.MINIMAL_AGENT_MEMORY_NAMESPACE = "loadtest"
    const home = useTempHome()
    const cwd = "/Users/x/proj"
    const bullets = Array.from(
      { length: 12 },
      (_, i) =>
        `- [#b${i}] [2026-05-12T00:00:${String(i).padStart(2, "0")}+00:00] ${"x".repeat(60)}`,
    ).join("\n")
    primeNamespaced(home, cwd, { global: bullets })
    const nsDir = join(home, ".minimal-agent", "namespaces", "loadtest")
    writeFileSync(
      join(nsDir, "memory.summary.md"),
      "<!-- regen-cutoff: 2026-05-01T00:00:00+00:00 -->\n\n## Last-good\n- old. Sources: #b0\n",
    )
    const ctx = makeCtx(home, cwd)
    const out = await loadMemories(ctx, { loadConfig: () => cfgWith("summary") })
    expect(out).not.toContain("## Last-good")
    expect(out).toContain("### Global (latest 10 of 12, ")
  })
})
