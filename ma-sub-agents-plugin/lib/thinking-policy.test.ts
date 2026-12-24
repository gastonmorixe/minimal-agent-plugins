/**
 * Tests for sub-agent `thinkingHistory` latch inheritance (Phase 2 Commit 2c).
 *
 * Covers both pure latch evaluation (`lib/thinking-policy.ts`) and full
 * `spawnAgent` (`fresh` and `fork`) / `buildSpawnPlan` / `resolveLeadThinkingHistory`
 * behavior reading real `<leadSid>.jsonl` files via core `loadSession` +
 * `lastThinkingPolicy`.
 *
 * @module sub-agents/lib/thinking-policy.test
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import * as restore from "@minimal-agent/core/host/session-restore"

import { renderFor } from "../../tests/support/prompt-render.ts"

import type { StartupProfile } from "./host-types.ts"
import { resolveLeadThinkingHistory } from "./runtime.ts"
import { resumeAgent, type ServiceDeps, spawnAgent } from "./service.ts"
import { SubagentStore } from "./store.ts"
import {
  isFailureLatchedThinkingPolicy,
  readLeadThinkingPolicy,
  resolveSubagentThinkingHistoryOverride,
} from "./thinking-policy.ts"
import { sessionId } from "./types.ts"

const LEAD = "173b7fd8-0000-4000-8000-000000000000"
const CHILD = "aaaaaaaa-0000-4000-8000-000000000001"
const renderPrompt = renderFor("ma-sub-agents-plugin", join(import.meta.dir, ".."))

const KEEP_PROFILE: StartupProfile = {
  version: 1,
  systemPrompt: {},
  noAgentsMd: false,
  pluginPrompts: { all: false, suppress: [], keep: [] },
  plugins: { disable: [], enable: [] },
  bare: false,
  tools: { kind: "all" },
  thinkingHistory: "keep",
}

function writeLeadSessionJsonl(
  sessionsDir: string,
  leadSid: string,
  records: readonly Record<string, unknown>[],
): void {
  const meta = {
    kind: "meta",
    ts: "2026-12-20T00:00:00.000Z",
    sid: leadSid,
    model: "test-model",
    cwd: "/tmp",
    systemHash: "s",
    toolsHash: "t",
    agentVersion: "test",
  }
  const lines = [meta, ...records].map((r) => JSON.stringify(r)).join("\n")
  writeFileSync(join(sessionsDir, `${leadSid}.jsonl`), `${lines}\n`, "utf8")
}

function argAfter(argv: readonly string[], flag: string): string | undefined {
  const i = argv.indexOf(flag)
  return i >= 0 ? argv[i + 1] : undefined
}

function makeDeps(
  dir: string,
  overrides: Partial<ServiceDeps> = {},
): ServiceDeps & { launched: string[][] } {
  const launched: string[][] = []
  return {
    store: new SubagentStore(LEAD, { dir }),
    spawnDeps: {
      launch: (argv) => {
        launched.push([...argv])
        return 7001
      },
    },
    agentBin: ["bun", "run", "/fake/index.ts"],
    leadSid: sessionId(LEAD),
    depth: 0,
    cwd: dir,
    sessionsDir: dir,
    defaultModel: "test-model",
    newSid: () => CHILD,
    now: () => new Date("2026-12-20T00:10:00.000Z"),
    renderPrompt,
    startupProfile: () => ({ path: join(dir, `${LEAD}.profile.json`), profile: KEEP_PROFILE }),
    ...overrides,
    launched,
  }
}

describe("sub-agent thinkingHistory latch inheritance", () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "subagents-thinking-policy-"))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it("lead under keep with latched strip (with reason) overrides sub-agent to --thinking-history strip (fresh and fork)", async () => {
    writeLeadSessionJsonl(dir, LEAD, [
      {
        kind: "thinking_policy",
        ts: "2026-12-20T00:01:00.000Z",
        mode: "strip",
        ladderStep: "strip",
        reason: "provider_rejected_thinking",
      },
    ])

    for (const isolation of ["fresh", "fork"] as const) {
      const deps = makeDeps(dir)
      const res = await spawnAgent({ task: "do work", isolation }, deps)
      expect(res.ok).toBe(true)
      expect(argAfter(deps.launched[0]!, "--thinking-history")).toBe("strip")
      expect(argAfter(deps.launched[0]!, "--startup-profile")).toBe(
        join(dir, `${LEAD}.profile.json`),
      )
    }
  })

  it("lead under keep with latched strip_all (with reason) overrides sub-agent to --thinking-history strip", async () => {
    writeLeadSessionJsonl(dir, LEAD, [
      {
        kind: "thinking_policy",
        ts: "2026-12-20T00:01:00.000Z",
        mode: "strip",
        ladderStep: "strip_all",
        reason: "invalid_signature",
      },
    ])

    const deps = makeDeps(dir)
    const res = await spawnAgent({ task: "do work", isolation: "fresh" }, deps)
    expect(res.ok).toBe(true)
    expect(argAfter(deps.launched[0]!, "--thinking-history")).toBe("strip")
  })

  it("lead under keep with ladderStep keep (no latch) preserves keep inheritance", async () => {
    writeLeadSessionJsonl(dir, LEAD, [
      {
        kind: "thinking_policy",
        ts: "2026-12-20T00:01:00.000Z",
        mode: "keep",
        ladderStep: "keep",
      },
    ])

    const deps = makeDeps(dir)
    const res = await spawnAgent({ task: "do work", isolation: "fresh" }, deps)
    expect(res.ok).toBe(true)
    expect(deps.launched[0]).not.toContain("--thinking-history")
    expect(argAfter(deps.launched[0]!, "--startup-profile")).toBe(join(dir, `${LEAD}.profile.json`))
  })

  it("lead under keep with plain mode strip and ladderStep keep (no failure reason) preserves keep inheritance", async () => {
    writeLeadSessionJsonl(dir, LEAD, [
      {
        kind: "thinking_policy",
        ts: "2026-12-20T00:01:00.000Z",
        mode: "strip",
        ladderStep: "keep",
      },
    ])

    const deps = makeDeps(dir)
    const res = await spawnAgent({ task: "do work", isolation: "fresh" }, deps)
    expect(res.ok).toBe(true)
    expect(deps.launched[0]).not.toContain("--thinking-history")
    expect(argAfter(deps.launched[0]!, "--startup-profile")).toBe(join(dir, `${LEAD}.profile.json`))
  })

  it("lead under keep via env/flag fallback without startupProfile still overrides to strip when latched", async () => {
    writeLeadSessionJsonl(dir, LEAD, [
      {
        kind: "thinking_policy",
        ts: "2026-12-20T00:02:00.000Z",
        mode: "strip",
        ladderStep: "strip",
        reason: "thinking_400",
      },
    ])

    expect(resolveLeadThinkingHistory({ MINIMAL_AGENT_THINKING_HISTORY: "keep" }, [])).toBe("keep")
    expect(
      resolveLeadThinkingHistory({ MINIMAL_AGENT_THINKING_HISTORY: "strip" }, [
        "bun",
        "ma",
        "--thinking-history",
        "keep",
      ]),
    ).toBe("keep")

    const deps = makeDeps(dir, {
      startupProfile: undefined,
      leadThinkingHistory: "keep",
    })
    const res = await spawnAgent({ task: "do work" }, deps)
    expect(res.ok).toBe(true)
    expect(argAfter(deps.launched[0]!, "--thinking-history")).toBe("strip")
  })

  it("recovers to normal inheritance after a newer keep record and ignores latch without reason or missing JSONL", () => {
    expect(isFailureLatchedThinkingPolicy({ mode: "strip", ladderStep: "strip" })).toBe(false)
    expect(isFailureLatchedThinkingPolicy({ mode: "strip", ladderStep: "strip", reason: "" })).toBe(
      false,
    )
    expect(
      resolveSubagentThinkingHistoryOverride({
        leadSid: LEAD,
        sessionsDir: dir,
        leadProfile: KEEP_PROFILE,
      }),
    ).toBeUndefined()

    writeLeadSessionJsonl(dir, LEAD, [
      {
        kind: "thinking_policy",
        ts: "2026-12-20T00:01:00.000Z",
        mode: "strip",
        ladderStep: "strip_all",
        reason: "thinking_400",
      },
      {
        kind: "thinking_policy",
        ts: "2026-12-20T00:02:00.000Z",
        mode: "keep",
        ladderStep: "keep",
      },
    ])
    expect(
      resolveSubagentThinkingHistoryOverride({
        leadSid: LEAD,
        sessionsDir: dir,
        leadProfile: KEEP_PROFILE,
      }),
    ).toBeUndefined()
  })

  it("short-circuits when lead explicitly started on strip and still overrides on resumeAgent when latched", async () => {
    writeLeadSessionJsonl(dir, LEAD, [
      {
        kind: "thinking_policy",
        ts: "2026-12-20T00:01:00.000Z",
        mode: "strip",
        ladderStep: "strip",
        reason: "thinking_400",
      },
    ])

    let readCalled = false
    expect(
      resolveSubagentThinkingHistoryOverride({
        leadSid: LEAD,
        sessionsDir: dir,
        leadProfile: { ...KEEP_PROFILE, thinkingHistory: "strip" },
        readPolicy: () => {
          readCalled = true
          return { mode: "strip", ladderStep: "strip", reason: "thinking_400" }
        },
      }),
    ).toBeUndefined()
    expect(readCalled).toBe(false)

    // Config-only keep (no profile, no CLI/env flag): still inspects lead JSONL and overrides on latch.
    expect(
      resolveSubagentThinkingHistoryOverride({
        leadSid: LEAD,
        sessionsDir: dir,
      }),
    ).toBe("strip")

    const deps = makeDeps(dir)
    const spawned = await spawnAgent({ task: "step 1" }, deps)
    expect(spawned.ok).toBe(true)
    if (!spawned.ok) return
    deps.store.upsert({
      ...spawned.value,
      status: { kind: "stopped", endedAt: "2026-12-20T00:11:00.000Z" },
    })
    const resumed = await resumeAgent(spawned.value.id, "step 2", deps)
    expect(resumed.ok).toBe(true)
    expect(argAfter(deps.launched[1]!, "--thinking-history")).toBe("strip")
  })

  it("gives undefined on an older core that lacks the session-restore exports (SPEC T8)", () => {
    writeLeadSessionJsonl(dir, LEAD, [
      {
        kind: "thinking_policy",
        ts: "2026-12-20T00:01:00.000Z",
        mode: "strip",
        ladderStep: "strip",
        reason: "thinking_400",
      },
    ])
    const { loadSession, lastThinkingPolicy } = restore

    expect(readLeadThinkingPolicy(LEAD, dir, { loadSession, lastThinkingPolicy })).toMatchObject({
      ladderStep: "strip",
      reason: "thinking_400",
    })
    expect(readLeadThinkingPolicy(LEAD, dir, { loadSession })).toBeUndefined()
    expect(readLeadThinkingPolicy(LEAD, dir, {})).toBeUndefined()
  })

  it("returns undefined without throwing for empty or whitespace leadSid", () => {
    expect(readLeadThinkingPolicy("", dir)).toBeUndefined()
    expect(readLeadThinkingPolicy("   ", dir)).toBeUndefined()
    expect(
      resolveSubagentThinkingHistoryOverride({
        leadSid: "",
        sessionsDir: dir,
        leadProfile: KEEP_PROFILE,
      }),
    ).toBeUndefined()
  })
})
