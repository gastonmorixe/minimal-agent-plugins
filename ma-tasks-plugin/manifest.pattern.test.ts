/**
 * The `pattern` of the `id`, `parent` and `after` Task inputs (astra-task,
 * SPEC phase 4): it accepts each id the board makes and rejects an id with
 * extra characters.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, test } from "bun:test"

import taskToolHandler from "./handlers/task_tool.ts"
import type { TUIContext } from "./lib/host-types.ts"
import { ORDINAL_TASK_ID_RE } from "./lib/parse.ts"

/** A Task handler context with a fresh HOME and no sideband. */
function handlerCtx(home: string, input: Record<string, unknown>): TUIContext {
  return {
    trigger: { type: "tool", name: "Task", input, tool_use_id: "pattern_id" },
    packageDir: "/tmp/fake-package-dir",
    cwd: "/tmp/fake-cwd",
    env: { HOME: home, MINIMAL_AGENT_SESSION_ID: "task-pattern-test-sid" },
    abort: new AbortController().signal,
    stdout: process.stdout,
    stdin: process.stdin,
    stderr: process.stderr,
    log: { info() {}, warn() {}, error() {}, debug() {} } as never,
  }
}

interface Prop {
  pattern?: string
  "x-ma-repair"?: string
}

const manifest = JSON.parse(readFileSync(join(import.meta.dir, "manifest.json"), "utf8")) as {
  headless: {
    tools: { trigger: { tool: { input_schema: { properties: Record<string, Prop> } } } }[]
  }
}

function props(): Record<string, Prop> {
  const tool = manifest.headless.tools.find(
    (t) => t.trigger.tool.input_schema.properties.id !== undefined,
  )
  if (tool === undefined) throw new Error("Task tool not found in manifest")
  return tool.trigger.tool.input_schema.properties
}

const FIELDS = ["id", "parent", "after"] as const

describe("Task id pattern", () => {
  test("id, parent and after have the same pattern and opt in to repair", () => {
    const p = props()
    for (const f of FIELDS) {
      expect(p[f]?.pattern, f).toBe("^#?[1-9][0-9]*[a-z]?$")
      expect(p[f]?.["x-ma-repair"], f).toBe("identifier")
    }
  })

  const re = new RegExp(props().id?.pattern ?? "^$", "u")

  test("a child ID ends at its letter, even for a through f", () => {
    for (const id of ["1a216e", "1a1a1a", "1a1a1b", "1a9090", "1a549a", "1a0000"]) {
      expect(re.test(id), id).toBe(false)
    }
  })

  for (const ok of ["1", "1a", "#1a", "12", "123456", "123456b", "#23z"]) {
    test(`accepts ${JSON.stringify(ok)}`, () => {
      expect(re.test(ok)).toBe(true)
    })
  }

  for (const bad of ["1a' ", "1c ", "2a.", "1a\u200B", "\uFEFF1", "0", "1ab", "", "#abc123"]) {
    test(`rejects ${JSON.stringify(bad)}`, () => {
      expect(re.test(bad)).toBe(false)
    })
  }

  test("is case-sensitive: an upper-case letter does not match", () => {
    for (const s of ["1A", "#1A", "ABC123"]) expect(re.test(s), s).toBe(false)
  })

  test("the handler gives the not-found hint with the corrected call for 1A", async () => {
    const home = mkdtempSync(join(tmpdir(), "tasks-pattern-"))
    try {
      const run = (input: Record<string, unknown>) => taskToolHandler(handlerCtx(home, input))
      await run({ action: "add", title: "Plan" })
      await run({ action: "add_many", parent: "1", titles: ["Child A"] })
      const r = await run({ action: "start", id: "1A" })
      expect(r.is_error).toBe(true)
      expect(r.content).toContain('`id` "1A" not found')
      expect(r.content).toContain('Use this input: {"action":"start","id":"1a"}')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test("agrees with ORDINAL_TASK_ID_RE on each id with no `#`", () => {
    for (const s of ["1", "1a", "9z", "abc123", "abc123b", "1a'", "0", "zzzzzz", "1ab"]) {
      expect(re.test(s), s).toBe(ORDINAL_TASK_ID_RE.test(s))
    }
  })
})
