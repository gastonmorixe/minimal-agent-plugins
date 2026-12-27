import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import mailboxHandler from "../handlers/mailbox.ts"

import type { TUIContext } from "./host-types.ts"
import { formatPeersReport, peerEntries, publicPeerRole, UNKNOWN_PEER_ROLE } from "./peers.ts"
import { ENV_ID, ENV_LEAD } from "./spawn-plan.ts"
import { SubagentStore } from "./store.ts"
import type { SessionId, SubagentId, SubagentRecord } from "./types.ts"

const sid = (s: string): SessionId => s as SessionId
const aid = (s: string): SubagentId => s as SubagentId

function makeRecord(
  overrides: Partial<SubagentRecord> & { readonly id: SubagentId },
): SubagentRecord {
  return {
    sid: sid(`sid-${overrides.id}-secret-uuid`),
    label: `PRIVATE_WIDGET_LABEL_${overrides.id}_PINE-99`,
    type: "explorer",
    model: "gemini-4-neon",
    task: `SECRET_TASK_TEXT_${overrides.id}_MINT-42`,
    isolation: "fresh",
    workspace: "inherit-cwd",
    spawnedAt: "2026-12-27T18:00:00.000Z",
    status: {
      kind: "running",
      pid: 12345,
      startedAt: "2026-12-27T18:00:00.000Z",
      progress: { tools: 0, tokens: 0 },
    },
    depth: 1,
    leadSid: sid("lead-sid-0001"),
    ...overrides,
  }
}

describe("publicPeerRole allowlist", () => {
  it("allows shipped built-in roles and inline, and maps unknown or custom types to a fixed value", () => {
    for (const builtin of [
      "explorer",
      "planner",
      "worker",
      "reviewer",
      "integrator",
      "log-miner",
      "inline",
    ]) {
      expect(publicPeerRole(builtin)).toBe(builtin)
    }
    expect(publicPeerRole("secret-PINE-99-handler")).toBe(UNKNOWN_PEER_ROLE)
    expect(publicPeerRole("custom-audit-clerk")).toBe(UNKNOWN_PEER_ROLE)
    expect(publicPeerRole("Explorer")).toBe(UNKNOWN_PEER_ROLE)
    expect(publicPeerRole("")).toBe(UNKNOWN_PEER_ROLE)
  })
})

describe("peerEntries and formatPeersReport (zero free-text)", () => {
  it("exposes only id, allowlisted role, state, and self — never label, task, custom type, sid, or result", () => {
    const records: SubagentRecord[] = [
      makeRecord({ id: aid("A1"), type: "explorer" }),
      makeRecord({ id: aid("A2"), type: "reviewer" }),
      makeRecord({ id: aid("A3"), type: "secret-custom-PINE-99-agent" }),
      makeRecord({
        id: aid("A4"),
        type: "inline",
        status: {
          kind: "done",
          endedAt: "2026-12-27T18:01:00.000Z",
          result: { short: "SECRET_RESULT_168", tokens: 10, tools: 1 },
        },
      }),
      makeRecord({ id: aid("A5"), depth: 2, type: "explorer" }),
    ]

    const entries = peerEntries(records, "A1", 1)
    expect(entries).toEqual([
      { id: aid("A1"), role: "explorer", state: "running", self: true },
      { id: aid("A2"), role: "reviewer", state: "running", self: false },
      { id: aid("A3"), role: UNKNOWN_PEER_ROLE, state: "running", self: false },
      { id: aid("A4"), role: "inline", state: "done", self: false },
    ])

    const report = formatPeersReport(records, "A1", 1)
    expect(report.count).toBe(4)
    expect(report.content).toContain("A1 (you)")
    expect(report.content).toContain("reviewer")
    expect(report.content).toContain(UNKNOWN_PEER_ROLE)
    expect(report.content).toContain("inline")
    expect(report.content).not.toContain("secret-custom")
    expect(report.content).not.toContain("PRIVATE_WIDGET_LABEL")
    expect(report.content).not.toContain("PINE-99")
    expect(report.content).not.toContain("SECRET_TASK_TEXT")
    expect(report.content).not.toContain("MINT-42")
    expect(report.content).not.toContain("secret-uuid")
    expect(report.content).not.toContain("SECRET_RESULT_168")
    expect(report.content).not.toContain("A5")
  })

  it("fails closed when a worker's depth is unknown, while still allowing lead to view all peers", () => {
    const records: SubagentRecord[] = [
      makeRecord({ id: aid("A1"), depth: 1, type: "explorer" }),
      makeRecord({ id: aid("A2"), depth: 2, type: "secret-nested-role" }),
    ]

    expect(peerEntries(records, "A9", undefined)).toEqual([])
    const workerReport = formatPeersReport(records, "A9", undefined)
    expect(workerReport.count).toBe(0)
    expect(workerReport.content).toBe("No sub-agents in this group.")

    const leadEntries = peerEntries(records, "lead", undefined)
    expect(leadEntries).toEqual([
      { id: aid("A1"), role: "explorer", state: "running", self: false },
      { id: aid("A2"), role: UNKNOWN_PEER_ROLE, state: "running", self: false },
    ])
  })
})

