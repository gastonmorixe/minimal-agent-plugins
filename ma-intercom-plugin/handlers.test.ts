/**
 * Handler smoke tests: drive the tool entry points + the inbox attachment
 * against a temp home, asserting the model-facing contract (tool_result shape,
 * the intercom-inbox attachment block, seen-cursor advance).
 *
 * @module handlers.test
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { hostname, tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { NO_SIDEBAND } from "@minimal-agent/core/host/sideband"

import { pluginSideband } from "../tests/support/sideband.ts"

import inboxHandler from "./handlers/inbox.ts"
import makeInboxAttachment, { InboxAttachment } from "./handlers/inbox_attachment.ts"
import peersHandler from "./handlers/peers.ts"
import sendHandler from "./handlers/send.ts"
import { ATTACHMENT_MAX_BYTES } from "./lib/attachment-body.ts"
import { advanceCursor, readCursor } from "./lib/cursors.ts"
import { buildEnvelope, type EnvelopeFrom, parseInbox, serializeEnvelope } from "./lib/envelope.ts"
import type { AgentContext, TUIContext } from "./lib/host-types.ts"
import { appendEnvelope } from "./lib/inbox.ts"
import type { InboxIo } from "./lib/inbox-reader.ts"
import { scanInbox } from "./lib/inbox-scan.ts"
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
    expect(readCursor(path)).toMatchObject({ seen: 1, read: 1, woken: 2 })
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
      // A new producer knows only the position. The scan of the beat sets the count.
      expect(readCursor(path).pos?.seenEnd).toBe(statSync(inboxPath(sid, env)).size)
      const { marks } = scanInbox(inboxPath(sid, env), readCursor(path))
      if (marks) advanceCursor(path, marks)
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
    expect(readCursor(cursorPath(sid, env))).toMatchObject({ seen: 0, read: 0, woken: 0 })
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
      expect(readCursor(cursorPath(sid, env))).toMatchObject({ seen: 3, read: 0, woken: 0 })
      expect(att.toAttachment()).toBeNull()
    })
  }

  it("offers a discarded large message again, with the way to read all of it", () => {
    const att = new InboxAttachment(sid, env, sb)
    const large = send("x".repeat(70_000))
    const first = att.toAttachment()
    if (!first) throw new Error("Missing first block")
    send("already answered")
    const second = att.toAttachment()
    if (!second) throw new Error("Missing second block")
    att.onDelivery(first, "discarded")
    att.onDelivery(second, "answered")
    const replay = att.toAttachment()?.text ?? ""
    expect(replay).toContain(`id=${large}`)
    expect(replay).toContain("[excerpt]")
    expect(replay).toContain("call IntercomInbox with this id")
    expect(replay).not.toContain("already answered")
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
    expect(batch.text).toContain("[summary] 1 more message is not shown here")
    send("after render")
    att.onDelivery(batch, "answered")
    expect(readCursor(cursorPath(sid, env))).toMatchObject({ seen: 53, read: 0, woken: 0 })
    expect(att.toAttachment()?.text).toContain("after render")
  })

  it("retrieves omitted and oversized mail with the calls that the block names, after an append", async () => {
    const att = new InboxAttachment(sid, env, sb)
    const first = send("oldest body")
    const largeBody = "界".repeat(30_000)
    const large = send(largeBody)
    for (let i = 0; i < 49; i++) send(`later-${i}`)
    const batch = att.toAttachment()
    if (!batch) throw new Error("Missing batch")
    expect(batch.text).toContain(`start with IntercomInbox id "${first}"`)
    expect(batch.text).toContain(`then call it with after "${first}"`)
    expect(batch.text).toContain(`id=${large}`)
    expect(batch.text).not.toContain("oldest body")
    expect(batch.text).not.toContain(largeBody)
    send("new arrival")
    att.onDelivery(batch, "answered")

    async function read(input: Record<string, unknown>) {
      const call = toolCtx(sid, process.pid, "IntercomInbox", { ...input, format: "json" })
      const result = await inboxHandler(call)
      if (result.kind !== "tool_result" || result.is_error) throw new Error("Inbox read failed")
      return JSON.parse(result.content)
    }

    expect(await read({ id: first })).toMatchObject({ id: first, body: "oldest body" })
    const page = (await read({ after: first })) as { id: string }[]
    expect(page[0]?.id).toBe(large)
    let body = ""
    for (let part = 1, parts = 1; part <= parts; part += 1) {
      const piece = (await read({ id: large, part })) as { body: string; parts: number }
      parts = piece.parts
      body += piece.body
    }
    expect(body === largeBody).toBe(true)
    const recent = (await read({ scope: "recent" })) as { body: string }[]
    expect(recent.at(-1)?.body).toBe("new arrival")
    expect(readCursor(cursorPath(sid, env))).toMatchObject({ seen: 51, read: 0, woken: 0 })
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

  /** One turn that the model answers: the offer and its receipt. */
  function turn(att: InboxAttachment): { text: string } | null {
    const block = att.toAttachment()
    if (block) att.onDelivery(block, "answered")
    return block
  }

  /** Write `count` messages at once and return the path of the inbox. */
  function fill(sid: string, count: number, body = "small"): string {
    const path = inboxPath(sid, env)
    const lines = Array.from({ length: count }, (_, n) =>
      serializeEnvelope(
        buildEnvelope({ from: FROM, to: sid, scope: sid, kind: "message", body: `${body} ${n}.` }),
      ),
    )
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, lines.join(""))
    return path
  }

  function storeCursor(sid: string, cursor: Record<string, unknown>): void {
    const path = cursorPath(sid, env)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(cursor))
  }

  /** The real file access, with a count of the bytes that it gives. */
  function countingIo(): { io: InboxIo; total: () => number } {
    let total = 0
    const io: InboxIo = {
      stat(path) {
        const st = statSync(path, { bigint: true, throwIfNoEntry: false })
        return st ? { size: Number(st.size), dev: String(st.dev), ino: String(st.ino) } : null
      },
      read(path, position, length) {
        const fd = openSync(path, "r")
        try {
          const buffer = new Uint8Array(length)
          const count = readSync(fd, buffer, 0, length, position)
          total += count
          return buffer.subarray(0, count)
        } finally {
          closeSync(fd)
        }
      },
    }
    return { io, total: () => total }
  }

  it("stores the exact count and the byte position, and no read or woken mark", () => {
    const sid = "me-4"
    const path = fill(sid, 3)
    expect(turn(new InboxAttachment(sid, env, sb))?.text).toContain('count="3"')
    const cursor = readCursor(cursorPath(sid, env))
    expect(cursor).toMatchObject({ seen: 3, read: 0, woken: 0 })
    expect(cursor.pos?.seenEnd).toBe(statSync(path).size)
  })

  it("leaves a partial last line for the turn after it is complete", () => {
    const sid = "me-5"
    const path = fill(sid, 1)
    const size = statSync(path).size
    const line = serializeEnvelope(
      buildEnvelope({ from: FROM, to: sid, scope: sid, kind: "message", body: "late" }),
    )
    appendFileSync(path, line.slice(0, 40))
    const att = new InboxAttachment(sid, env, sb)
    expect(turn(att)?.text).toContain('count="1"')
    expect(readCursor(cursorPath(sid, env)).pos?.seenEnd).toBe(size)
    expect(turn(att)).toBeNull()
    appendFileSync(path, line.slice(40))
    expect(turn(att)?.text).toContain("    late")
  })

  it("settles a backlog in one turn, with an exact summary", () => {
    const sid = "me-6"
    fill(sid, 300)
    const att = new InboxAttachment(sid, env, sb)
    const text = turn(att)?.text ?? ""
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(ATTACHMENT_MAX_BYTES)
    expect(text).toContain("[summary] 250 more messages are not shown here")
    expect(readCursor(cursorPath(sid, env)).seen).toBe(300)
    expect(turn(att)).toBeNull()
  })

  it("uses the count of an old cursor file", () => {
    const sid = "me-7"
    fill(sid, 5)
    storeCursor(sid, { seen: 3, woken: 5, read: 1 })
    const text = turn(new InboxAttachment(sid, env, sb))?.text ?? ""
    expect(text).toContain('count="2"')
    expect(text).toContain("small 3.")
    expect(readCursor(cursorPath(sid, env))).toMatchObject({ seen: 5, woken: 5, read: 1 })
  })

  it("reads at most one window of a large file, and says that the rest is not known", () => {
    const sid = "me-8"
    const path = fill(sid, 400)
    const windowBytes = 20_000
    expect(statSync(path).size).toBeGreaterThan(windowBytes * 3)
    storeCursor(sid, { seen: 2, woken: 0, read: 0 })
    const { io, total } = countingIo()
    const att = new InboxAttachment(sid, env, sb, { windowBytes, io })

    const text = turn(att)?.text ?? ""
    expect(text).toContain("small 399.")
    expect(text).toContain("Its count is not known")
    expect(text).toContain("can contain interrupts")
    expect(total()).toBeLessThanOrEqual(windowBytes)

    // The count is not known, so only the position moves.
    const cursor = readCursor(cursorPath(sid, env))
    expect(cursor).toMatchObject({ seen: 2, woken: 0, read: 0 })
    expect(cursor.pos?.seenEnd).toBe(statSync(path).size)

    const before = total()
    expect(turn(att)).toBeNull()
    expect(total() - before).toBeLessThanOrEqual(2)

    fill(sid, 1, "next")
    const next = turn(att)?.text ?? ""
    expect(next).toContain('count="1"')
    expect(next).toContain("next 0.")
    expect(next).not.toContain("[summary]")
  })

  it("gives an exact count for a large file that the beat scanned", () => {
    const sid = "me-9"
    const path = fill(sid, 400)
    const { io } = countingIo()
    const st = io.stat(path)
    const pos = { v: 1, dev: st?.dev, ino: st?.ino, scanEnd: st?.size, scanCount: 400 }
    storeCursor(sid, { seen: 100, woken: 400, read: 0, pos })
    const att = new InboxAttachment(sid, env, sb, { windowBytes: 20_000, io })
    expect(turn(att)?.text).toContain("[summary] 250 more messages are not shown here")
    expect(readCursor(cursorPath(sid, env)).seen).toBe(400)
  })

  /** The id of the message at `index` in the inbox file. */
  function idAt(path: string, index: number): string {
    return parseInbox(readFileSync(path, "utf-8"))[index]?.id ?? "absent"
  }

  it("names the first omitted message, not an old one, when the tool was never used", () => {
    const sid = "me-14"
    const path = fill(sid, 1000)
    storeCursor(sid, { seen: 1000, woken: 1000, read: 0 })
    fill(sid, 120, "backlog")
    const text = turn(new InboxAttachment(sid, env, sb))?.text ?? ""
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(ATTACHMENT_MAX_BYTES)
    expect(text).toContain("[summary] 70 more messages are not shown here")
    expect(text).toContain(`IntercomInbox id "${idAt(path, 1000)}"`)
    expect(text).not.toContain('scope "unread"')
  })

  it("finds the first omitted message of a part that was not scanned, within one window", () => {
    const sid = "me-15"
    const path = fill(sid, 100)
    const { io, total } = countingIo()
    const st = io.stat(path)
    const pos = { v: 1, dev: st?.dev, ino: st?.ino, scanEnd: 0, scanCount: 0, seenEnd: st?.size }
    storeCursor(sid, { seen: 0, woken: 0, read: 0, pos })
    fill(sid, 400, "backlog")
    const windowBytes = 20_000
    const att = new InboxAttachment(sid, env, sb, { windowBytes, io })
    const text = turn(att)?.text ?? ""
    expect(text).toContain("Its count is not known")
    expect(text).toContain("backlog 399.")
    expect(text).toContain(`IntercomInbox id "${idAt(path, 100)}"`)
    expect(total()).toBeGreaterThan(windowBytes / 2)
    expect(total()).toBeLessThanOrEqual(windowBytes)
  })

  it("names no start when the first omitted message does not fit in the small read", () => {
    const sid = "me-16"
    fill(sid, 1, "x".repeat(6000))
    fill(sid, 400)
    const { io, total } = countingIo()
    const att = new InboxAttachment(sid, env, sb, { windowBytes: 20_000, io })
    const text = turn(att)?.text ?? ""
    expect(text).toContain('IntercomInbox with scope "unread"')
    expect(text).toContain("oldest message that this tool has not returned yet")
    expect(text).not.toContain("IntercomInbox id")
    expect(total()).toBeLessThanOrEqual(20_000)
  })

  it("starts again when the inbox file was replaced", () => {
    const sid = "me-10"
    const path = fill(sid, 5)
    const att = new InboxAttachment(sid, env, sb)
    turn(att)
    rmSync(path)
    fill(sid, 1, "new file")
    expect(turn(att)?.text).toContain("new file 0.")
    expect(readCursor(cursorPath(sid, env)).seen).toBe(1)
    expect(turn(att)).toBeNull()
  })

  it("finds the mail after a long line that the beat skips", () => {
    const sid = "me-12"
    const path = fill(sid, 2)
    const lineStart = statSync(path).size
    appendFileSync(path, "x".repeat(3000))
    const { io } = countingIo()
    const st = io.stat(path)
    const scan = { scanEnd: lineStart + 2000, scanCount: 2, skipFrom: lineStart }
    storeCursor(sid, {
      seen: 2,
      woken: 2,
      read: 1,
      pos: { v: 1, dev: st?.dev, ino: st?.ino, ...scan },
    })
    appendFileSync(path, "\n")
    fill(sid, 1, "after")
    const text = turn(new InboxAttachment(sid, env, sb))?.text ?? ""
    expect(text).toContain('count="1"')
    expect(text).toContain("after 0.")
    expect(readCursor(cursorPath(sid, env))).toMatchObject({ seen: 3, woken: 2, read: 1 })
  })

  it("shows the complete mail before a very long last line one time", () => {
    const sid = "me-13"
    const path = fill(sid, 2)
    const size = statSync(path).size
    appendFileSync(path, "x".repeat(20_000))
    const { io, total } = countingIo()
    const att = new InboxAttachment(sid, env, sb, { windowBytes: 8000, io })
    expect(turn(att)?.text).toContain("small 1.")
    expect(total()).toBeLessThanOrEqual(8000)
    expect(readCursor(cursorPath(sid, env))).toMatchObject({ seen: 2, pos: { seenEnd: size } })
    expect(turn(att)).toBeNull()
  })

  it("gives nothing when only a very long last line with no newline is unseen", () => {
    const sid = "me-17"
    const path = fill(sid, 3)
    const att = new InboxAttachment(sid, env, sb, { windowBytes: 1000 })
    for (let i = 0; i < 3; i += 1) turn(att)
    appendFileSync(path, "x".repeat(5000))
    expect(turn(att)).toBeNull()
  })

  it("summarizes one time the mail that only the beat found before a very long last line", () => {
    const sid = "me-18"
    const path = fill(sid, 2, "y".repeat(2000))
    const lineStart = statSync(path).size
    appendFileSync(path, "x".repeat(20_000))
    const { io } = countingIo()
    const st = io.stat(path)
    const scan = { scanEnd: lineStart + 2000, scanCount: 2, skipFrom: lineStart }
    const pos = { v: 1, dev: st?.dev, ino: st?.ino, ...scan, seenEnd: 0 }
    storeCursor(sid, { seen: 0, woken: 2, read: 0, pos })
    const att = new InboxAttachment(sid, env, sb, { windowBytes: 8000, io })
    expect(turn(att)?.text).toContain("[summary] 2 more messages are not shown here")
    expect(readCursor(cursorPath(sid, env))).toMatchObject({ seen: 2, pos: { seenEnd: lineStart } })
    expect(turn(att)).toBeNull()
  })

  it("moves no mark with no codec", () => {
    const sid = "me-11"
    fill(sid, 60)
    expect(new InboxAttachment(sid, env, NO_SIDEBAND).toAttachment()).toBeNull()
    expect(existsSync(cursorPath(sid, env))).toBe(false)
  })
})
