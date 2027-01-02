/**
 * Handler smoke tests: drive the tool entry points + the inbox attachment
 * against a temp home, asserting the model-facing contract (tool_result shape,
 * the intercom-inbox attachment block, seen-cursor advance).
 *
 * @module handlers.test
 */

import { mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { NO_SIDEBAND } from "@minimal-agent/core/host/sideband"

import { pluginSideband } from "../tests/support/sideband.ts"

import inboxHandler from "./handlers/inbox.ts"
import makeInboxAttachment, { InboxAttachment } from "./handlers/inbox_attachment.ts"
import peersHandler from "./handlers/peers.ts"
import sendHandler from "./handlers/send.ts"
import { advanceCursor, readCursor } from "./lib/cursors.ts"
import { buildEnvelope, type EnvelopeFrom } from "./lib/envelope.ts"
import type { AgentContext, TUIContext } from "./lib/host-types.ts"
import { appendEnvelope } from "./lib/inbox.ts"
import { cursorPath, inboxPath, presencePath } from "./lib/paths.ts"
import { type PresenceRecord, writePresence } from "./lib/presence.ts"

const sb = await pluginSideband()

let home: string
let env: NodeJS.ProcessEnv

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "intercom-handlers-"))
  env = { MINIMAL_AGENT_HOME: home }
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

function agent(sid: string, pid: number): AgentContext {
  return { sessionId: sid, pid, model: "claude-opus-4-8", version: "0.1.0" }
}

function toolCtx(
  sid: string,
  pid: number,
  name: string,
  input: Record<string, unknown>,
): TUIContext {
  return {
    trigger: { type: "tool", name, input },
    packageDir: "/plugin",
    cwd: "/work",
    env: env as Record<string, string>,
    abort: new AbortController().signal,
    stdout: process.stdout,
    stdin: process.stdin,
    stderr: process.stderr,
    agent: agent(sid, pid),
  }
}

function presence(sid: string, pid: number): PresenceRecord {
  return {
    v: 1,
    sid,
    short: sid.slice(0, 6),
    pid,
    host: hostname(),
    ts: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    agentVersion: "0.1.0",
    model: "claude-opus-4-8",
    cwd: "/work",
    projectRoot: "/work",
    phase: "active",
    activity: null,
  }
}

describe("Peers list", () => {
  it("reports no peers when alone", async () => {
    const res = await peersHandler(toolCtx("solo-1", process.pid, "Peers", { action: "list" }))
    expect(res.kind).toBe("tool_result")
    if (res.kind === "tool_result") expect(res.content).toContain("only one running")
  })

  it("lists a present live peer (json)", async () => {
    // a peer with OUR pid so the liveness probe says alive
    writePresence(presencePath("peer-xyz", env), presence("peer-xyz", process.pid))
    const res = await peersHandler(
      toolCtx("me-aaaa", process.pid, "Peers", { action: "list", format: "json" }),
    )
    if (res.kind === "tool_result") {
      const parsed = JSON.parse(res.content) as { peers: { sid: string }[] }
      expect(parsed.peers.some((p) => p.sid === "peer-xyz")).toBe(true)
    }
  })
})

