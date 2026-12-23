import { describe, expect, it } from "bun:test"

import { BUN_ISOLATION_FLAGS } from "@minimal-agent/core/plugin-api/utils/self-spawn"

import { DEFAULT_POLICY } from "./guard.ts"
import {
  resolveAgentBin,
  resolveAutoTier,
  resolveCredentialName,
  resolveDepth,
  resolveLeadEffort,
  resolveModelOverride,
  resolvePolicy,
  resolveTokenBudget,
} from "./runtime.ts"

describe("resolveAgentBin", () => {
  it("prefers MINIMAL_AGENT_BIN (split on whitespace), in both run modes", () => {
    const env = { MINIMAL_AGENT_BIN: "bun run /x/index.ts" }
    expect(resolveAgentBin(env, [])).toEqual(["bun", "run", "/x/index.ts"])
    expect(resolveAgentBin(env, [], { execPath: "/opt/ma", standalone: true })).toEqual([
      "bun",
      "run",
      "/x/index.ts",
    ])
  })
  it("source run: [execPath, ...flags, entry]", () => {
    expect(
      resolveAgentBin({}, ["/usr/bin/bun", "/repo/src/index.ts", "--flag"], {
        execPath: "/usr/bin/bun",
        standalone: false,
      }),
    ).toEqual(["/usr/bin/bun", ...BUN_ISOLATION_FLAGS, "/repo/src/index.ts"])
  })
  it("source run uses execPath, not argv[0]", () => {
    expect(
      resolveAgentBin({}, ["bun", "/repo/src/index.ts"], {
        execPath: "/home/u/.bun/bin/bun",
        standalone: false,
      }),
    ).toEqual(["/home/u/.bun/bin/bun", ...BUN_ISOLATION_FLAGS, "/repo/src/index.ts"])
  })
  it("compiled: just the binary, never the literal bun or the /$bunfs entry", () => {
    expect(
      resolveAgentBin({}, ["bun", "/$bunfs/root/minimal-agent", "-p", "x"], {
        execPath: "/usr/local/bin/minimal-agent",
        standalone: true,
      }),
    ).toEqual(["/usr/local/bin/minimal-agent"])
  })
  it("a blank MINIMAL_AGENT_BIN is ignored", () => {
    expect(
      resolveAgentBin({ MINIMAL_AGENT_BIN: "   " }, ["bun", "/e.ts"], {
        execPath: "/b",
        standalone: false,
      }),
    ).toEqual(["/b", ...BUN_ISOLATION_FLAGS, "/e.ts"])
  })
})

describe("resolveDepth", () => {
  it("0 by default; reads the depth env marker", () => {
    expect(resolveDepth({})).toBe(0)
    expect(resolveDepth({ MINIMAL_AGENT_SUBAGENT_DEPTH: "2" })).toBe(2)
    expect(resolveDepth({ MINIMAL_AGENT_SUBAGENT_DEPTH: "junk" })).toBe(0)
  })
})

describe("resolveModelOverride", () => {
  it("is empty by default (model-agnostic: NO hardcoded SKU fallback)", () => {
    expect(resolveModelOverride({})).toBe("")
  })
  it("honors the explicit env override", () => {
    expect(resolveModelOverride({ MINIMAL_AGENT_SUBAGENT_MODEL: "gpt-5.5" })).toBe("gpt-5.5")
    expect(resolveModelOverride({ MINIMAL_AGENT_SUBAGENT_MODEL: "claude-opus-4-8" })).toBe(
      "claude-opus-4-8",
    )
  })
  it("treats whitespace-only as unset", () => {
    expect(resolveModelOverride({ MINIMAL_AGENT_SUBAGENT_MODEL: "   " })).toBe("")
  })
})

describe("resolveCredentialName", () => {
  it("is empty with no env and no argv flag", () => {
    expect(resolveCredentialName({}, ["bun", "index.ts"])).toBe("")
  })
  it("prefers MINIMAL_AGENT_CREDENTIAL_NAME env", () => {
    expect(
      resolveCredentialName({ MINIMAL_AGENT_CREDENTIAL_NAME: "openai-chatgpt-oauth-2" }, [
        "bun",
        "index.ts",
        "--credential-name",
        "other",
      ]),
    ).toBe("openai-chatgpt-oauth-2")
  })
  it("reads --credential-name from argv (Brittany lead)", () => {
    expect(
      resolveCredentialName({}, [
        "bun",
        "index.ts",
        "--provider",
        "openai",
        "--credential-name",
        "openai-chatgpt-oauth-2",
      ]),
    ).toBe("openai-chatgpt-oauth-2")
  })
  it("ignores a bare --credential-name with no value", () => {
    expect(resolveCredentialName({}, ["bun", "index.ts", "--credential-name"])).toBe("")
  })
})

describe("resolveLeadEffort", () => {
  it("reads MINIMAL_AGENT_EFFORT from env (publishResolvedRequestEnv)", () => {
    expect(resolveLeadEffort({ MINIMAL_AGENT_EFFORT: "xhigh" }, [])).toBe("xhigh")
  })
  it("falls back to --effort on argv", () => {
    expect(resolveLeadEffort({}, ["bun", "index.ts", "--effort", "high"])).toBe("high")
  })
  it("is empty when neither is set", () => {
    expect(resolveLeadEffort({}, ["bun", "index.ts"])).toBe("")
  })
})

describe("resolveAutoTier", () => {
  it("is OFF by default (workers inherit the lead's model, no downgrade)", () => {
    expect(resolveAutoTier({})).toBe(false)
  })
  it("is ON only for the exact opt-in value", () => {
    expect(resolveAutoTier({ MINIMAL_AGENT_SUBAGENT_AUTO_TIER: "1" })).toBe(true)
    expect(resolveAutoTier({ MINIMAL_AGENT_SUBAGENT_AUTO_TIER: "0" })).toBe(false)
    expect(resolveAutoTier({ MINIMAL_AGENT_SUBAGENT_AUTO_TIER: "true" })).toBe(false)
  })
})

describe("resolvePolicy", () => {
  it("returns the defaults with no env", () => {
    expect(resolvePolicy({})).toEqual(DEFAULT_POLICY)
  })
  it("raises caps for extreme fleets via env", () => {
    const p = resolvePolicy({
      MINIMAL_AGENT_SUBAGENT_MAX_CONCURRENT: "64",
      MINIMAL_AGENT_SUBAGENT_MAX_TOTAL: "500",
      MINIMAL_AGENT_SUBAGENT_MAX_DEPTH: "3",
    })
    expect(p).toEqual({ maxDepth: 3, maxConcurrent: 64, maxTotal: 500 })
  })
  it("ignores non-positive / junk overrides (keeps the default)", () => {
    expect(resolvePolicy({ MINIMAL_AGENT_SUBAGENT_MAX_CONCURRENT: "0" }).maxConcurrent).toBe(
      DEFAULT_POLICY.maxConcurrent,
    )
    expect(resolvePolicy({ MINIMAL_AGENT_SUBAGENT_MAX_TOTAL: "nope" }).maxTotal).toBe(
      DEFAULT_POLICY.maxTotal,
    )
  })
})

describe("resolveTokenBudget", () => {
  it("defaults to 200k; honors override", () => {
    expect(resolveTokenBudget({})).toBe(200_000)
    expect(resolveTokenBudget({ MINIMAL_AGENT_SUBAGENT_TOKEN_BUDGET: "1000000" })).toBe(1_000_000)
  })
})
