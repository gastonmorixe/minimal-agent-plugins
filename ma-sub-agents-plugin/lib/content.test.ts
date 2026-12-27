/**
 * Tests for the model-facing `content` text — focused on `resultText`, the
 * payload `AgentResult` returns to the LEAD. The critical case is FIX 5: an
 * `incomplete` worker that nonetheless SALVAGED findings must surface those
 * findings (not just "NO DELIVERABLE"), so the lead can act without mining the
 * worker's raw transcript (the A2/A3 data-loss bug).
 *
 * @module sub-agents/lib/content.test
 */

import { describe, expect, it } from "bun:test"

import { diskSalvageText, fleetText, resultText, spawnToolsLine, statusDetail } from "./content.ts"
import { type SubagentRecord, type SubagentStatus, sessionId, subagentId } from "./types.ts"

function rec(status: SubagentStatus): SubagentRecord {
  return {
    id: subagentId("A2"),
    sid: sessionId("9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978"),
    label: "log-miner",
    type: "log-miner",
    model: "claude-opus-4-8",
    task: "research the AVKit ceiling and write /tmp/RESEARCH_AVKIT.md",
    isolation: "fresh",
    workspace: "inherit-cwd",
    spawnedAt: "2026-05-30T11:58:00.000Z",
    status,
    depth: 1,
    leadSid: sessionId("ba0ad20f-1111-4111-8111-111111111111"),
  }
}

it("counts incomplete workers and points to their summaries even when none finished", () => {
  const worker = rec({
    kind: "incomplete",
    endedAt: "t",
    reason: "worker reported it could not finish",
    tokens: 20,
    tools: 2,
    salvage: "No contract",
  })
  const text = fleetText([worker], Date.now())
  expect(text).toContain("0 done · 1 incomplete")
  expect(text).toContain("SubAgentsAgentResult")
  expect(text).not.toContain("no deliverable")
})

describe("resultText — incomplete with salvage (FIX 5)", () => {
  it("surfaces the salvaged findings instead of discarding them", () => {
    const text = resultText(
      rec({
        kind: "incomplete",
        endedAt: "t",
        reason: "missing 1/1 required artifact(s): /tmp/RESEARCH_AVKIT.md",
        tokens: 58_500,
        tools: 63,
        salvage:
          "AVFragmentedAsset + AVFragmentedAssetMinder is the correct Apple API for a growing single fMP4.",
        artifacts: ["/tmp/RESEARCH_AVKIT.md"],
      }),
    )
    // The actual research crosses back to the lead.
    expect(text).toContain("AVFragmentedAsset")
    expect(text).toContain("salvaged findings")
    // It is still honestly flagged as not-a-clean-success and names the missing file.
    expect(text).toMatch(/INCOMPLETE|does NOT exist/i)
    expect(text).toContain("/tmp/RESEARCH_AVKIT.md")
    // The claimed-but-absent artifact is flagged for verification.
    expect(text).toMatch(/claimed artifacts/i)
  })

  it("self-reported incomplete with salvage does not say required file (S3 M8)", () => {
    const text = resultText(
      rec({
        kind: "incomplete",
        endedAt: "t",
        reason: "worker reported it could not finish",
        tokens: 9000,
        tools: 12,
        salvage: "half of the survey is done",
        artifacts: ["/tmp/notes.md"],
      }),
    )
    expect(text).toContain("reported that it could not finish")
    expect(text).toContain("--- its summary ---\nhalf of the survey is done")
    expect(text).toContain("\nclaimed artifacts: /tmp/notes.md")
    expect(text).not.toContain("required file")
    expect(text).not.toContain("contract")
    expect(text).not.toContain("salvaged")
    expect(text).not.toMatch(/[\u2013\u2014;]/u)
  })

  it("falls back to the bare no-deliverable message when nothing was salvaged", () => {
    const text = resultText(
      rec({
        kind: "incomplete",
        endedAt: "t",
        reason: "exited without a result sentinel or any final message",
        tokens: 1200,
        tools: 4,
      }),
    )
    expect(text).toContain("WITHOUT a deliverable")
    expect(text).not.toContain("salvaged findings")
  })
})

describe("resultText — done still carries its result", () => {
  it("prints the short synthesis and token/tool counts", () => {
    const text = resultText(
      rec({
        kind: "done",
        endedAt: "t",
        result: { short: "found 3 callers", tokens: 5000, tools: 12 },
      }),
    )
    expect(text).toContain("found 3 callers")
    expect(text).toContain("12 tool calls")
  })
})

