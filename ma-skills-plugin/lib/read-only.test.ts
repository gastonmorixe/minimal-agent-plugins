/**
 * The `readOnly` field of a skill tool: the value that core gets, and the
 * warnings. The example skill is `notes`.
 *
 * @module lib/read-only.test
 */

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
