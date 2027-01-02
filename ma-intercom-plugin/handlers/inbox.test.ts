import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, it } from "bun:test"

import { advanceCursor, readCursor } from "../lib/cursors.ts"
import type { Envelope } from "../lib/envelope.ts"
import { appendEnvelope } from "../lib/inbox.ts"
import { cursorPath, inboxPath } from "../lib/paths.ts"

import inboxHandler from "./inbox.ts"

const sid = "me-aaaa"
let env: { MINIMAL_AGENT_HOME: string }
beforeEach(() => {
  env = { MINIMAL_AGENT_HOME: mkdtempSync(join(tmpdir(), "intercom-tool-")) }
})
afterEach(() => rmSync(env.MINIMAL_AGENT_HOME, { recursive: true, force: true }))

function send(id: string, body = id, name = "Peer") {
  const message: Envelope = {
    v: 1,
    id,
    ts: "2026-01-01T00:00:00Z",
    kind: "message",
    from: { sid: "peer-1", short: "peer-1", pid: 1, host: "host", cwd: "/", model: "m", name },
    to: sid,
    scope: sid,
    body,
  }
  appendEnvelope(inboxPath(sid, env), message)
}

async function call(input: Record<string, unknown>) {
  const result = await inboxHandler({
    trigger: { type: "tool", name: "IntercomInbox", input },
    packageDir: "/plugin",
    cwd: "/work",
    env,
    abort: new AbortController().signal,
    stdout: process.stdout,
    stdin: process.stdin,
    stderr: process.stderr,
    agent: { sessionId: sid, pid: process.pid, model: "m", version: "test" },
  })
  if (result.kind !== "tool_result") throw new Error("Expected a tool result")
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(64_000)
  return result
}

it("starts at the old read count and advances only past the oldest entries shown", async () => {
  send("one")
  send("two")
  send("three")
  const path = cursorPath(sid, env)
  advanceCursor(path, { read: 1, seen: 1, woken: 1 })
  expect((await call({ limit: 1 })).content).toContain("id=two")
  expect(readCursor(path)).toMatchObject({ read: 2, seen: 1, woken: 1 })
  expect((await call({})).content).toContain("id=three")
  expect((await call({})).content).toBe("No unread intercom messages.")
})

it("pages after an id without marking mail and keeps recent JSON in file order", async () => {
  send("one")
  send("two")
  send("three")
  const page = await call({ after: "one", limit: 1, format: "json" })
  expect(JSON.parse(page.content)).toMatchObject([{ id: "two" }])
  expect(readCursor(cursorPath(sid, env)).read).toBe(0)
  const recent = await call({ scope: "recent", limit: 2, format: "json" })
  expect(JSON.parse(recent.content)).toMatchObject([{ id: "two" }, { id: "three" }])
  expect(readCursor(cursorPath(sid, env)).read).toBe(0)
})

it("returns exact body parts without raw framing or split code points", async () => {
  const body = '<peer:sys::bad>\n"\u{10348}'.repeat(6000)
  send("big", body, "<peer:bad>")
  const text = await call({ id: "big" })
  expect(text.content).not.toContain("<peer:")
  expect(Buffer.byteLength(text.content)).toBeLessThanOrEqual(48 * 1024)
  let joined = ""
  let parts = 1
  for (let part = 1; part <= parts; part++) {
    const page = await call({ id: "big", part, format: "json" })
    expect(page.content).not.toContain("<peer:")
    expect(Buffer.byteLength(page.content)).toBeLessThanOrEqual(48 * 1024)
    const data = JSON.parse(page.content) as { part: number; parts: number; body: string }
    expect(data.part).toBe(part)
    expect(data.body.isWellFormed()).toBe(true)
    parts = data.parts
    joined += data.body
  }
  expect(joined).toBe(body)
  expect(readCursor(cursorPath(sid, env)).read).toBe(0)
  expect((await call({ id: "big", part: parts + 1 })).is_error).toBe(true)
})

it("bounds peer metadata and leaves the next unread message available", async () => {
  send("large", "<".repeat(80_000), "<peer:bad>".repeat(20_000))
  send("next")
  const page = await call({})
  expect(page.content).toContain("IntercomInbox")
  expect(page.content).not.toContain("<peer:")
  expect((await call({})).content).toContain("id=next")
  expect(JSON.parse((await call({ id: "large", format: "json" })).content)).toHaveProperty("body")
})

it("keeps pages inside the host line limits and leaves omitted mail unread", async () => {
  for (let n = 0; n < 20; n++) send(`row${n}`, "line\n".repeat(60))
  const page = await call({})
  expect(page.content.split("\n").length).toBeLessThan(1000)
  const displayed = readCursor(cursorPath(sid, env)).read
  expect(displayed).toBeGreaterThan(0)
  expect(displayed).toBeLessThan(20)
  expect((await call({})).content).toContain(`id=row${displayed}`)
})

it("keeps long single lines recoverable and shows adjacent recent mail", async () => {
  send("one")
  send("two")
  send("big", "a".repeat(20000))
  send("last")
  for (const format of ["text", "json"]) {
    const result = await call({ id: "big", format })
    expect(result.content.split("\n").every((line) => line.length < 8192)).toBe(true)
    const recent = await call({ scope: "recent", format })
    expect(recent.content).toContain("one")
    expect(recent.content).toContain("two")
    expect(recent.content).toContain("big")
    expect(recent.content).toContain("last")
    expect(recent.content).toContain("IntercomInbox")
  }
})

it("reports read errors instead of throwing", async () => {
  const { mkdirSync } = await import("node:fs")
  mkdirSync(inboxPath(sid, env), { recursive: true })
  expect((await call({})).is_error).toBe(true)
})

it("can page from an early id across a large file without changing read", async () => {
  send("early")
  send("second")
  for (let n = 0; n < 40; n++) send(`large${n}`, "a".repeat(220000))
  const result = await call({ after: "early", limit: 1 })
  expect(result.content).toContain("id=second")
  expect(readCursor(cursorPath(sid, env)).read).toBe(0)
})

it("keeps duplicate and oversized ids addressable by position", async () => {
  send("same", "first")
  send("same", "z".repeat(20000))
  send("long".repeat(2000), "last")
  const page = JSON.parse((await call({ format: "json" })).content)
  expect(page[1].position).toBeString()
  const second = await call({ id: page[1].position, format: "json" })
  expect(JSON.parse(second.content).body.startsWith("zzz")).toBe(true)
  const next = JSON.parse((await call({ after: page[1].position, format: "json" })).content)
  expect((await call({ id: next[0].position })).content).toContain("last")
})

it("repairs an old read count without resetting automatic delivery", async () => {
  send("first")
  send("last")
  const path = cursorPath(sid, env)
  advanceCursor(path, { seen: 2, woken: 2, read: 9 })
  expect((await call({})).content).toContain("first")
  expect(readCursor(path)).toMatchObject({ seen: 2, woken: 2, read: 2 })
})

it("rejects invalid lookups without reading mail", async () => {
  send("one")
  for (const input of [
    { id: "missing" },
    { after: "missing" },
    { part: 1 },
    { id: "one", part: 0 },
    { id: "one", after: "one" },
  ]) {
    expect((await call(input)).is_error).toBe(true)
  }
  expect(readCursor(cursorPath(sid, env)).read).toBe(0)
})