describe("resultText — failed does not hard-lie about disk", () => {
  it("says fleet status has no result, and points at possible on-disk sentinel", () => {
    const text = resultText(
      rec({
        kind: "failed",
        endedAt: "t",
        error: "timed out (budget deadline exceeded)",
      }),
    )
    expect(text).toMatch(/timed out/i)
    expect(text).toMatch(/fleet status/i)
    expect(text).toMatch(/result sentinel/i)
    // Avoid the old absolute "No result." dead-end that hid Dorothy's handoffs.
    expect(text).not.toMatch(/No result\.$/)
  })
})

describe("fleetText — the fleet sum is labeled Σctx", () => {
  it("labels the head sum Σctx and keeps ctx on the worker line", () => {
    const text = fleetText(
      [
        rec({
          kind: "done",
          endedAt: "t",
          result: { short: "s", tokens: 61_300, tools: 8, output: 2800 },
        }),
      ],
      Date.parse("2026-05-30T12:00:00.000Z"),
    )
    const [head, , row] = text.split("\n")
    expect(head).toBe(
      "Fleet: 0 running · 0 queued · 1 done · 0 failed · 0 stopped · Σctx 61.3k · out 2.8k",
    )
    expect(row).toContain("done · ctx 61.3k · out 2.8k")
  })
})

describe("tool list lines (spawn result and AgentStatus)", () => {
  const SENT = [
    "Read",
    "Glob",
    "Grep",
    "Bash",
    "Edit",
    "Write",
    "WebSearch",
    "Fetch",
    "SubAgentsMailbox",
    "SubAgentsReportResult",
    "ReportResult",
  ]
  const NAMES = "Bash, Edit, Fetch, Glob, Grep, Read, SubAgentsMailbox, WebSearch, Write"
  const running: SubagentStatus = {
    kind: "running",
    pid: 1,
    startedAt: "2026-05-30T11:59:00.000Z",
    progress: { tokens: 0, tools: 0 },
  }
  const NOW = Date.parse("2026-05-30T12:00:00.000Z")

  it("the spawn result line names the sent tools, sorted, without the result tools", () => {
    expect(spawnToolsLine({ ...rec(running), id: subagentId("A1"), tools: SENT })).toBe(
      `Tools of A1: ${NAMES}.`,
    )
  })

  it("AgentStatus has a tools line after the inherit line", () => {
    const r: SubagentRecord = {
      ...rec(running),
      inherit: "inherit: profile:none tools:role(11) mode:none",
      tools: SENT,
    }
    const lines = statusDetail(r, NOW).split("\n")
    const at = lines.indexOf("inherit: profile:none tools:role(11) mode:none")
    expect(at).toBeGreaterThan(-1)
    expect(lines[at + 1]).toBe(`tools: ${NAMES}`)
  })

  it("shows no tools line when no list was sent (the child has all tools)", () => {
    expect(spawnToolsLine(rec(running))).toBe("")
    expect(statusDetail(rec(running), NOW)).not.toContain("tools: ")
  })

  it("the lines have no em dash, en dash or semicolon", () => {
    const text = `${spawnToolsLine({ ...rec(running), tools: SENT })}\n${statusDetail({ ...rec(running), tools: SENT }, NOW)}`
    expect(text).not.toMatch(/[\u2013\u2014;]/u)
  })
})

describe("diskSalvageText — AgentResult defense for failed+on-disk sentinel", () => {
  it("surfaces the handoff and keeps the failure reason visible", () => {
    const text = diskSalvageText(
      "A1",
      "failed",
      "timed out (budget deadline exceeded)",
      "full research summary that must not be lost",
      ["/tmp/findings.md"],
    )
    expect(text).toContain("must not be lost")
    expect(text).toMatch(/salvaged findings/i)
    expect(text).toMatch(/timed out/i)
    expect(text).toContain("/tmp/findings.md")
    expect(text).toMatch(/marked failed/i)
  })
})

describe("resultText: unapplied mail (S3 M2 step 5)", () => {
  it("adds one line with the clauses, and an old record has no line", () => {
    const base = {
      kind: "incomplete" as const,
      endedAt: "2026-12-15T11:00:00.000Z",
      reason: "worker reported it could not finish",
      tokens: 0,
      tools: 0,
      salvage: "half done",
    }
    const text = resultText(
      rec({ ...base, unapplied: ["m-1"], unappliedNote: 'm-1 (lead, note: "Budget notice")' }),
    )
    expect(text).toEndWith(
      '\n\nIt did not see these messages before it stopped: m-1 (lead, note: "Budget notice"). Post again with kind continue if one still matters.',
    )
    expect(resultText(rec(base))).not.toContain("did not see")
  })
})