describe("Send", () => {
  it("requires to + body", async () => {
    const noTo = await sendHandler(toolCtx("a-1", process.pid, "Send", { body: "x" }))
    expect(noTo.kind === "tool_result" && noTo.is_error).toBe(true)
    const noBody = await sendHandler(toolCtx("a-1", process.pid, "Send", { to: "x" }))
    expect(noBody.kind === "tool_result" && noBody.is_error).toBe(true)
  })

  it("delivers to a present peer", async () => {
    writePresence(presencePath("peer-bbb", env), presence("peer-bbb", process.pid))
    const res = await sendHandler(
      toolCtx("me-aaa", process.pid, "Send", { to: "peer-b", body: "hi", kind: "message" }),
    )
    expect(res.kind).toBe("tool_result")
    if (res.kind === "tool_result") {
      expect(res.is_error).toBeFalsy()
      expect(res.content).toContain("Delivered")
      // Bare closer: host must not promote the last message line onto `╰`.
      expect(res.displayFooter).toBe("")
      expect(res.display).toContain("hi")
      // Trailing pad only (host already blanks after the header).
      expect(res.display?.startsWith("\n")).toBe(false)
      expect(res.display?.endsWith("\n")).toBe(true)
    }
  })

  it("refuses delivery to a dead peer", async () => {
    // Write a presence record with a pid that doesn't exist, so the liveness
    // probe returns false and the peer classifies as dead.
    const deadRec = presence("peer-dead", 99999)
    writePresence(presencePath("peer-dead", env), deadRec)
    const res = await sendHandler(
      toolCtx("me-aaa", process.pid, "Send", { to: "peer-dead", body: "hi" }),
    )
    expect(res.kind).toBe("tool_result")
    if (res.kind === "tool_result") {
      expect(res.is_error).toBe(true)
      expect(res.content).toContain("peer is dead")
    }
  })
})

