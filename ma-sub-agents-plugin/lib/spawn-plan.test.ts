import { describe, expect, it } from "bun:test"

import { renderFor } from "../../tests/support/prompt-render.ts"
import manifest from "../manifest.json" with { type: "json" }

import { renderResultProtocol } from "./prompts.ts"
import { ENV_BUDGET, ENV_STARTED_AT, ENV_WRAP_UP_TOOLS, REPORT_RESULT_TOOL } from "./spawn.ts"
import {
  buildSpawnPlan,
  composePrompt,
  ENV_DEPTH,
  ENV_DISABLE_PLUGINS,
  ENV_ID,
  ENV_LEAD,
  ENV_LEAD_PID,
  ENV_ROLE,
  ENV_SID,
  GENERIC_ENDPOINT_SCRUB_ENV_KEYS,
  mergeDisabledPlugins,
  type SpawnInput,
  STARTUP_PROFILE_FLAG,
  SUBAGENT_DISABLED_PLUGINS,
} from "./spawn-plan.ts"
import { sessionId, subagentId } from "./types.ts"

const testRender = renderFor("ma-sub-agents-plugin", `${import.meta.dirname}/..`)

function input(overrides: Partial<SpawnInput> = {}): SpawnInput {
  return {
    agentBin: ["minimal-agent"],
    childSid: sessionId("9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978"),
    leadSid: sessionId("ba0ad20f-1111-4111-8111-111111111111"),
    id: subagentId("A2"),
    task: "refactor parser",
    model: "claude-sonnet-4-6",
    mode: "none",
    isolation: "fresh",
    depth: 1,
    cwd: "/repo",
    ...overrides,
  }
}

describe("composePrompt", () => {
  it("returns the bare task when no preamble", () => {
    expect(composePrompt("do X")).toBe("do X")
  })
  it("frames the preamble above the task", () => {
    const out = composePrompt("do X", "You are Explorer.")
    expect(out.startsWith("You are Explorer.")).toBe(true)
    expect(out).toContain("Your task:")
    expect(out.endsWith("do X")).toBe(true)
  })

  it("appends the pre-rendered deliverable protocol AFTER the task", () => {
    const protocol = "## How you finish\nCall ReportResult."
    const out = composePrompt("do X", "You are Explorer.", protocol)
    expect(out).toContain("How you finish")
    expect(out).toContain("ReportResult")
    // task still present, protocol comes AFTER it
    expect(out.indexOf("do X")).toBeLessThan(out.indexOf("How you finish"))
  })

  it("appends the protocol with no preamble too", () => {
    const out = composePrompt("do X", undefined, "PROTOCOL-TEXT")
    expect(out.startsWith("do X")).toBe(true)
    expect(out).toContain("PROTOCOL-TEXT")
  })

  it("omits the protocol entirely when none is given", () => {
    expect(composePrompt("do X", "You are Explorer.")).not.toContain("How you finish")
    expect(composePrompt("do X", "You are Explorer.")).toBe(
      composePrompt("do X", "You are Explorer.", undefined),
    )
  })
})

describe("mergeDisabledPlugins (worker plugin-disable union)", () => {
  it("always disables the worker-only set (intercom) even with no inherited value", () => {
    const out = mergeDisabledPlugins(undefined)
    for (const id of SUBAGENT_DISABLED_PLUGINS) expect(out.split(",")).toContain(id)
    expect(out).toContain("intercom")
  })

  it("unions the inherited list with the worker-only set, inherited first", () => {
    const out = mergeDisabledPlugins("memory,web-search")
    expect(out).toBe("memory,web-search,intercom")
  })

  it("dedups when the inherited list already names a worker-only plugin", () => {
    const out = mergeDisabledPlugins("intercom,memory")
    expect(out).toBe("intercom,memory")
    expect(out.match(/intercom/g)?.length).toBe(1)
  })

  it("ignores blank/whitespace entries in the inherited list", () => {
    expect(mergeDisabledPlugins(" , memory , ")).toBe("memory,intercom")
  })
})