describe("Mailbox handler action: peers", () => {
  let homeDir: string
  let sessionsDir: string

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "ma-peers-test-"))
    sessionsDir = join(homeDir, "sessions")
    mkdirSync(sessionsDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true })
  })

  it("returns only id, allowlisted role, and live status with zero model-authored or custom-type text", async () => {
    const leadSid = sid("lead-peers-1")
    const store = new SubagentStore(leadSid, { dir: sessionsDir })
    store.upsert(makeRecord({ id: aid("A1"), leadSid, type: "explorer" }))
    store.upsert(makeRecord({ id: aid("A2"), leadSid, type: "reviewer" }))
    store.upsert(makeRecord({ id: aid("A3"), leadSid, type: "private-audit-ZEBRA" }))

    const ctx = {
      trigger: { type: "tool", input: { action: "peers" } },
      env: { [ENV_ID]: "A1", [ENV_LEAD]: leadSid, MINIMAL_AGENT_HOME: homeDir },
    } as unknown as TUIContext

    const res = await mailboxHandler(ctx)
    expect(res.kind).toBe("tool_result")
    if (res.kind !== "tool_result") return
    expect(res.is_error).toBeUndefined()
    expect(res.content).toContain("A1 (you)")
    expect(res.content).toContain("A2")
    expect(res.content).toContain("reviewer")
    expect(res.content).toContain("A3")
    expect(res.content).toContain(UNKNOWN_PEER_ROLE)
    expect(res.content).not.toContain("private-audit-ZEBRA")
    expect(res.content).not.toContain("PRIVATE_WIDGET_LABEL")
    expect(res.content).not.toContain("PINE-99")
    expect(res.content).not.toContain("SECRET_TASK_TEXT")
  })

  it("returns no peers when the calling worker record is missing (unknown depth)", async () => {
    const leadSid = sid("lead-peers-2")
    const store = new SubagentStore(leadSid, { dir: sessionsDir })
    store.upsert(makeRecord({ id: aid("A1"), leadSid, type: "explorer" }))
    store.upsert(makeRecord({ id: aid("A2"), leadSid, type: "reviewer" }))

    const ctx = {
      trigger: { type: "tool", input: { action: "peers" } },
      env: { [ENV_ID]: "A99", [ENV_LEAD]: leadSid, MINIMAL_AGENT_HOME: homeDir },
    } as unknown as TUIContext

    const res = await mailboxHandler(ctx)
    expect(res.kind).toBe("tool_result")
    if (res.kind !== "tool_result") return
    expect(res.is_error).toBeUndefined()
    expect(res.content).toBe("No sub-agents in this group.")
    expect(res.content).not.toContain("A1")
    expect(res.content).not.toContain("A2")
  })
})