describe("InboxAttachment", () => {
  const FROM: EnvelopeFrom = {
    sid: "peer-1",
    short: "peer-1".slice(0, 6),
    pid: 1,
    host: "h",
    cwd: "/p",
    model: "m",
  }

  it("returns null with an empty inbox", () => {
    const att = new InboxAttachment("me-1", env, sb)
    expect(att.toAttachment()).toBeNull()
  })

  it("renders new messages as <ma::agent::intercom-inbox> and advances seen", () => {
    const sid = "me-2"
    appendEnvelope(
      inboxPath(sid, env),
      buildEnvelope({ from: FROM, to: sid, scope: sid, kind: "message", body: "ping body" }),
    )
    const att = new InboxAttachment(sid, env, sb)
    const block = att.toAttachment()
    expect(block).not.toBeNull()
    expect(block?.text).toContain("<ma::agent::intercom-inbox")
    expect(block?.text).toContain('count="1"')
    expect(block?.text).toContain("ping body")
    expect(block?.text).toContain("</ma::agent::intercom-inbox>")

    if (!block) throw new Error("Missing inbox block")
    const path = cursorPath(sid, env)
    expect(readCursor(path).seen).toBe(0)
    expect(att.toAttachment()).toBeNull()
    appendEnvelope(
      inboxPath(sid, env),
      buildEnvelope({ from: FROM, to: sid, scope: sid, kind: "message", body: "next body" }),
    )
    advanceCursor(path, { read: 1, woken: 2 })
    att.onDelivery(block, "answered")
    expect(readCursor(path)).toEqual({ seen: 1, read: 1, woken: 2 })
    const next = att.toAttachment()
    expect(next?.text).toContain("next body")
    expect(next?.text).not.toContain("ping body")
  })

  const sid = "replay"
  function send(body: string) {
    const mail = buildEnvelope({ from: FROM, to: sid, scope: sid, kind: "message", body })
    appendEnvelope(inboxPath(sid, env), mail)
    return mail.id
  }

  it("defers seen only when the host factory context advertises receipts", () => {
    const previous = process.env.MINIMAL_AGENT_HOME
    process.env.MINIMAL_AGENT_HOME = home
    try {
      const ctx = { sessionId: sid, sideband: sb }
      const path = cursorPath(sid, env)
      const legacy = makeInboxAttachment(ctx)
      send("legacy first")
      expect(legacy.toAttachment()?.text).toContain("legacy first")
      expect(readCursor(path).seen).toBe(1)
      send("legacy second")
      expect(legacy.toAttachment()?.text).toContain("legacy second")
      expect(readCursor(path).seen).toBe(2)
      const current = makeInboxAttachment({ ...ctx, deliveryReceipts: true })
      send("current")
      const block = current.toAttachment()
      if (!block) throw new Error("Missing current block")
      expect(readCursor(path).seen).toBe(2)
      current.onDelivery(block, "answered")
      expect(readCursor(path).seen).toBe(3)
    } finally {
      if (previous === undefined) delete process.env.MINIMAL_AGENT_HOME
      else process.env.MINIMAL_AGENT_HOME = previous
    }
  })

  it("replays discarded mail before new mail and ignores stale receipts", () => {
    const att = new InboxAttachment(sid, env, sb)
    send("first body")
    const first = att.toAttachment()
    if (!first) throw new Error("Missing first block")
    att.onDelivery(first, "discarded")
    send("second body")
    const replay = att.toAttachment()
    if (!replay) throw new Error("Missing replay")
    expect(replay.text).toMatch(/first body.*second body/s)
    att.onDelivery(first, "answered")
    expect(readCursor(cursorPath(sid, env))).toEqual({ seen: 0, read: 0, woken: 0 })
    expect(att.toAttachment()).toBeNull()
    att.onDelivery(replay, "answered")
    expect(att.toAttachment()).toBeNull()
  })

  for (const discardFirst of [true, false]) {
    it(`offers only new mail and closes a gap without replaying answered mail (discard first: ${discardFirst})`, () => {
      const att = new InboxAttachment(sid, env, sb)
      send("pending body")
      const first = att.toAttachment()
      if (!first) throw new Error("Missing first block")
      send("next body")
      const second = att.toAttachment()
      if (!second) throw new Error("Missing second block")
      expect(second.text).not.toContain("pending body")
      expect(second.text).toContain("next body")
      expect(att.toAttachment()).toBeNull()
      if (discardFirst) att.onDelivery(first, "discarded")
      att.onDelivery(second, "answered")
      if (!discardFirst) att.onDelivery(first, "discarded")
      expect(readCursor(cursorPath(sid, env)).seen).toBe(0)
      send("last body")
      const replay = att.toAttachment()
      if (!replay) throw new Error("Missing replay")
      expect(replay.text).toMatch(/pending body.*last body/s)
      expect(replay.text).not.toContain("next body")
      att.onDelivery(replay, "answered")
      expect(readCursor(cursorPath(sid, env))).toEqual({ seen: 3, read: 0, woken: 0 })
      expect(att.toAttachment()).toBeNull()
    })
  }

  it("includes intervening confirmed positions in the recent retrieval limit", () => {
    const att = new InboxAttachment(sid, env, sb)
    send("x".repeat(70_000))
    const first = att.toAttachment()
    if (!first) throw new Error("Missing first block")
    send("already answered")
    const second = att.toAttachment()
    if (!second) throw new Error("Missing second block")
    att.onDelivery(first, "discarded")
    att.onDelivery(second, "answered")
    expect(att.toAttachment()?.text).toContain('scope "recent" and limit 2')
  })

  it("treats stat errors as unavailable on offer and acknowledgement", () => {
    const att = new InboxAttachment(sid, env, sb)
    send("still unseen")
    const path = inboxPath(sid, env)
    const block = att.toAttachment()
    if (!block) throw new Error("Missing first block")
    renameSync(path, `${path}.old`)
    symlinkSync(path, path)
    expect(() => att.onDelivery(block, "answered")).not.toThrow()
    expect(att.toAttachment()).toBeNull()
    expect(readCursor(cursorPath(sid, env)).seen).toBe(0)
    renameSync(`${path}.old`, path)
    expect(att.toAttachment()?.text).toContain("still unseen")
  })

  it("does not acknowledge a replacement inbox", () => {
    const att = new InboxAttachment(sid, env, sb)
    send("old")
    const first = att.toAttachment()
    if (!first) throw new Error("Missing first block")
    const path = inboxPath(sid, env)
    renameSync(path, `${path}.old`)
    send("replacement")
    att.onDelivery(first, "answered")
    expect(att.toAttachment()?.text).toContain("replacement")
  })

  it("bounds replay and new mail together and references large mail", () => {
    const att = new InboxAttachment(sid, env, sb)
    const id = send("界".repeat(30_000))
    const first = att.toAttachment()
    if (!first) throw new Error("Missing first block")
    expect(Buffer.byteLength(first.text)).toBeLessThanOrEqual(65_536)
    att.onDelivery(first, "discarded")
    send("small body")
    const replay = att.toAttachment()
    if (!replay) throw new Error("Missing replay")
    expect(replay.text).toContain(id)
    expect(replay.text).toContain("IntercomInbox")
    expect(replay.text).toContain("small body")
    att.onDelivery(replay, "answered")
    const oldest = send("mail-0")
    for (let i = 1; i < 51; i++) send(`mail-${i}`)
    const batch = att.toAttachment()
    if (!batch) throw new Error("Missing batch")
    expect(batch.text.match(/mail-\d+/g)).toHaveLength(50)
    expect(batch.text).toContain("IntercomInbox")
    expect(Buffer.byteLength(batch.text)).toBeLessThanOrEqual(65_536)
    expect(batch.text).toContain("mail-50")
    expect(batch.text).toContain(oldest)
    expect(batch.text).toContain("Increase the limit")
    send("after render")
    att.onDelivery(batch, "answered")
    expect(readCursor(cursorPath(sid, env))).toEqual({ seen: 53, read: 0, woken: 0 })
    expect(att.toAttachment()?.text).toContain("after render")
  })

  it("retrieves omitted and oversized mail by increasing the recent limit after an append", async () => {
    const att = new InboxAttachment(sid, env, sb)
    const first = send("oldest body")
    const largeBody = "界".repeat(30_000)
    const large = send(largeBody)
    for (let i = 0; i < 49; i++) send(`later-${i}`)
    const batch = att.toAttachment()
    if (!batch) throw new Error("Missing batch")
    expect(batch.text).toContain(`First id=${first}`)
    expect(batch.text).toContain(`id=${large} (body omitted)`)
    expect(batch.text).not.toContain("oldest body")
    expect(batch.text).not.toContain("界")
    const limit = Number(/scope "recent" and limit (\d+)/.exec(batch.text)?.[1])
    expect(limit).toBe(51)
    send("new arrival")
    att.onDelivery(batch, "answered")

    async function recent(count: number) {
      const input = { scope: "recent", limit: count, format: "json" }
      const result = await inboxHandler(toolCtx(sid, process.pid, "IntercomInbox", input))
      if (result.kind !== "tool_result" || result.is_error) throw new Error("Inbox read failed")
      return JSON.parse(result.content) as { id: string; body: string }[]
    }

    const initial = await recent(limit)
    expect(initial[0]?.id).toBe(large)
    expect(initial[0]?.body === largeBody).toBe(true)
    const expanded = await recent(limit + 1)
    expect(expanded[0]?.id).toBe(first)
    expect(expanded[0]?.body).toBe("oldest body")
    expect(expanded[1]?.id).toBe(large)
    expect(expanded.at(-1)?.body).toBe("new arrival")
    expect(readCursor(cursorPath(sid, env))).toEqual({ seen: 51, read: 52, woken: 0 })
    expect(att.toAttachment()?.text).toContain("new arrival")
  })

  it("no sideband codec (NO_SIDEBAND): null and the cursor stays", () => {
    const sid = "me-3"
    appendEnvelope(
      inboxPath(sid, env),
      buildEnvelope({ from: FROM, to: sid, scope: sid, kind: "message", body: "kept body" }),
    )
    expect(new InboxAttachment(sid, env, NO_SIDEBAND).toAttachment()).toBeNull()
    expect(new InboxAttachment(sid, env).toAttachment()).toBeNull()
    // Not marked seen: a session with a codec still gets the message.
    expect(new InboxAttachment(sid, env, sb).toAttachment()?.text).toContain("kept body")
  })
})
