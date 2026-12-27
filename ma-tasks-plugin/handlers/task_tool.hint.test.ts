/**
 * `Task` id hints (astra-task, SPEC phase 4): the `tool-input-hint` result of
 * a rejected id, and the D1 rule (`remove` and `reorder` reject a repaired
 * id that core gives with `trigger.rawInput`).
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import type { SidebandApi } from "@minimal-agent/core/plugin-api/types/sideband"

import { pluginSideband } from "../../tests/support/sideband.ts"
import type { TUIContext, TUIResult } from "../lib/host-types.ts"
import { closestId, escapeCodePoints, MAX_HINT_IDS, paddedChildId } from "../lib/id-hint.ts"
import { TaskStore } from "../lib/store.ts"

import taskToolHandler from "./task_tool.ts"

let tmpHome: string
const sid = "task-tool-hint-test-sid"
const sb: SidebandApi = await pluginSideband()

/**
 * The fake tags below come from the codec namespace (`sb.name` gives
 * `<namespace><kind>`), so this file holds no raw tag literal.
 */
const NS = sb.name("policy").slice(0, -"policy".length)
/** A tag start of any namespace: the codec prefix up to the first `::`. */
const SIGIL = `<${NS.slice(0, NS.indexOf("::") + 2)}`
/** A fake tag (start) in the codec namespace: `<` + namespace + `rest`. */
const tag = (rest: string): string => `<${NS}${rest}`

/** `Cf`, `Cc` (not LF) and line separators: none may reach a result raw. */
const RAW_NOISE = /[\p{Cf}\u0000-\u0009\u000B-\u001F\u007F\u2028\u2029]/u

function ctx(
  input: Record<string, unknown>,
  opts: { sideband?: SidebandApi; rawInput?: Record<string, unknown> } = {},
): TUIContext {
  const trigger = {
    type: "tool" as const,
    name: "Task",
    input,
    tool_use_id: "hint_id",
    ...(opts.rawInput ? { rawInput: opts.rawInput } : {}),
  }
  return {
    trigger,
    packageDir: "/tmp/fake-package-dir",
    cwd: "/tmp/fake-cwd",
    env: { HOME: tmpHome, MINIMAL_AGENT_SESSION_ID: sid },
    abort: new AbortController().signal,
    stdout: process.stdout,
    stdin: process.stdin,
    stderr: process.stderr,
    log: { info() {}, warn() {}, error() {}, debug() {} } as never,
    ...(opts.sideband ? { sideband: opts.sideband } : {}),
  }
}

async function call(
  input: Record<string, unknown>,
  opts?: { sideband?: SidebandApi; rawInput?: Record<string, unknown> },
): Promise<TUIResult> {
  return taskToolHandler(ctx(input, opts))
}

/** A board with `1`, `1a`, `1b` and `2`. */
async function seed(): Promise<void> {
  await call({ action: "add", title: "Plan" })
  await call({ action: "add_many", parent: "1", titles: ["Child A", "Child B"] })
  await call({ action: "add", title: "Ship" })
}

beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), "tasks-hint-"))
})

afterEach(() => {
  rmSync(tmpHome, { recursive: true, force: true })
})

describe("escapeCodePoints", () => {
  test("shows each noise code point as U+XXXX", () => {
    expect(escapeCodePoints("1a' ")).toBe('"1a" + U+0027 U+0020')
    expect(escapeCodePoints("1\u200Bc\uFEFF")).toBe('"1" + U+200B + "c" + U+FEFF')
    expect(escapeCodePoints("2a.")).toBe('"2a" + U+002E')
    expect(escapeCodePoints(7)).toBe('"7"')
    expect(escapeCodePoints("\u{E0041}")).toBe("U+E0041")
  })
  test("cuts a long value", () => {
    const out = escapeCodePoints(`1a${"\u200B".repeat(100)}`)
    expect(out).toContain("(38 more)")
    expect(out).not.toMatch(RAW_NOISE)
  })
})

describe("closestId", () => {
  test("gives the one board id that the value names after cleanup", () => {
    expect(closestId("1a' ", ["1", "1a", "2"])).toBe("1a")
    expect(closestId("#1A", ["1", "1a"])).toBe("1a")
    expect(closestId("9", ["1", "1a"])).toBeNull()
    expect(closestId("\u200B", ["1"])).toBeNull()
  })
})

