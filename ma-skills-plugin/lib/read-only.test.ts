/**
 * The `readOnly` field of a skill tool: the value that core gets, and the
 * warnings. The example skill is `notes`.
 *
 * @module lib/read-only.test
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, test } from "bun:test"

import { toolizeSkills } from "./toolize.ts"
import type { PromptFragmentContext, Skill, SkillScope, ToolSpec } from "./types.ts"

const spec = (name: string, readOnly?: unknown): ToolSpec =>
  ({
    name,
    description: "d",
    parameters: { type: "object", properties: {} },
    handler: { type: "inline", promptTemplate: "x" },
    ...(readOnly === undefined ? {} : { readOnly }),
  }) as ToolSpec

function skill(scope: SkillScope, tools: ToolSpec[]): Skill {
  const dir = "/nonexistent/skills/notes"
  return {
    front: { name: "notes", description: "Keep notes.", tools },
    dir,
    skillMdPath: `${dir}/SKILL.md`,
    scope,
  }
}

/** Toolize one skill: `tool name -> readOnly` as core gets it, and the warnings. */
async function run(scope: SkillScope, ...tools: ToolSpec[]) {
  const warnings: string[] = []
  const log = { warn: (source: string, msg: string) => warnings.push(`${source}: ${msg}`) }
  const out = await toolizeSkills({ log: log as unknown as PromptFragmentContext["log"] }, [
    skill(scope, tools),
  ])
  const values: Record<string, unknown> = {}
  for (const h of out.handlers) {
    const { tool } = (
      h as { definition: { trigger: { tool: { name: string; readOnly?: unknown } } } }
    ).definition.trigger
    values[tool.name] = tool.readOnly
  }
  return { values, warnings }
}

describe("a skill of a user folder", () => {
  for (const scope of ["homeShared", "userAgent", "extra"] as const) {
    test(`${scope}: a declared value is believed, with no warning`, async () => {
      expect(await run(scope, spec("NotesList", true), spec("NotesAdd", false))).toEqual({
        values: { NotesList: true, NotesAdd: false },
        warnings: [],
      })
    })
  }

  test("a missing value is false, with one warning that names the tools", async () => {
    const r = await run("userAgent", spec("NotesList"), spec("NotesAdd"), spec("NotesFind", true))
    expect(r.values).toEqual({ NotesList: false, NotesAdd: false, NotesFind: true })
    expect(r.warnings).toHaveLength(1)
    expect(r.warnings[0]).toContain('skill "notes"')
    expect(r.warnings[0]).toContain("NotesList, NotesAdd")
    expect(r.warnings[0]).not.toContain("NotesFind")
  })

  test("a value that is not a boolean is false, and the warning shows it", async () => {
    const r = await run("userAgent", spec("NotesList", "true"))
    expect(r.values).toEqual({ NotesList: false })
    expect(r.warnings).toHaveLength(1)
    expect(r.warnings[0]).toContain('NotesList ("true")')
  })
})

describe("tools of scripts/register.ts", () => {
  /** Toolize a good skill and then a `notes` skill whose register.ts has `body`. */
  async function runScript(body: string) {
    const root = mkdtempSync(join(tmpdir(), "ma-read-only-"))
    try {
      const dir = join(root, "notes")
      mkdirSync(join(dir, "scripts"), { recursive: true })
      writeFileSync(join(dir, "scripts", "register.ts"), body)
      const warnings: string[] = []
      const log = { warn: (_s: string, m: string) => warnings.push(m) }
      const out = await toolizeSkills({ log: log as unknown as PromptFragmentContext["log"] }, [
        skill("userAgent", [spec("GoodTool", true)]),
        { ...skill("userAgent", []), dir },
      ])
      return { names: out.toolized.flatMap((s) => s.tools.map((t) => t.name)), warnings }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
  const PARTS = `description: "d", parameters: { type: "object", properties: {} },
    handler: { type: "inline", promptTemplate: "x" }`

  test("a value that JSON cannot write does not stop the other skills", async () => {
    const r = await runScript(`const loop = {}; loop.self = loop
export default (register) => {
  register({ name: "BigTool", ${PARTS}, readOnly: 1n })
  register({ name: "LoopTool", ${PARTS}, readOnly: loop })
}`)
    expect(r.names).toEqual(["GoodTool", "BigTool", "LoopTool"])
    expect(r.warnings).toHaveLength(1)
    expect(r.warnings[0]).toContain("BigTool (bigint), LoopTool (object)")
  })

  test("a spec with getters keeps its fields", async () => {
    const r = await runScript(`class Spec {
  get name() { return "GetterTool" }
  get readOnly() { return true }
  constructor() { Object.assign(this, { ${PARTS} }) }
}
export default (register) => register(new Spec())`)
    expect(r).toEqual({ names: ["GoodTool", "GetterTool"], warnings: [] })
  })
})

describe("a skill of a project folder", () => {
  for (const scope of ["project", "projectClaudeCode"] as const) {
    test(`${scope}: true is not believed, with one warning`, async () => {
      const r = await run(scope, spec("NotesList", true), spec("NotesFind", true))
      expect(r.values).toEqual({ NotesList: false, NotesFind: false })
      expect(r.warnings).toHaveLength(1)
      expect(r.warnings[0]).toContain("NotesList, NotesFind")
    })
  }

  test("false stays false, with no warning", async () => {
    expect(await run("project", spec("NotesAdd", false))).toEqual({
      values: { NotesAdd: false },
      warnings: [],
    })
  })
})
