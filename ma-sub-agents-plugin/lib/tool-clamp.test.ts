/** Tests for the pure tool clamp (SPEC T3), and the role tool groups at spawn. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { renderFor } from "../../tests/support/prompt-render.ts"

import { statusDetail } from "./content.ts"
import type { StartupProfile, StartupProfileTools } from "./host-types.ts"
import { resolveDefinition } from "./library.ts"
import { resumeAgent, type ServiceDeps, spawnAgent } from "./service.ts"
import { SubagentStore } from "./store.ts"
import { canonicalIn, clampTools, KNOWN_PLUGIN_TOOLS, RESULT_TOOLS } from "./tool-clamp.ts"
import { type SubagentStatus, sessionId } from "./types.ts"

const testRender = renderFor("ma-sub-agents-plugin", `${import.meta.dirname}/..`)
const LEAD = sessionId("ba0ad20f-1111-4111-8111-111111111111")
const NOW = "2026-05-30T12:00:00.000Z"

describe("clampTools (T3)", () => {
  it("lead --tools Read,Grep + role worker: Read, Grep and the report tool", () => {
    expect(clampTools({ kind: "list", names: ["Read", "Grep"] })).toEqual([
      "Read",
      "Grep",
      ...RESULT_TOOLS,
    ])
  })

  it("lead --no-tools: report tool only", () => {
    expect(clampTools({ kind: "none" })).toEqual([...RESULT_TOOLS])
  })

  it("canonical report tool name comes first", () => {
    expect(RESULT_TOOLS[0]).toBe("SubAgentsReportResult")
  })

  it("lead all + no role list: emit nothing", () => {
    expect(clampTools({ kind: "all" })).toBeUndefined()
  })

  it("lead all + role list: role list plus the report tool", () => {
    expect(clampTools({ kind: "all" }, ["Read"])).toEqual(["Read", ...RESULT_TOOLS])
  })

  it("a role list narrows the lead list and never widens it", () => {
    expect(clampTools({ kind: "list", names: ["Read", "Grep"] }, ["Read", "Edit"])).toEqual([
      "Read",
      ...RESULT_TOOLS,
    ])
  })

  it("a bare role name maps to the canonical lead name", () => {
    expect(clampTools({ kind: "list", names: ["Read", "SubAgentsMailbox"] }, ["Mailbox"])).toEqual([
      "SubAgentsMailbox",
      ...RESULT_TOOLS,
    ])
  })

  it("lead none + role list: report tool only", () => {
    expect(clampTools({ kind: "none" }, ["Read"])).toEqual([...RESULT_TOOLS])
  })

  it("does not duplicate a report tool already in the lead list", () => {
    expect(clampTools({ kind: "list", names: ["SubAgentsReportResult", "Read"] })).toEqual([
      "SubAgentsReportResult",
      "Read",
      "ReportResult",
    ])
  })

  it("a bare role name never suffix-matches another tool (Grep is not FastGrep)", () => {
    expect(canonicalIn(["FastGrep", "Read"], "Grep")).toBeUndefined()
    expect(clampTools({ kind: "list", names: ["FastGrep", "Read"] }, ["Grep", "Read"])).toEqual([
      "Read",
      ...RESULT_TOOLS,
    ])
  })

  it("maps only the known host prefix", () => {
    expect(canonicalIn(["SubAgentsMailbox"], "Mailbox")).toBe("SubAgentsMailbox")
    expect(canonicalIn(["OtherMailbox"], "Mailbox")).toBeUndefined()
  })

  it("lead all + role list: bare plugin names become canonical", () => {
    expect(clampTools({ kind: "all" }, ["SpawnAgent", "Read", "ReportResult"])).toEqual([
      "SubAgentsSpawnAgent",
      "Read",
      "SubAgentsReportResult",
      "ReportResult",
    ])
  })

  it("unclamped: true widens role list across all, list, and none leads", () => {
    const role = ["Read", "Edit", "Mailbox"]
    const expected = ["Read", "Edit", "SubAgentsMailbox", ...RESULT_TOOLS]
    expect(clampTools({ kind: "all" }, role, { unclamped: true })).toEqual(expected)
    expect(clampTools({ kind: "list", names: ["Read"] }, role, { unclamped: true })).toEqual(
      expected,
    )
    expect(clampTools({ kind: "none" }, role, { unclamped: true })).toEqual(expected)
  })

  it("unclamped: true without a role list keeps lead clamping unchanged", () => {
    expect(clampTools({ kind: "all" }, undefined, { unclamped: true })).toBeUndefined()
    expect(clampTools({ kind: "list", names: ["Read"] }, undefined, { unclamped: true })).toEqual([
      "Read",
      ...RESULT_TOOLS,
    ])
    expect(clampTools({ kind: "none" }, undefined, { unclamped: true })).toEqual([...RESULT_TOOLS])
  })

  it("unclamped: false preserves default clamping across all, list, and none leads", () => {
    expect(clampTools({ kind: "all" }, undefined, { unclamped: false })).toBeUndefined()
    expect(clampTools({ kind: "all" }, ["Read", "Edit"], { unclamped: false })).toEqual([
      "Read",
      "Edit",
      ...RESULT_TOOLS,
    ])
    expect(
      clampTools({ kind: "list", names: ["Read"] }, ["Read", "Edit"], { unclamped: false }),
    ).toEqual(["Read", ...RESULT_TOOLS])
    expect(clampTools({ kind: "list", names: ["Read"] }, undefined, { unclamped: false })).toEqual([
      "Read",
      ...RESULT_TOOLS,
    ])
    expect(clampTools({ kind: "none" }, ["Read"], { unclamped: false })).toEqual([...RESULT_TOOLS])
    expect(clampTools({ kind: "none" }, undefined, { unclamped: false })).toEqual([...RESULT_TOOLS])
  })
})

describe("KNOWN_PLUGIN_TOOLS", () => {
  it("matches the manifest tools with the SubAgents prefix", () => {
    const raw = readFileSync(join(import.meta.dir, "..", "manifest.json"), "utf8")
    const m = JSON.parse(raw) as {
      headless: { tools: { trigger: { tool?: { name?: string } } }[] }
    }
    const names = m.headless.tools.map((t) => `SubAgents${t.trigger.tool?.name ?? ""}`)
    expect([...KNOWN_PLUGIN_TOOLS].sort()).toEqual(names.sort())
  })
})

describe("spawnAgent role tool groups (real library roles)", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "subagents-groups-"))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const ASK = { id: "ask", permissions: { allow: ["*"], deny: ["Edit", "Write"] } }
  const WEB = ["WebSearch", "Fetch"]
  const argAfter = (argv: string[] | undefined, flag: string): string | undefined =>
    argv?.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined
  const sentTools = (argv: string[] | undefined): string[] =>
    (argAfter(argv, "--tools") ?? "").split(",").filter((t) => t.length > 0)
  /** The count of names on the AgentStatus `tools:` line. */
  const shownCount = (detail: string): number =>
    (/^tools: (.*)$/m.exec(detail)?.[1] ?? "").split(", ").filter((t) => t.length > 0).length
  /** Deps with the real shipped library and a live lead tool policy. */
  const depsFor = (tools: StartupProfileTools): ServiceDeps & { launched: string[][] } => {
    const launched: string[][] = []
    let n = 0
    return {
      store: new SubagentStore(LEAD, { dir }),
      spawnDeps: {
        launch: (argv) => {
          launched.push([...argv])
          return 5000 + launched.length
        },
      },
      agentBin: ["minimal-agent"],
      leadSid: LEAD,
      depth: 0,
      cwd: "/repo",
      sessionsDir: dir,
      defaultModel: "claude-sonnet-4-6",
      newSid: () => `9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a69${String(++n).padStart(2, "0")}`,
      now: () => new Date(NOW),
      launched,
      renderPrompt: testRender,
      resolveDefinition: (name) => resolveDefinition(name, testRender),
      queryHostPolicy: () => ({ activeModeId: null, modes: [ASK], tools }),
    }
  }

  it("a fresh worker with lead tools all gets WebSearch and Fetch", async () => {
    const deps = depsFor({ kind: "all" })
    const r = await spawnAgent({ task: "research and edit", agent: "worker" }, deps)
    expect(r.ok).toBe(true)
    const sent = sentTools(deps.launched[0])
    for (const t of WEB) expect(sent).toContain(t)
  })

  it("a fresh explorer and a fresh reviewer get WebSearch and Fetch", async () => {
    for (const agent of ["explorer", "reviewer"]) {
      const deps = depsFor({ kind: "all" })
      const r = await spawnAgent({ task: "look", agent }, deps)
      expect(r.ok).toBe(true)
      const sent = sentTools(deps.launched[0])
      for (const t of WEB) expect({ agent, has: sent.includes(t) }).toEqual({ agent, has: true })
    }
  })

  it("a fresh log-miner and a fresh integrator get no WebSearch and no Fetch", async () => {
    for (const agent of ["log-miner", "integrator"]) {
      const deps = depsFor({ kind: "all" })
      const r = await spawnAgent({ task: "mine", agent }, deps)
      expect(r.ok).toBe(true)
      const sent = sentTools(deps.launched[0])
      expect(sent).toContain("Read")
      for (const t of WEB) expect({ agent, has: sent.includes(t) }).toEqual({ agent, has: false })
    }
  })

  it("a worker never gets a web tool the lead does not have, and gets one the lead has", async () => {
    const narrow = depsFor({ kind: "list", names: ["Read", "Grep", "Bash", "Edit", "Write"] })
    await spawnAgent({ task: "edit", agent: "worker" }, narrow)
    const sent = sentTools(narrow.launched[0])
    for (const t of WEB) expect(sent).not.toContain(t)
    expect(sent).toEqual(["Read", "Grep", "Bash", "Edit", "Write", ...RESULT_TOOLS])
    // Positive control: a lead that has Fetch passes Fetch to a worker.
    const withFetch = depsFor({ kind: "list", names: ["Read", "Fetch"] })
    await spawnAgent({ task: "fetch", agent: "worker" }, withFetch)
    expect(sentTools(withFetch.launched[0])).toEqual(["Read", "Fetch", ...RESULT_TOOLS])
  })

  it("the inherit summary of a role cut is tools:role(N), N the count on the tools line", async () => {
    for (const agent of ["worker", "explorer"]) {
      const deps = depsFor({ kind: "all" })
      const r = await spawnAgent({ task: "edit", agent }, deps)
      expect(r.ok).toBe(true)
      if (!r.ok) return
      const shown = shownCount(statusDetail(r.value, Date.parse(NOW)))
      expect(shown).toBe(sentTools(deps.launched[0]).length - RESULT_TOOLS.length)
      expect(r.value.inherit).toContain(` tools:role(${shown}) `)
    }
  })

  it("every sub-agent prompt has the missing-tool rule: a system override, and no type", async () => {
    const deps = depsFor({ kind: "all" })
    const typed = await spawnAgent(
      { task: "research", agent: "worker", system: "You are a custom role." },
      deps,
    )
    const untyped = await spawnAgent({ task: "research" }, deps)
    expect(typed.ok && untyped.ok).toBe(true)
    for (const argv of deps.launched) {
      const prompt = argAfter(argv, "--prompt") ?? ""
      expect(prompt).toContain("do not use `curl` or a script for `WebSearch` or `Fetch`")
      expect(prompt).toContain("Send a `blocker` with `SubAgentsMailbox`")
    }
    expect(argAfter(deps.launched[0], "--prompt")).toContain("You are a custom role.")
    expect(deps.launched).toHaveLength(2)
  })

  it("resume sends, records and summarizes the tools of the new lead policy", async () => {
    const deps = depsFor({ kind: "all" })
    const r = await spawnAgent({ task: "edit", agent: "worker" }, deps)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const done: SubagentStatus = {
      kind: "done",
      endedAt: NOW,
      result: { short: "ok", tokens: 1, tools: 1 },
    }
    deps.store.upsert({ ...r.value, status: done })
    // The lead now has only Read.
    const narrow: ServiceDeps = {
      ...deps,
      queryHostPolicy: () => ({
        activeModeId: null,
        modes: [ASK],
        tools: { kind: "list", names: ["Read"] },
      }),
    }
    const again = await resumeAgent(r.value.id, "go on", narrow)
    expect(again.ok).toBe(true)
    if (!again.ok) return
    expect(again.value.tools).toEqual(sentTools(deps.launched[1]))
    expect(again.value.tools).toEqual(["Read", ...RESULT_TOOLS])
    const shown = shownCount(statusDetail(again.value, Date.parse(NOW)))
    expect(shown).toBe(1)
    expect(again.value.inherit).toContain(` tools:role(${shown}) `)
    // Lead tools unknown: no list is sent, and the record has no tools.
    deps.store.upsert({ ...again.value, status: done })
    const unknown: ServiceDeps = { ...deps, queryHostPolicy: () => undefined }
    const third = await resumeAgent(r.value.id, "once more", unknown)
    expect(third.ok).toBe(true)
    if (!third.ok) return
    expect(argAfter(deps.launched[2], "--tools")).toBeUndefined()
    expect(third.value.tools).toBeUndefined()
    expect(third.value.inherit).toContain(" tools:all ")
  })

  it("records the sent tool list on the record, and none when the child gets all tools", async () => {
    const deps = depsFor({ kind: "all" })
    const r = await spawnAgent({ task: "edit", agent: "worker" }, deps)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.tools).toEqual(sentTools(deps.launched[0]))
    expect(new SubagentStore(LEAD, { dir }).get(r.value.id)?.tools).toEqual(r.value.tools)
    const inline = await spawnAgent({ task: "inline" }, deps)
    expect(inline.ok).toBe(true)
    if (inline.ok) expect(inline.value.tools).toBeUndefined()
  })

  describe("subagentUnclampedTools (spawnAgent and resumeAgent)", () => {
    const RESEARCH_TOOLS = [
      "Read",
      "Glob",
      "Grep",
      "Bash",
      "WebSearch",
      "Fetch",
      "SubAgentsMailbox",
    ]
    const WRITER_TOOLS = [
      "Read",
      "Glob",
      "Grep",
      "Bash",
      "Edit",
      "Write",
      "WebSearch",
      "Fetch",
      "SubAgentsMailbox",
    ]
    const makeProfile = (
      tools: StartupProfileTools,
      subagentUnclampedTools?: boolean,
    ): StartupProfile => ({
      version: 1,
      systemPrompt: {},
      noAgentsMd: false,
      pluginPrompts: { all: false, suppress: [], keep: [] },
      plugins: { disable: [], enable: [] },
      bare: false,
      tools,
      ...(subagentUnclampedTools !== undefined ? { subagentUnclampedTools } : {}),
    })
    const unclampedDeps = (
      tools: StartupProfileTools,
      opts?: {
        subagentUnclampedTools?: boolean
        unclampedToolsEnv?: string
        activeModeId?: string | null
      },
    ): ServiceDeps & { launched: string[][] } => {
      const base = depsFor(tools)
      const profile = makeProfile(tools, opts?.subagentUnclampedTools)
      return {
        ...base,
        queryHostPolicy: () => ({
          activeModeId: opts?.activeModeId ?? null,
          modes: [ASK],
          tools,
        }),
        startupProfile: () => ({ path: join(dir, "lead.profile.json"), profile }),
        ...(opts?.unclampedToolsEnv !== undefined
          ? { unclampedToolsEnv: opts.unclampedToolsEnv }
          : {}),
      }
    }

    it("widens fresh explorer (7) and worker (9) over a --tools Read lead", async () => {
      const deps = unclampedDeps(
        { kind: "list", names: ["Read"] },
        { subagentUnclampedTools: true },
      )
      const exp = await spawnAgent({ task: "scan", agent: "explorer" }, deps)
      const wrk = await spawnAgent({ task: "fix", agent: "worker" }, deps)
      expect(exp.ok && wrk.ok).toBe(true)
      if (!exp.ok || !wrk.ok) return
      expect(sentTools(deps.launched[0])).toEqual([...RESEARCH_TOOLS, ...RESULT_TOOLS])
      expect(exp.value.inherit).toContain(" tools:unclamped(7) ")
      expect(sentTools(deps.launched[1])).toEqual([...WRITER_TOOLS, ...RESULT_TOOLS])
      expect(wrk.value.inherit).toContain(" tools:unclamped(9) ")
    })

    it("keeps fork, planner (fork and forced fresh), and inline clamped to lead tools", async () => {
      const deps = unclampedDeps(
        { kind: "list", names: ["Read"] },
        { subagentUnclampedTools: true },
      )
      const cases = [
        await spawnAgent({ task: "fork exp", agent: "explorer", isolation: "fork" }, deps),
        await spawnAgent({ task: "plan default", agent: "planner" }, deps),
        await spawnAgent({ task: "plan fresh", agent: "planner", isolation: "fresh" }, deps),
        await spawnAgent({ task: "inline work" }, deps),
      ]
      for (const [i, r] of cases.entries()) {
        expect(r.ok).toBe(true)
        if (!r.ok) return
        expect(sentTools(deps.launched[i])).toEqual(["Read", ...RESULT_TOOLS])
        expect(r.value.inherit).toContain(" tools:lead ")
      }
    })

    it("widens fresh explorer over a lead with kind none, and keeps fork/planner/inline at RESULT_TOOLS", async () => {
      const deps = unclampedDeps({ kind: "none" }, { subagentUnclampedTools: true })
      const exp = await spawnAgent({ task: "scan", agent: "explorer" }, deps)
      expect(exp.ok).toBe(true)
      if (!exp.ok) return
      expect(sentTools(deps.launched[0])).toEqual([...RESEARCH_TOOLS, ...RESULT_TOOLS])
      expect(exp.value.inherit).toContain(" tools:unclamped(7) ")

      const others = [
        await spawnAgent({ task: "fork exp", agent: "explorer", isolation: "fork" }, deps),
        await spawnAgent({ task: "plan", agent: "planner" }, deps),
        await spawnAgent({ task: "inline" }, deps),
      ]
      for (const [idx, r] of others.entries()) {
        expect(r.ok).toBe(true)
        if (!r.ok) return
        expect(sentTools(deps.launched[idx + 1])).toEqual([...RESULT_TOOLS])
        expect(r.value.inherit).toContain(" tools:none ")
      }
    })

    it("keeps tools:role(7) for fresh explorer when lead tools are unrestricted (all)", async () => {
      const deps = unclampedDeps({ kind: "all" }, { subagentUnclampedTools: true })
      const exp = await spawnAgent({ task: "scan", agent: "explorer" }, deps)
      expect(exp.ok).toBe(true)
      if (!exp.ok) return
      expect(sentTools(deps.launched[0])).toEqual([...RESEARCH_TOOLS, ...RESULT_TOOLS])
      expect(exp.value.inherit).toContain(" tools:role(7) ")
    })

    it("still clamps mode to ask for a fresh worker with unclamped WRITER_TOOLS", async () => {
      const deps = unclampedDeps(
        { kind: "list", names: ["Read"] },
        { subagentUnclampedTools: true, activeModeId: "ask" },
      )
      const wrk = await spawnAgent({ task: "edit", agent: "worker" }, deps)
      expect(wrk.ok).toBe(true)
      if (!wrk.ok) return
      expect(sentTools(deps.launched[0])).toEqual([...WRITER_TOOLS, ...RESULT_TOOLS])
      expect(argAfter(deps.launched[0], "--mode")).toBe("ask")
      expect(wrk.value.inherit).toContain(" tools:unclamped(9) mode:ask")
      expect(wrk.value.modeLowered).toEqual({ from: "none", to: "ask" })
    })

    it("profile subagentUnclampedTools: false beats env, and absent profile falls back to env", async () => {
      const denied = unclampedDeps(
        { kind: "list", names: ["Read"] },
        { subagentUnclampedTools: false, unclampedToolsEnv: "1" },
      )
      const r1 = await spawnAgent({ task: "scan", agent: "explorer" }, denied)
      expect(r1.ok).toBe(true)
      if (!r1.ok) return
      expect(sentTools(denied.launched[0])).toEqual(["Read", ...RESULT_TOOLS])
      expect(r1.value.inherit).toContain(" tools:role(1) ")

      const fallback = unclampedDeps({ kind: "list", names: ["Read"] }, { unclampedToolsEnv: "1" })
      const r2 = await spawnAgent({ task: "scan", agent: "explorer" }, fallback)
      expect(r2.ok).toBe(true)
      if (!r2.ok) return
      expect(sentTools(fallback.launched[0])).toEqual([...RESEARCH_TOOLS, ...RESULT_TOOLS])
      expect(r2.value.inherit).toContain(" tools:unclamped(7) ")
    })

    it("resumeAgent preserves widened tools and tools:unclamped(N)", async () => {
      const deps = unclampedDeps(
        { kind: "list", names: ["Read"] },
        { subagentUnclampedTools: true },
      )
      const first = await spawnAgent({ task: "scan", agent: "explorer" }, deps)
      expect(first.ok).toBe(true)
      if (!first.ok) return
      const done: SubagentStatus = {
        kind: "done",
        endedAt: NOW,
        result: { short: "ok", tokens: 1, tools: 1 },
      }
      deps.store.upsert({ ...first.value, status: done })
      const resumed = await resumeAgent(first.value.id, "dig deeper", deps)
      expect(resumed.ok).toBe(true)
      if (!resumed.ok) return
      expect(sentTools(deps.launched[1])).toEqual([...RESEARCH_TOOLS, ...RESULT_TOOLS])
      expect(resumed.value.tools).toEqual([...RESEARCH_TOOLS, ...RESULT_TOOLS])
      expect(resumed.value.inherit).toContain(" tools:unclamped(7) ")
    })
  })
})