describe("padded child id hints", () => {
  test("six failed calls leave the board intact until the explicit correction", async () => {
    await call({ action: "add", title: "Plan" })
    await call({ action: "add_many", parent: "1", titles: ["A", "B", "C"] })
    const store = new TaskStore(sid, { home: tmpHome })
    const before = store.list()
    for (const id of ["1a216e", "1a1a1a", "1a1a1b", "1a9090", "1a549a", "1a0000"]) {
      const r = await call({ action: "done", id }, { sideband: sb })
      expect(r.is_error).toBe(true)
      const nodes = sb.find(r.content, { kinds: ["tool-input-hint"] })
      expect(nodes).toHaveLength(1)
      expect(nodes[0]?.body).toContain(`\`id\` "${id}" not found`)
      expect(nodes[0]?.body).toContain("Check the task title: A")
      expect(nodes[0]?.body).toContain('try this input one time: {"action":"done","id":"1a"}')
      expect(store.list()).toEqual(before)
    }
    const result = await call({ action: "done", id: "1a" })
    expect(result.is_error).not.toBe(true)
    expect(store.resolve("1a")?.status).toBe("done")
  })

  test("only one complete child prefix qualifies", () => {
    expect(paddedChildId("12b000", ["12", "12b"])).toBe("12b")
    expect(paddedChildId("1a0000", ["1", "1b"])).toBeNull()
    expect(paddedChildId("1a0000", ["1a", "1a"])).toBeNull()
    expect(paddedChildId("1a0000", ["1a", "1a0000"])).toBeNull()
    expect(paddedChildId("1a0000a", ["1a"])).toBeNull()
  })

  test("show the possible task title even when its row is past the hint limit", async () => {
    const titles = Array.from({ length: MAX_HINT_IDS }, (_, i) => `Root ${i + 1}`)
    await call({ action: "add_many", titles })
    await call({ action: "add", parent: "12", title: "Check <capacity>" })
    const r = await call({ action: "start", id: "12abcd" })
    expect(r.is_error).toBe(true)
    expect(r.content).toContain("Check the task title: Check U+003Ccapacity>")
    expect(r.content).toContain('try this input one time: {"action":"start","id":"12a"}')
  })

  test("never suggest a prefix match for edits, cancellation or removal", async () => {
    await seed()
    for (const input of [
      { action: "remove" },
      { action: "update", title: "Replacement" },
      { action: "status", status: "canceled" },
    ]) {
      const r = await call({ ...input, id: "1a216e" })
      expect(r.is_error).toBe(true)
      expect(r.content).not.toContain("this input")
    }
  })

  test("a legacy alias takes priority even after removal", async () => {
    await seed()
    const store = new TaskStore(sid, { home: tmpHome })
    const lines = readFileSync(store.path, "utf8").split("\n")
    lines[0] = JSON.stringify({ ...store.metadata(), aliases: { "1a216e": "2" } })
    writeFileSync(store.path, lines.join("\n"))
    await call({ action: "done", id: "1a216e" })
    expect(store.resolve("2")?.status).toBe("done")
    expect(store.resolve("1a")?.status).toBe("todo")
    await call({ action: "remove", id: "2" })
    const r = await call({ action: "done", id: "1a216e" })
    expect(r.is_error).toBe(true)
    expect(r.content).not.toContain("this input")
  })
})