describe("buildSpawnPlan disables intercom for every worker", () => {
  it("stamps MINIMAL_AGENT_DISABLE_PLUGINS with intercom by default", () => {
    const r = buildSpawnPlan(input())
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.env[ENV_DISABLE_PLUGINS]).toBe("intercom")
  })

  it("unions the lead's inherited disables with intercom", () => {
    const r = buildSpawnPlan(input({ inheritedDisabledPlugins: "memory,web-search" }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.env[ENV_DISABLE_PLUGINS]).toBe("memory,web-search,intercom")
  })

  it("cannot be clobbered by an extraEnv entry for the same key", () => {
    const r = buildSpawnPlan(input({ extraEnv: { [ENV_DISABLE_PLUGINS]: "nothing" } }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.env[ENV_DISABLE_PLUGINS]).toContain("intercom")
  })
})

describe("buildSpawnPlan startup profile (SPEC 4.4, R11, T1, T5, T6)", () => {
  const PROFILE = "/sessions/ba0ad20f-1111-4111-8111-111111111111.profile.json"
  const after = (argv: readonly string[], flag: string): string | undefined =>
    argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined

  it("T1: emits --startup-profile <path> when a path is given", () => {
    const r = buildSpawnPlan(input({ startupProfilePath: PROFILE }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(after(r.value.argv, STARTUP_PROFILE_FLAG)).toBe(PROFILE)
  })

  it("T1: inherit off drops --startup-profile but keeps --tools and --mode", () => {
    const r = buildSpawnPlan(
      input({
        startupProfilePath: PROFILE,
        inherit: false,
        toolArgs: ["Read", "SubAgentsReportResult"],
        mode: "ask",
      }),
    )
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.argv).not.toContain(STARTUP_PROFILE_FLAG)
    expect(after(r.value.argv, "--tools")).toBe("Read,SubAgentsReportResult")
    expect(after(r.value.argv, "--mode")).toBe("ask")
    // Old env channel is back when no profile is passed.
    expect(r.value.env[ENV_DISABLE_PLUGINS]).toBe("intercom")
  })

  it("T6: fork isolation still passes --startup-profile", () => {
    const r = buildSpawnPlan(input({ startupProfilePath: PROFILE, isolation: "fork" }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(after(r.value.argv, "--resume")).toBe("ba0ad20f-1111-4111-8111-111111111111")
    expect(after(r.value.argv, STARTUP_PROFILE_FLAG)).toBe(PROFILE)
  })

  it("T5: --disable-plugin intercom is always on argv, with or without a profile", () => {
    for (const extra of [{}, { startupProfilePath: PROFILE }]) {
      const r = buildSpawnPlan(input(extra))
      expect(r.ok).toBe(true)
      if (!r.ok) return
      expect(after(r.value.argv, "--disable-plugin")).toBe("intercom")
    }
  })

  it("T5: with a profile, lead disables come from the profile, not the env", () => {
    const r = buildSpawnPlan(
      input({ startupProfilePath: PROFILE, inheritedDisabledPlugins: "memory" }),
    )
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.env[ENV_DISABLE_PLUGINS]).toBeUndefined()
    expect(r.value.argv.join(" ")).not.toContain("memory")
  })

  it("flags stay before --prompt", () => {
    const r = buildSpawnPlan(input({ startupProfilePath: PROFILE }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const argv = r.value.argv
    expect(argv.indexOf(STARTUP_PROFILE_FLAG)).toBeLessThan(argv.indexOf("--prompt"))
    expect(argv.indexOf("--disable-plugin")).toBeLessThan(argv.indexOf("--prompt"))
  })
})

describe("renderResultProtocol (the markdown template)", () => {
  it("teaches: leaf sub-agent, no delegation, call ReportResult; with the fallback path", () => {
    const out = renderResultProtocol(testRender, "/sessions/abc.result.json")
    expect(out).toMatch(/leaf sub-agent/i)
    expect(out).toMatch(/cannot delegate/i)
    expect(out).toMatch(/SpawnAgent/)
    expect(out).toMatch(/ReportResult/)
    // no contract: no deliverables section, and no order to use the Write tool
    expect(out).not.toMatch(/deliverables/)
    expect(out).not.toMatch(/with the Write tool/)
    // the manual-sentinel fallback carries the exact path
    expect(out).toContain("/sessions/abc.result.json")
    expect(out).toContain('"short"')
  })

  it("renders the required paths and the deliverables route when a contract is set", () => {
    const out = renderResultProtocol(testRender, "/sessions/abc.result.json", [
      "/abs/a.md",
      "/abs/b.md",
    ])
    expect(out).toContain("- /abs/a.md\n- /abs/b.md")
    expect(out).toMatch(/ReportResult\.deliverables/)
    expect(out).toMatch(/read-only/)
    // default route: write the file, list its path in `artifacts` (no big tool argument)
    expect(out).toMatch(/Default: if you can edit files, write each file first/)
    expect(out).toMatch(/ReportResult\.artifacts/)
    // the read-only route keeps each deliverable small
    expect(out).toMatch(/less than 24000 bytes, but not empty/)
    expect(out).toMatch(/remaining text and all other data in `summary`/)
    expect(out).toMatch(/cannot use the `Write` tool\. Thus they must use `deliverables`/)
    expect(out).not.toMatch(/full text/)
    expect(out).not.toMatch(/with the Write tool/)
    expect(out).not.toContain("%%")
    expect(out).toContain("/sessions/abc.result.json")
  })
})

describe("buildSpawnPlan — fresh", () => {
  it("produces a pinned-sid, no-header, writable-mode argv", () => {
    const r = buildSpawnPlan(input({ effort: "high" }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const { argv, env } = r.value
    expect(argv[0]).toBe("minimal-agent")
    expect(argv).toContain("--session-id")
    expect(argv[argv.indexOf("--session-id") + 1]).toBe("9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978")
    expect(argv).toContain("--no-header")
    // stream-json: typed events on stdout, and no markdown formatter child
    const fmt = argv.indexOf("--output-format")
    expect(fmt).toBeGreaterThan(-1)
    expect(argv[fmt + 1]).toBe("stream-json")
    // --prompt stays last
    expect(argv[argv.length - 2]).toBe("--prompt")
    expect(argv[argv.indexOf("--mode") + 1]).toBe("none")
    expect(argv[argv.indexOf("--model") + 1]).toBe("claude-sonnet-4-6")
    expect(argv[argv.indexOf("--effort") + 1]).toBe("high")
    // --prompt is last so the text can't be read as a flag value.
    expect(argv[argv.length - 2]).toBe("--prompt")
    expect(argv[argv.length - 1]).toBe("refactor parser")
    expect(argv).not.toContain("--resume") // fresh: no resume
    expect(env[ENV_DEPTH]).toBe("1")
    expect(env[ENV_LEAD]).toBe("ba0ad20f-1111-4111-8111-111111111111")
    expect(env[ENV_ID]).toBe("A2")
  })

  it("omits --effort when not given", () => {
    const r = buildSpawnPlan(input())
    expect(r.ok && r.value.argv.includes("--effort")).toBe(false)
  })

  it("scrubs MINIMAL_AGENT_EFFORT when effort is omitted (Nathan xhigh leak)", () => {
    // Lead publishResolvedRequestEnv sets MINIMAL_AGENT_EFFORT=xhigh; without
    // blanking it here the child inherits env and dies on models that reject it.
    const r = buildSpawnPlan(input())
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.env.MINIMAL_AGENT_EFFORT).toBe("")
    expect(r.value.argv).not.toContain("--effort")
  })

  it("pins MINIMAL_AGENT_EFFORT when --effort is set", () => {
    const r = buildSpawnPlan(input({ effort: "high" }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.env.MINIMAL_AGENT_EFFORT).toBe("high")
  })

  it("passes --credential-name for multi-account OAuth (Brittany/Nathan)", () => {
    const r = buildSpawnPlan(input({ credentialName: "openai-chatgpt-oauth-2" }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const { argv } = r.value
    expect(argv).toContain("--credential-name")
    expect(argv[argv.indexOf("--credential-name") + 1]).toBe("openai-chatgpt-oauth-2")
  })

  it("omits --credential-name when not given", () => {
    const r = buildSpawnPlan(input())
    expect(r.ok && r.value.argv.includes("--credential-name")).toBe(false)
  })

  it("OMITS --model when model is empty (model-agnostic; child self-resolves)", () => {
    const r = buildSpawnPlan(input({ model: "" }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.argv).not.toContain("--model")
    // the rest of the argv is still well-formed
    expect(r.value.argv).toContain("--session-id")
    expect(r.value.argv[r.value.argv.length - 2]).toBe("--prompt")
  })

  it("passes --provider alongside --model when provider is known", () => {
    const r = buildSpawnPlan(input({ model: "deepseek-v4-pro", provider: "opencode" }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const { argv } = r.value
    expect(argv[argv.indexOf("--model") + 1]).toBe("deepseek-v4-pro")
    expect(argv[argv.indexOf("--provider") + 1]).toBe("opencode")
  })

  it("omits --provider when model is set but provider is empty", () => {
    const r = buildSpawnPlan(input({ model: "claude-sonnet-4-6", provider: "" }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.argv).toContain("--model")
    expect(r.value.argv).not.toContain("--provider")
  })

  it("honors a custom agentBin (injected, never hardcoded)", () => {
    const r = buildSpawnPlan(input({ agentBin: ["bun", "run", "/x/src/index.ts"] }))
    expect(r.ok && r.value.argv.slice(0, 3)).toEqual(["bun", "run", "/x/src/index.ts"])
  })

  it("threads the rendered protocol into the composed --prompt", () => {
    const r = buildSpawnPlan(
      input({ resultProtocol: renderResultProtocol(testRender, "/sessions/9c.result.json") }),
    )
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const prompt = r.value.argv[r.value.argv.length - 1]
    expect(prompt).toContain("/sessions/9c.result.json")
    expect(prompt).toMatch(/ReportResult/)
  })
})

describe("buildSpawnPlan — fork", () => {
  it("resumes the lead session so its history forks into the child sid", () => {
    const r = buildSpawnPlan(input({ isolation: "fork" }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const { argv } = r.value
    // --resume <leadSid> ... --session-id <childSid>: the agent's resume path
    // forks srcSid (lead) → dstSid (getSessionId() == pinned child sid).
    expect(argv[argv.indexOf("--resume") + 1]).toBe("ba0ad20f-1111-4111-8111-111111111111")
    expect(argv[argv.indexOf("--session-id") + 1]).toBe("9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978")
    expect(argv.indexOf("--resume")).toBeLessThan(argv.indexOf("--session-id"))
  })

  it("U2: fork keeps --resume <leadSid> and has no --resume-same-sid", () => {
    const r = buildSpawnPlan(input({ isolation: "fork" }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.argv).not.toContain("--resume-same-sid")
    expect(r.value.argv.filter((a) => a === "--resume").length).toBe(1)
  })
})

describe("buildSpawnPlan: continue (S1 4.1, F5)", () => {
  const CHILD = "9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978"
  const argAfter = (argv: readonly string[], flag: string): string | undefined =>
    argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined

  it("U1: a continue resumes in place with --resume-same-sid and the same --session-id", () => {
    for (const isolation of ["fresh", "fork"] as const) {
      const r = buildSpawnPlan(input({ isolation, resumeChildSid: CHILD }))
      expect(r.ok).toBe(true)
      if (!r.ok) return
      const { argv } = r.value
      expect(argAfter(argv, "--resume-same-sid")).toBe(CHILD)
      // `--resume` forks the source onto the pinned sid. Onto itself, that fork throws.
      expect(argv).not.toContain("--resume")
      expect(argAfter(argv, "--session-id")).toBe(CHILD)
    }
  })
})

describe("buildSpawnPlan — validation (Result, not throw)", () => {
  it("rejects empty agentBin / task / bad depth (empty model is VALID, see model-agnostic test)", () => {
    expect(buildSpawnPlan(input({ agentBin: [] })).ok).toBe(false)
    expect(buildSpawnPlan(input({ task: "   " })).ok).toBe(false)
    expect(buildSpawnPlan(input({ depth: 0 })).ok).toBe(false)
    const bad = buildSpawnPlan(input({ depth: 0 }))
    expect(bad.ok ? "" : bad.error).toMatch(/depth/)
  })
})

describe("buildSpawnPlan: lead pid for the worker lead watch (fix-3d)", () => {
  it("stamps MINIMAL_AGENT_LEAD_PID with this process pid by default", () => {
    const r = buildSpawnPlan(input())
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(ENV_LEAD_PID).toBe("MINIMAL_AGENT_LEAD_PID")
    expect(r.value.env[ENV_LEAD_PID]).toBe(String(process.pid))
  })

  it("uses an injected leadPid, and extraEnv cannot override it", () => {
    const r = buildSpawnPlan(input({ leadPid: 4242, extraEnv: { [ENV_LEAD_PID]: "1" } }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.env[ENV_LEAD_PID]).toBe("4242")
  })

  it("keeps the existing lineage keys next to the lead pid", () => {
    const r = buildSpawnPlan(input())
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.env[ENV_LEAD]).toBe("ba0ad20f-1111-4111-8111-111111111111")
    expect(r.value.env[ENV_DEPTH]).toBe("1")
    expect(r.value.env[ENV_ID]).toBe("A2")
  })
})

describe("buildSpawnPlan tool clamp (SPEC R6, R9)", () => {
  it("emits --tools as a comma list before --prompt", () => {
    const r = buildSpawnPlan(input({ toolArgs: ["Read", "Grep", "SubAgentsReportResult"] }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const { argv } = r.value
    expect(argv[argv.indexOf("--tools") + 1]).toBe("Read,Grep,SubAgentsReportResult")
    expect(argv[argv.length - 2]).toBe("--prompt")
  })

  it("emits nothing when toolArgs is unset or empty", () => {
    for (const toolArgs of [undefined, [] as string[]]) {
      const r = buildSpawnPlan(input(toolArgs ? { toolArgs } : {}))
      expect(r.ok).toBe(true)
      if (!r.ok) return
      expect(r.value.argv).not.toContain("--tools")
    }
  })

  it("never emits --no-tools", () => {
    const r = buildSpawnPlan(input({ toolArgs: ["SubAgentsReportResult", "ReportResult"] }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.argv).not.toContain("--no-tools")
  })
})

describe("buildSpawnPlan role env", () => {
  it("stamps MINIMAL_AGENT_SUBAGENT_ROLE when a role is given", () => {
    const r = buildSpawnPlan(input({ role: " explorer " }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(ENV_ROLE).toBe("MINIMAL_AGENT_SUBAGENT_ROLE")
    expect(r.value.env[ENV_ROLE]).toBe("explorer")
  })

  it("sets the role env to empty when no role is given (P4b m2: no leak from a parent worker)", () => {
    const r = buildSpawnPlan(input())
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.env[ENV_ROLE]).toBe("")
    const blank = buildSpawnPlan(input({ role: "   " }))
    expect(blank.ok && blank.value.env[ENV_ROLE]).toBe("")
  })

  it("a depth-2 spawn from a worker env does not keep the parent role", () => {
    // The parent worker runs with ROLE=reviewer; the launcher merges the
    // plan env OVER the parent env, so the plan must blank the key.
    const parentEnv = { [ENV_ROLE]: "reviewer", [ENV_SID]: "parent-sid" }
    const r = buildSpawnPlan(input({ depth: 2 }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const childEnv = { ...parentEnv, ...r.value.env }
    expect(childEnv[ENV_ROLE]).toBe("")
    expect(childEnv[ENV_SID]).toBe(r.value.argv[r.value.argv.indexOf("--session-id") + 1])
  })
})

describe("buildSpawnPlan sid env", () => {
  it("stamps MINIMAL_AGENT_SUBAGENT_SID with the pinned child sid", () => {
    const r = buildSpawnPlan(input())
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(ENV_SID).toBe("MINIMAL_AGENT_SUBAGENT_SID")
    const pinned = r.value.argv[r.value.argv.indexOf("--session-id") + 1]
    expect(pinned).toBeDefined()
    expect(r.value.env[ENV_SID]).toBe(pinned)
  })

  it("extraEnv cannot change the sid env", () => {
    const r = buildSpawnPlan(input({ extraEnv: { [ENV_SID]: "other" } }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.env[ENV_SID]).not.toBe("other")
  })

  it("extraEnv cannot change the role env or the sid env (P4c m5)", () => {
    const withRole = buildSpawnPlan(
      input({ role: "explorer", extraEnv: { [ENV_ROLE]: "lead", [ENV_SID]: "other" } }),
    )
    expect(withRole.ok).toBe(true)
    if (!withRole.ok) return
    expect(withRole.value.env[ENV_ROLE]).toBe("explorer")
    expect(withRole.value.env[ENV_SID]).not.toBe("other")
    // No role: still "" (a caller cannot set one through extraEnv).
    const noRole = buildSpawnPlan(input({ extraEnv: { [ENV_ROLE]: "lead" } }))
    expect(noRole.ok).toBe(true)
    if (!noRole.ok) return
    expect(noRole.value.env[ENV_ROLE]).toBe("")
  })
})

describe("budget env (soft warnings)", () => {
  const budgetEnv = {
    [ENV_BUDGET]: '{"deadlineSec":600}',
    [ENV_STARTED_AT]: "2026-01-01T00:00:00.000Z",
  }

  it("passes the budget env to the child", () => {
    const r = buildSpawnPlan(input({ budgetEnv }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.env[ENV_BUDGET]).toBe('{"deadlineSec":600}')
    expect(r.value.env[ENV_STARTED_AT]).toBe("2026-01-01T00:00:00.000Z")
  })

  it("extraEnv cannot change the budget env", () => {
    const r = buildSpawnPlan(
      input({ budgetEnv, extraEnv: { [ENV_BUDGET]: '{"deadlineSec":1}', [ENV_STARTED_AT]: "x" } }),
    )
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.env[ENV_BUDGET]).toBe('{"deadlineSec":600}')
    expect(r.value.env[ENV_STARTED_AT]).toBe("2026-01-01T00:00:00.000Z")
  })

  it("no budget env: both keys are blank, so a parent budget cannot leak", () => {
    const r = buildSpawnPlan(input({ extraEnv: { [ENV_BUDGET]: '{"deadlineSec":1}' } }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.env[ENV_BUDGET]).toBe("")
    expect(r.value.env[ENV_STARTED_AT]).toBe("")
  })
})

describe("wrap-up tools env (MAJ-1)", () => {
  it("pins MINIMAL_AGENT_WRAP_UP_TOOLS to the ReportResult wire name", () => {
    const r = buildSpawnPlan(input())
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(ENV_WRAP_UP_TOOLS).toBe("MINIMAL_AGENT_WRAP_UP_TOOLS")
    expect(r.value.env[ENV_WRAP_UP_TOOLS]).toBe(REPORT_RESULT_TOOL)
  })

  it("extraEnv cannot change the wrap-up tools env", () => {
    const r = buildSpawnPlan(input({ extraEnv: { [ENV_WRAP_UP_TOOLS]: "Bash,Edit" } }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.env[ENV_WRAP_UP_TOOLS]).toBe(REPORT_RESULT_TOOL)
  })

  it("the wire name follows the core auto-prefix rule for the manifest tool", () => {
    // Core computeEffectiveName: camelName ?? deriveCamelName(name), then the tool name.
    const m = manifest as unknown as {
      name: string
      camelName?: string
      headless: { tools: { trigger: { tool?: { name: string; explicitName?: boolean } } }[] }
    }
    const tool = m.headless.tools.find((t) => t.trigger.tool?.name === "ReportResult")?.trigger.tool
    expect(tool).toBeDefined()
    expect(tool?.explicitName).toBeUndefined()
    const prefix =
      m.camelName ??
      m.name
        .split(/[\s-]+/)
        .map((t) => t.charAt(0).toUpperCase() + t.slice(1))
        .join("")
    expect(`${prefix}${tool?.name}`).toBe(REPORT_RESULT_TOOL)
  })
})

describe("generic-endpoint / proxy-speedup env scrubbing (H3)", () => {
  it("scrubs all generic-endpoint and proxy-speedup env vars for non-generic providers", () => {
    const r = buildSpawnPlan(input({ model: "gpt-5", provider: "openai" }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(GENERIC_ENDPOINT_SCRUB_ENV_KEYS).toEqual([
      "MINIMAL_AGENT_ENDPOINT",
      "MINIMAL_AGENT_FORMAT",
      "MINIMAL_AGENT_API_KEY",
      "MINIMAL_AGENT_AUTH_TYPE",
      "MINIMAL_AGENT_AUTH_HEADER",
      "MINIMAL_AGENT_PROVIDER_MODEL",
      "MINIMAL_AGENT_EFFORT_LEVELS",
      "MINIMAL_AGENT_CONTEXT_WINDOW",
      "MINIMAL_AGENT_MAX_OUTPUT_TOKENS",
      "MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT",
      "MINIMAL_AGENT_PROXY_SPEEDUP_KEY",
      "MINIMAL_AGENT_PROXY_SPEEDUP_SURFACE",
      "MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM",
      "MINIMAL_AGENT_PROXY_KEY",
      "MINIMAL_AGENT_PROXY_UPSTREAM",
    ])
    for (const key of GENERIC_ENDPOINT_SCRUB_ENV_KEYS) {
      expect(r.value.env[key]).toBe("")
    }
  })

  it("keeps generic-endpoint and proxy-speedup env vars when provider is generic-endpoint", () => {
    const r = buildSpawnPlan(input({ model: "local-delta", provider: "generic-endpoint" }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    for (const key of GENERIC_ENDPOINT_SCRUB_ENV_KEYS) {
      expect(r.value.env[key]).toBeUndefined()
    }
  })

  it("does not scrub generic-endpoint env vars when provider is omitted", () => {
    const r = buildSpawnPlan(input({ provider: undefined }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    for (const key of GENERIC_ENDPOINT_SCRUB_ENV_KEYS) {
      expect(r.value.env[key]).toBeUndefined()
    }
  })
})
