/**
 * Integration tests of the one mailbox delivery state (S3 M1, M2, M5 and
 * 25-delivery-state.md, W3 memory only): the lead alert, `read`, the worker
 * push drain and the report gate share one state.
 *
 * @module sub-agents/mailbox-delivery.test
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import mailboxHandler from "./handlers/mailbox.ts"
import reportResult, { resetReportGate } from "./handlers/report_result.ts"
import type { TUIContext } from "./lib/host-types.ts"
import { createLeadDrain, LEAD_READER, resetLeadWakes } from "./lib/lead-delivery.ts"
import { resetLeadOutbox } from "./lib/lead-outbox.ts"
import {
  createWorkerMailboxDrain,
  mailboxPathFor,
  makeMailId,
  peekUnreadMessages,
  postMessage,
  resetMailboxCursor,
} from "./lib/mailbox.ts"
import { resolveSessionsDir } from "./lib/runtime.ts"
import { ENV_RESULT_PATH } from "./lib/spawn.ts"
import { ENV_ID, ENV_LEAD } from "./lib/spawn-plan.ts"
import { SubagentStore } from "./lib/store.ts"
import { runSupervisor } from "./lib/supervisor-shell.ts"
import { type SubagentRecord, type SubagentStatus, sessionId, subagentId } from "./lib/types.ts"

const LEAD = "ba0ad20f-2222-4222-8222-222222222222"
const NOW = "2026-12-15T11:00:00.000Z"

function makeRec(id: string, status: SubagentStatus): SubagentRecord {
  return {
    id: subagentId(id),
    sid: sessionId("9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6901"),
    label: "w",
    type: "inline",
    model: "m",
    task: "t",
    isolation: "fresh",
    workspace: "inherit-cwd",
    spawnedAt: NOW,
    status,
    depth: 1,
    leadSid: sessionId(LEAD),
  }
}

describe("mailbox delivery state across consumers (W3)", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "subagents-delivery-"))
    resetMailboxCursor()
    resetLeadWakes()
    resetLeadOutbox()
    resetReportGate()
  })
  afterEach(() => {
    resetMailboxCursor()
    resetLeadWakes()
    resetLeadOutbox()
    resetReportGate()
    rmSync(dir, { recursive: true, force: true })
  })

  it("W3: lead alert keeps notes unseen for read", async () => {
    const sdir = resolveSessionsDir({ MINIMAL_AGENT_HOME: dir })
    const store = new SubagentStore(LEAD, { dir: sdir })
    store.upsert(
      makeRec("A1", {
        kind: "running",
        pid: 101,
        startedAt: NOW,
        progress: { tools: 1, tokens: 10 },
      }),
    )
    const mailPath = mailboxPathFor(sdir, LEAD)
    const post = (kind: string, body: string): void =>
      postMessage(mailPath, { id: makeMailId(), ts: NOW, from: "A1", to: "lead", kind, body })
    post("note", "halfway there")
    post("blocker", "missing API key")
    const emitted: { channel: string; payload: unknown }[] = []
    runSupervisor({
      store,
      probeDeps: {
        pidAlive: () => true,
        readResult: () => undefined,
        readProgress: () => undefined,
        readFinalText: () => undefined,
        missingArtifacts: () => [],
        readCrash: () => undefined,
      },
      emit: (channel, payload) => emitted.push({ channel, payload }),
      kill: () => {},
      sessionsDir: sdir,
      leadSid: LEAD,
      now: () => new Date(NOW),
      tick: 1,
      ansi: false,
    })
    const alerts = emitted.filter(
      (e) => (e.payload as { source?: string }).source === "subagents:mailbox",
    )
    expect(alerts).toHaveLength(1)
    // The tick only wakes (S6 D1). The lead drain gives the body and marks it.
    const wake = (alerts[0]?.payload as { text?: string } | undefined)?.text ?? ""
    expect(wake).toContain("blocker from A1")
    expect(wake).not.toContain("missing API key")
    const blocks = createLeadDrain(mailPath, LEAD).consumeAll()
    const text = blocks.map((b) => b.text).join("\n")
    expect(text).toContain("missing API key")
    expect(text).not.toContain("halfway there")
    const read = await mailboxHandler({
      trigger: { type: "tool", input: { action: "read" } },
      env: { MINIMAL_AGENT_HOME: dir },
      agent: { sessionId: LEAD },
    } as unknown as TUIContext)
    const lines = read.content.split("\n")
    expect(lines.find((l) => l.includes("halfway there"))).toEndWith("(new)")
    expect(lines.find((l) => l.includes("missing API key"))).not.toEndWith("(new)")
  })

  it("read then drain then gate: each message shown once", async () => {
    const sessionsDir = resolveSessionsDir({ MINIMAL_AGENT_HOME: dir })
    const mailPath = mailboxPathFor(sessionsDir, LEAD)
    const id = makeMailId()
    postMessage(mailPath, { id, ts: NOW, from: "lead", to: "A1", kind: "note", body: "use v2" })
    const env = {
      MINIMAL_AGENT_HOME: dir,
      [ENV_RESULT_PATH]: join(sessionsDir, "w.result.json"),
      [ENV_LEAD]: LEAD,
      [ENV_ID]: "A1",
    }
    const read = await mailboxHandler({
      trigger: { type: "tool", input: { action: "read" } },
      env,
    } as unknown as TUIContext)
    expect(read.content).toContain(id)
    expect(createWorkerMailboxDrain(mailPath, "A1").consumeAll()).toEqual([])
    const res = await reportResult({
      trigger: { type: "tool", input: { summary: "done" } },
      env,
    } as unknown as TUIContext)
    expect(res.is_error).toBeUndefined()
  })

  it("LR: a resumed lead does not get an old blocker again after a committed seam", () => {
    const sessionsDir = resolveSessionsDir({ MINIMAL_AGENT_HOME: dir })
    const mailPath = mailboxPathFor(sessionsDir, LEAD)
    postMessage(mailPath, {
      id: "m-note",
      ts: NOW,
      from: "A1",
      to: "lead",
      kind: "note",
      body: "halfway there",
    })
    postMessage(mailPath, {
      id: "m-block",
      ts: NOW,
      from: "A1",
      to: "lead",
      kind: "blocker",
      body: "missing API key",
    })
    const first = createLeadDrain(mailPath, LEAD)
    const blocks = first.consumeAll()
    expect(blocks.map((b) => b.text).join("\n")).toContain("missing API key")
    expect(blocks[0]?.sideband).toEqual({ kind: "mailbox" })
    first.commit()
    // A new lead process: memory is gone, the state file stays.
    resetMailboxCursor()
    resetLeadWakes()
    const second = createLeadDrain(mailPath, LEAD)
    expect(
      second
        .consumeAll()
        .map((b) => b.text)
        .join("\n"),
    ).not.toContain("missing API key")
    // The note before the blocker is still unread.
    expect(peekUnreadMessages(mailPath, LEAD_READER).messages.map((m) => m.id)).toEqual(["m-note"])
  })
})
