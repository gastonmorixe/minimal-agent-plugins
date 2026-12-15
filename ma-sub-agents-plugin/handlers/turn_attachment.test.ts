/**
 * The lead shape of the turn-attachment factory (S6 D1, T2, T5, E13): one
 * object that is the fleet producer and the lead drain.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { SidebandApi } from "@minimal-agent/core/plugin-api/types/sideband"

import { noteHeartbeatTick } from "../lib/headless-supervisor.ts"
import { resetLeadWakes } from "../lib/lead-delivery.ts"
import { pushDigest, resetLeadOutbox } from "../lib/lead-outbox.ts"
import {
  cursorFileFor,
  drainUnreadMessages,
  mailboxPathFor,
  peekUnreadMessages,
  postMessage,
  resetMailboxCursor,
} from "../lib/mailbox.ts"
import { resolveSessionsDir } from "../lib/runtime.ts"
import { ENV_ID, ENV_LEAD } from "../lib/spawn-plan.ts"

import makeSubagentsAttachment from "./turn_attachment.ts"

const LEAD = "ba0ad20f-2222-4222-8222-222222222222"
const NOW = "2026-05-30T12:00:00.000Z"
const sb = { render: () => "" } as unknown as SidebandApi

describe("turn_attachment lead drain (S6 D1)", () => {
  let dir: string
  const saved: Record<string, string | undefined> = {}
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "subagents-ta-"))
    for (const k of [ENV_LEAD, ENV_ID, "MINIMAL_AGENT_HOME"]) saved[k] = process.env[k]
    delete process.env[ENV_LEAD]
    delete process.env[ENV_ID]
    process.env.MINIMAL_AGENT_HOME = dir
    resetMailboxCursor()
    resetLeadWakes()
    resetLeadOutbox()
  })
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    noteHeartbeatTick(LEAD, 0)
    resetMailboxCursor()
    resetLeadWakes()
    resetLeadOutbox()
    rmSync(dir, { recursive: true, force: true })
  })

  it("gives the alert with the message id and the digest once, and keeps a note unread", () => {
    const mailPath = mailboxPathFor(resolveSessionsDir(process.env), LEAD)
    postMessage(mailPath, {
      id: "m-note0001",
      ts: NOW,
      from: "A3",
      to: "lead",
      kind: "note",
      body: "halfway",
    })
    postMessage(mailPath, {
      id: "m-1a2b3c4d",
      ts: NOW,
      from: "A3",
      to: "lead",
      kind: "blocker",
      body: "NEED-KEY-7",
    })
    pushDigest(LEAD, "Sub-agent A3 (worker) finished: done.")

    const out = makeSubagentsAttachment({ sessionId: LEAD, sideband: sb })
    expect("toAttachment" in out).toBe(true)
    expect("consumeAll" in out).toBe(true)
    const blocks = out.consumeAll()
    expect(blocks).toHaveLength(2)
    expect(blocks[0]?.text).toBe(
      "Sub-agent mailbox alert:\n1. [A3 blocker (m-1a2b3c4d)] NEED-KEY-7",
    )
    expect(blocks[1]?.text).toBe("Sub-agent A3 (worker) finished: done.")
    for (const b of blocks)
      expect((b as { sideband?: unknown }).sideband).toEqual({ kind: "mailbox" })
    // T5: one time only.
    expect(out.consumeAll()).toEqual([])
    // E13: the note stays unread for `read`.
    expect(drainUnreadMessages(mailPath, "lead").map((m) => m.id)).toEqual(["m-note0001"])
  })

  it("gives no block when nothing waits", () => {
    const out = makeSubagentsAttachment({ sessionId: LEAD, sideband: sb })
    expect(out.consumeAll()).toEqual([])
  })

  it("while the TUI heartbeat ticks, the drain takes nothing (the heartbeat injects it)", () => {
    const mailPath = mailboxPathFor(resolveSessionsDir(process.env), LEAD)
    postMessage(mailPath, {
      id: "m-tui00001",
      ts: NOW,
      from: "A3",
      to: "lead",
      kind: "blocker",
      body: "NEED-KEY-8",
    })
    pushDigest(LEAD, "Sub-agent A3 (worker) finished: done.")
    const out = makeSubagentsAttachment({ sessionId: LEAD, sideband: sb })
    noteHeartbeatTick(LEAD)
    expect(out.consumeAll()).toEqual([])
    // The mail stays unread for the heartbeat tick.
    expect(drainUnreadMessages(mailPath, "lead").map((m) => m.id)).toEqual(["m-tui00001"])
    // After the heartbeat stops, the drain delivers the digest.
    noteHeartbeatTick(LEAD, 0)
    expect(out.consumeAll().map((b) => b.text)).toEqual(["Sub-agent A3 (worker) finished: done."])
  })

  it("with no session id is a producer with an empty drain", () => {
    const out = makeSubagentsAttachment({ sessionId: null, sideband: sb })
    expect(out.toAttachment()).toBeNull()
    expect(out.consumeAll()).toEqual([])
  })

  it("S2 T11 (LR): a committed lead seam does not push the same blocker to the next process", () => {
    const mailPath = mailboxPathFor(resolveSessionsDir(process.env), LEAD)
    postMessage(mailPath, {
      id: "m-note0001",
      ts: NOW,
      from: "A3",
      to: "lead",
      kind: "note",
      body: "halfway",
    })
    postMessage(mailPath, {
      id: "m-1a2b3c4d",
      ts: NOW,
      from: "A3",
      to: "lead",
      kind: "blocker",
      body: "NEED-KEY-7",
    })
    const first = makeSubagentsAttachment({ sessionId: LEAD, sideband: sb })
    expect(
      first
        .consumeAll()
        .map((b) => b.text)
        .join("\n"),
    ).toContain("NEED-KEY-7")
    // Before the commit the state file does not exist (S2 4.4: persist first).
    expect(existsSync(cursorFileFor(mailPath, "lead") as string)).toBe(false)
    first.commit?.()
    expect(existsSync(cursorFileFor(mailPath, "lead") as string)).toBe(true)
    // A new lead process.
    resetMailboxCursor()
    resetLeadWakes()
    const second = makeSubagentsAttachment({ sessionId: LEAD, sideband: sb })
    expect(
      second
        .consumeAll()
        .map((b) => b.text)
        .join("\n"),
    ).not.toContain("NEED-KEY-7")
    // The note before the blocker is still unread.
    expect(peekUnreadMessages(mailPath, "lead").messages.map((m) => m.id)).toEqual(["m-note0001"])
  })

  it("S2 4.2/4.4: a worker push block has the sideband mark and commit writes the state", () => {
    const savedLead = process.env[ENV_LEAD]
    const savedId = process.env[ENV_ID]
    process.env[ENV_LEAD] = LEAD
    process.env[ENV_ID] = "A1"
    try {
      const mailPath = mailboxPathFor(resolveSessionsDir(process.env), LEAD)
      postMessage(mailPath, {
        id: "m-1a2b3c4d",
        ts: NOW,
        from: "lead",
        to: "A1",
        kind: "note",
        body: "use v2",
      })
      const out = makeSubagentsAttachment({ sessionId: LEAD, sideband: sb })
      const blocks = out.consumeAll()
      expect(blocks[0]?.text).toContain("use v2")
      expect((blocks[0] as { sideband?: unknown }).sideband).toEqual({ kind: "mailbox" })
      expect(existsSync(cursorFileFor(mailPath, "A1") as string)).toBe(false)
      out.commit?.()
      expect(existsSync(cursorFileFor(mailPath, "A1") as string)).toBe(true)
      resetMailboxCursor()
      const again = makeSubagentsAttachment({ sessionId: LEAD, sideband: sb })
      expect(again.consumeAll()).toEqual([])
    } finally {
      if (savedLead === undefined) delete process.env[ENV_LEAD]
      else process.env[ENV_LEAD] = savedLead
      if (savedId === undefined) delete process.env[ENV_ID]
      else process.env[ENV_ID] = savedId
    }
  })
})
