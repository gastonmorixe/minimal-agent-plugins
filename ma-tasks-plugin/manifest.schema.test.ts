/**
 * The property order of the Task model schema, and the fields that the schema
 * does not show but the handler still accepts (old sessions, other models).
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import taskToolHandler from "./handlers/task_tool.ts"
import type { TUIContext } from "./lib/host-types.ts"
import { TaskStore } from "./lib/store.ts"

const SID = "task-schema-test-sid"
const REMOVED = ["items", "filter", "query", "parallel"] as const

const schema = JSON.parse(readFileSync(join(import.meta.dir, "manifest.json"), "utf8")).headless
  .tools[0].trigger.tool.input_schema as {
  properties: Record<string, { description?: string }>
  required: string[]
  additionalProperties: boolean
}

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tasks-schema-"))
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

async function call(input: Record<string, unknown>): Promise<{ is_error?: boolean }> {
  const ctx = {
    trigger: { type: "tool", name: "Task", input, tool_use_id: "schema_id" },
    packageDir: "/tmp/fake-package-dir",
    cwd: "/tmp/fake-cwd",
    env: { HOME: home, MINIMAL_AGENT_SESSION_ID: SID },
    abort: new AbortController().signal,
    stdout: process.stdout,
    stdin: process.stdin,
    stderr: process.stderr,
    log: { info() {}, warn() {}, error() {}, debug() {} } as never,
  } as TUIContext
  const r = await taskToolHandler(ctx)
  if (r.kind !== "tool_result") throw new Error(`expected tool_result, got ${r.kind}`)
  return r
}
const titles = () => new TaskStore(SID, { home }).list().map((t) => t.title)

describe("Task model schema", () => {
  test("the properties are in this order, with id last", () => {
    expect(Object.keys(schema.properties)).toEqual([
      "action",
      "title",
      "tasks",
      "titles",
      "parent",
      "after",
      "status",
      "reason",
      "order",
      "format",
      "force",
      "id",
    ])
    expect(schema.required).toEqual(["action"])
    expect(schema.additionalProperties).toBe(false)
  })

  test("no description names a removed property", () => {
    const text = JSON.stringify(Object.values(schema.properties).map((p) => p.description))
    for (const name of REMOVED) expect(text, name).not.toContain(`\`${name}\``)
  })
})

describe("the handler accepts the removed fields", () => {
  test("items makes the same tree as tasks", async () => {
    const r = await call({ action: "add_many", items: [{ title: "Plan", children: ["Step"] }] })
    expect(r.is_error).not.toBe(true)
    expect(titles()).toEqual(["Plan", "Step"])
  })

  test("start with parallel, and list with filter and query", async () => {
    await call({ action: "add", title: "Plan" })
    for (const input of [
      { action: "start", id: "1", parallel: true },
      { action: "list", filter: "active", query: "Plan" },
    ]) {
      expect((await call(input)).is_error, JSON.stringify(input)).not.toBe(true)
    }
  })

  test("null in each removed field is the same as absent", async () => {
    const nulls = Object.fromEntries(REMOVED.map((name) => [name, null]))
    await call({ action: "add", title: "Plan" })
    for (const input of [
      { action: "start", id: "1", ...nulls },
      { action: "list", ...nulls },
      { action: "done", id: "1", ...nulls },
    ]) {
      expect((await call(input)).is_error, JSON.stringify(input)).not.toBe(true)
    }
  })

  test("a wrong type in a removed field is still an error", async () => {
    expect((await call({ action: "list", filter: "bogus" })).is_error).toBe(true)
  })
})