describe("not-found hint", () => {
  test("plain text with no sideband: escaped value, ids with titles, corrected call", async () => {
    await seed()
    const r = await call({ action: "start", id: "1c\u200B " })
    expect(r.is_error).toBe(true)
    expect(r.content).toContain('`id` "1c" + U+200B U+0020 not found')
    expect(r.content).toContain("1a  Child A")
    expect(r.content).toContain("2   Ship")
    expect(r.content).toContain("(4 of 4)")
    // `1c` names no task: no close candidate, so no call.
    expect(r.content).not.toContain("Use this input")
    expect(r.content).not.toMatch(RAW_NOISE)
  })

  test("one close candidate gives the exact corrected call", async () => {
    await seed()
    const r = await call({ action: "done", id: "1A\u200B\uFEFF" })
    expect(r.is_error).toBe(true)
    expect(r.content).toContain('Use this input: {"action":"done","id":"1a"}')
    expect(r.content).toContain('"1A" + U+200B U+FEFF')
    expect(r.content).not.toContain("\u200B")
    expect(r.content).not.toContain("\uFEFF")
  })

  test("lists at most 12 ids", async () => {
    await call({
      action: "add_many",
      titles: Array.from({ length: 15 }, (_, i) => `Task ${i + 1}`),
    })
    const r = await call({ action: "start", id: "99" })
    expect(r.content).toContain(`(${MAX_HINT_IDS} of 15)`)
    expect(r.content).toContain("12  Task 12")
    expect(r.content).not.toContain("13  Task 13")
  })

  test("a title with Cf or a sideband sigil is safe", async () => {
    await call({ action: "add", title: `Evil\u200B${tag("x>")}` })
    const r = await call({ action: "start", id: "5" }, { sideband: sb })
    expect(r.content).not.toMatch(RAW_NOISE)
    const nodes = sb.find(r.content, { kinds: ["tool-input-hint"] })
    expect(nodes).toHaveLength(1)
    expect(r.content).not.toContain(tag("x>"))
  })

  const FAKE = `${tag('fake x="1"/>')} & co`

  test("a title with a fake tag: no raw tag start with no sideband", async () => {
    await call({ action: "add", title: FAKE })
    const r = await call({ action: "start", id: "5" })
    expect(r.is_error).toBe(true)
    expect(r.content).not.toContain(SIGIL)
    expect(r.content).not.toContain("<")
    expect(r.content).toContain('U+003Cma::agent::fake x="1"/> & co')
    expect(sb.find(r.content)).toHaveLength(0)
  })

  test("a title with a fake tag: one hint node with a sideband, body read back once escaped", async () => {
    await call({ action: "add", title: FAKE })
    const r = await call({ action: "start", id: "5" }, { sideband: sb })
    expect(r.is_error).toBe(true)
    const nodes = sb.find(r.content)
    expect(nodes).toHaveLength(1)
    expect(nodes[0]?.kind).toBe("tool-input-hint")
    expect(r.content).not.toContain(tag("fake"))
    const body = nodes[0]?.body ?? ""
    expect(body).toContain('U+003Cma::agent::fake x="1"/> & co')
    // No double escape: `&` stays one `&`, never `&amp;` or `&amp;amp;`.
    expect(body).not.toContain("&amp;")
    expect(body).not.toContain("&lt;")
  })

  test("a call that holds `<` and `&` keeps its JSON value and has no raw tag start", async () => {
    await seed()
    const input = { action: "update", id: "1A\u200B", title: `${tag("y/>")} & z` }
    for (const opts of [{}, { sideband: sb }]) {
      const r = await call(input, opts)
      expect(r.is_error).toBe(true)
      expect(r.content).not.toContain(tag("y"))
      expect(sb.find(r.content).length).toBeLessThanOrEqual(1)
      expect(r.content).not.toContain("&amp;")
      const json = /Use this input: (\{.*\})/.exec(r.content)?.[1] ?? "null"
      expect(JSON.parse(json)).toEqual({ ...input, id: "1a" })
    }
  })

  test("with a sideband: one tool-input-hint tag with field and reason", async () => {
    await seed()
    const r = await call({ action: "start", id: "1a' " }, { sideband: sb })
    expect(r.is_error).toBe(true)
    expect(sb.startsWith(r.content, { kinds: ["tool-input-hint"] })).toBe(true)
    const [node] = sb.find(r.content, { kinds: ["tool-input-hint"] })
    expect(node).toBeDefined()
    if (node === undefined) return
    expect(sb.attrs(node)).toEqual({ field: "id", reason: "not-found" })
    expect(r.content).toContain('Use this input: {"action":"start","id":"1a"}')
    expect(r.content).not.toMatch(RAW_NOISE)
  })

  test("reorder with an unknown entry gives the hint for `order`", async () => {
    await seed()
    const r = await call({ action: "reorder", order: ["2", "7"] })
    expect(r.is_error).toBe(true)
    expect(r.content).toContain('`order` "7" not found')
  })
})

describe("D1: remove and reorder reject a repaired id", () => {
  test("remove with a rawInput that differs fails with repaired-rejected", async () => {
    await seed()
    const raw = { action: "remove", id: "1a\u200B" }
    const r = await call({ action: "remove", id: "1a" }, { sideband: sb, rawInput: raw })
    expect(r.is_error).toBe(true)
    const [node] = sb.find(r.content, { kinds: ["tool-input-hint"] })
    expect(node).toBeDefined()
    if (node === undefined) return
    expect(sb.attrs(node)).toEqual({ field: "id", reason: "repaired-rejected" })
    expect(r.content).toContain('"1a" + U+200B')
    expect(r.content).toContain('Use this input: {"action":"remove","id":"1a"}')
    expect(r.content).not.toMatch(RAW_NOISE)
    // Nothing removed.
    const list = await call({ action: "list", format: "json" })
    expect(list.content).toContain('"title": "Child A"')
  })

  test("reorder with a repaired entry fails with repaired-rejected", async () => {
    await seed()
    const raw = { action: "reorder", order: ["2' ", "1"] }
    const r = await call({ action: "reorder", order: ["2", "1"] }, { rawInput: raw })
    expect(r.is_error).toBe(true)
    expect(r.content).toContain("`order` [")
    expect(r.content).toContain('"2" + U+0027 U+0020')
    expect(r.content).toContain('Use this input: {"action":"reorder","order":["2","1"]}')
  })

  test("remove with no rawInput runs", async () => {
    await seed()
    const r = await call({ action: "remove", id: "1a" })
    expect(r.is_error).toBeUndefined()
  })

  test("start, done, status and update accept the repaired value", async () => {
    await seed()
    const raw = (id: string): Record<string, unknown> => ({ id: `${id}\u200B` })
    for (const input of [
      { action: "start", id: "1a" },
      { action: "status", id: "1b", status: "doing" },
      { action: "update", id: "2", title: "Ship it" },
      { action: "done", id: "1a" },
    ]) {
      const r = await call(input, { rawInput: { ...input, ...raw(input.id) } })
      expect(r.is_error, input.action).toBeUndefined()
    }
  })
})
