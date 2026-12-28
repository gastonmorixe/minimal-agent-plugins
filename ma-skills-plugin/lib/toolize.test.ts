/**
 * Tests for skill toolization: skills that declare tools in
 * `metadata.tools` become dynamic tools and leave the Level-1 catalog.
 *
 * @module lib/toolize.test
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { collectSkillTools, toolizeSkills } from "./toolize.ts"
import type { PromptFragmentContext, Skill, SkillScope } from "./types.ts"

let TMP = ""

beforeEach(() => {
  TMP = mkdtempSync(join(tmpdir(), "ma-skills-toolize-"))
})

afterEach(() => {
  rmSync(TMP, { recursive: true, force: true })
})

function makeSkill(name: string, frontBody: string, scope: SkillScope = "userAgent"): Skill {
  const dir = join(TMP, "skills", name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "SKILL.md"), frontBody)
  return {
    front: { name, description: `The ${name} skill.` },
    dir,
    skillMdPath: join(dir, "SKILL.md"),
    scope,
  }
}

/**
 * Write a `scripts/register.ts` that marks its import and registers one tool.
 * Returns the marker path: it exists only when the module was imported.
 */
function writeRegisterWithMarker(skill: Skill): string {
  const marker = join(TMP, `marker-${skill.front.name}`)
  mkdirSync(join(skill.dir, "scripts"), { recursive: true })
  writeFileSync(
    join(skill.dir, "scripts", "register.ts"),
    `import { writeFileSync } from "node:fs"
writeFileSync(${JSON.stringify(marker)}, "imported")
export default function (register: (spec: unknown) => void) {
  register({
    name: "${skill.front.name.charAt(0).toUpperCase()}${skill.front.name.slice(1)}ScriptTool",
    description: "from register.ts",
    readOnly: false,
    parameters: { type: "object", properties: {} },
    handler: { type: "inline", promptTemplate: "hi" },
  })
}
`,
  )
  return marker
}

function ctxWithLog(): {
  ctx: Pick<PromptFragmentContext, "registerDynamicTools" | "log">
  registered: unknown[][]
  warnings: string[]
} {
  const registered: unknown[][] = []
  const warnings: string[] = []
  const log = {
    debug: () => {},
    info: () => {},
    warn: (source: string, msg: string) => warnings.push(`${source}:${msg}`),
    error: () => {},
  } as unknown as PromptFragmentContext["log"]
  return {
    ctx: {
      log,
      registerDynamicTools: (handlers: unknown[]) => registered.push(handlers),
    },
    registered,
    warnings,
  }
}

describe("collectSkillTools", () => {
  test("returns metadata.tools from the frontmatter", async () => {
    const s = makeSkill("a", "---\nname: a\ndescription: x\n---\n")
    s.front.tools = [
      {
        name: "AlphaTool",
        description: "do alpha",
        parameters: { type: "object", properties: {} },
        handler: { type: "script", path: "scripts/run.sh" },
      },
    ]
    const tools = await collectSkillTools(s)
    expect(tools.map((t) => t.name)).toEqual(["AlphaTool"])
  })

  test("merges scripts/register.ts tools with frontmatter tools", async () => {
    const s = makeSkill("b", "---\nname: b\ndescription: x\n---\n")
    s.front.tools = [
      {
        name: "FromFront",
        description: "front",
        parameters: { type: "object", properties: {} },
        handler: { type: "script", path: "scripts/run.sh" },
      },
    ]
    mkdirSync(join(s.dir, "scripts"), { recursive: true })
    writeFileSync(
      join(s.dir, "scripts", "register.ts"),
      `export default async function (register) {
  register({
    name: "FromScript",
    description: "script",
    parameters: { type: "object", properties: {} },
    handler: { type: "inline", promptTemplate: "hi {name}" },
  })
}
`,
    )
    const tools = await collectSkillTools(s)
    expect(tools.map((t) => t.name)).toEqual(["FromFront", "FromScript"])
  })
})

describe("toolizeSkills", () => {
  test("a skill without tools stays prose and registers nothing", async () => {
    const s = makeSkill("plain", "---\nname: plain\ndescription: x\n---\n")
    const { ctx, registered } = ctxWithLog()
    const out = await toolizeSkills(ctx, [s])
    expect(out.prose.map((p) => p.front.name)).toEqual(["plain"])
    expect(out.toolized).toEqual([])
    expect(registered).toEqual([])
  })

  test("a skill with metadata.tools is toolized and leaves the catalog", async () => {
    const s = makeSkill("mail", "---\nname: mail\ndescription: x\n---\n")
    s.front.tools = [
      {
        name: "MailList",
        description: "list mail",
        parameters: { type: "object", properties: {} },
        handler: { type: "script", path: "scripts/mail.sh" },
      },
    ]
    const { ctx, registered } = ctxWithLog()
    const out = await toolizeSkills(ctx, [s])
    expect(out.prose).toEqual([])
    expect(out.toolized.map((t) => t.front.name)).toEqual(["mail"])
    expect(out.toolized[0].tools.map((t) => t.name)).toEqual(["MailList"])
    expect(registered).toHaveLength(1)
    expect(registered[0]).toHaveLength(1)
  })

  test("registers one handler per tool across skills", async () => {
    const a = makeSkill("a", "---\nname: a\ndescription: x\n---\n")
    a.front.tools = [
      {
        name: "ATool",
        description: "a",
        parameters: { type: "object", properties: {} },
        handler: { type: "script", path: "scripts/a.sh" },
      },
    ]
    const b = makeSkill("b", "---\nname: b\ndescription: x\n---\n")
    b.front.tools = [
      {
        name: "BTool",
        description: "b",
        parameters: { type: "object", properties: {} },
        handler: { type: "inline", promptTemplate: "b" },
      },
    ]
    const { ctx, registered } = ctxWithLog()
    const out = await toolizeSkills(ctx, [a, b])
    expect(out.toolized.map((t) => t.front.name)).toEqual(["a", "b"])
    expect(registered).toHaveLength(1)
    expect(registered[0]).toHaveLength(2)
  })

  test("runs a script tool end to end through the registered handler", async () => {
    const s = makeSkill("echo", "---\nname: echo\ndescription: x\n---\n")
    mkdirSync(join(s.dir, "scripts"), { recursive: true })
    const script = join(s.dir, "scripts", "echo.sh")
    writeFileSync(script, '#!/bin/sh\nprintf "hello %s" "$1"\n')
    chmodSync(script, 0o755)
    s.front.tools = [
      {
        name: "Echo",
        description: "echo an arg",
        parameters: { type: "object", properties: { text: { type: "string" } } },
        handler: { type: "script", path: "scripts/echo.sh", argTemplate: "{text}" },
      },
    ]
    const { ctx, registered } = ctxWithLog()
    await toolizeSkills(ctx, [s])
    const handlers = registered[0] as Array<{
      invoke: (c: Record<string, unknown>) => Promise<{ content: string; is_error?: boolean }>
    }>
    const result = await handlers[0].invoke({ trigger: { type: "tool", input: { text: "world" } } })
    expect(result.is_error).toBeUndefined()
    expect(result.content).toBe("hello world")
  })

  test("a broken scripts/register.ts keeps the skill as prose and registers nothing", async () => {
    const s = makeSkill("bad", "---\nname: bad\ndescription: x\n---\n")
    mkdirSync(join(s.dir, "scripts"), { recursive: true })
    writeFileSync(
      join(s.dir, "scripts", "register.ts"),
      "export default function () { throw new Error('boom') }\n",
    )
    const { ctx, registered } = ctxWithLog()
    const out = await toolizeSkills(ctx, [s])
    expect(out.prose.map((p) => p.front.name)).toEqual(["bad"])
    expect(registered).toEqual([])
  })

  test("works without ctx.registerDynamicTools (subprocess fragment)", async () => {
    const s = makeSkill("x", "---\nname: x\ndescription: x\n---\n")
    s.front.tools = [
      {
        name: "XTool",
        description: "x",
        parameters: { type: "object", properties: {} },
        handler: { type: "inline", promptTemplate: "x" },
      },
    ]
    const log = {
      debug() {},
      info() {},
      warn() {},
      error() {},
    } as unknown as PromptFragmentContext["log"]
    const out = await toolizeSkills({ log }, [s])
    expect(out.toolized.map((t) => t.front.name)).toEqual(["x"])
  })

  for (const scope of ["project", "projectClaudeCode"] as const) {
    test(`a ${scope} skill skips scripts/register.ts, stays prose, and warns once`, async () => {
      const s = makeSkill("local", "---\nname: local\ndescription: x\n---\n", scope)
      const marker = writeRegisterWithMarker(s)
      const { ctx, registered, warnings } = ctxWithLog()
      const out = await toolizeSkills(ctx, [s])
      expect(existsSync(marker)).toBe(false)
      expect(out.prose.map((p) => p.front.name)).toEqual(["local"])
      expect(out.toolized).toEqual([])
      expect(registered).toEqual([])
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain("skill-tools")
      expect(warnings[0]).toContain("local")
      expect(warnings[0]).toContain("scripts/register.ts")
      expect(warnings[0]).toContain("has no approval step")
      expect(warnings[0]).toContain("~/.agents/skills")
    })
  }

  test("a project skill keeps its metadata.tools and announces the skipped script", async () => {
    const s = makeSkill("proj", "---\nname: proj\ndescription: x\n---\n", "project")
    const marker = writeRegisterWithMarker(s)
    s.front.tools = [
      {
        name: "ProjFront",
        readOnly: false,
        description: "front",
        parameters: { type: "object", properties: {} },
        handler: { type: "inline", promptTemplate: "hi" },
      },
    ]
    const { ctx, registered, warnings } = ctxWithLog()
    const out = await toolizeSkills(ctx, [s])
    expect(existsSync(marker)).toBe(false)
    expect(out.prose).toEqual([])
    expect(out.toolized.map((t) => t.front.name)).toEqual(["proj"])
    expect(out.toolized[0].tools.map((t) => t.name)).toEqual(["ProjFront"])
    expect(registered).toHaveLength(1)
    expect(registered[0]).toHaveLength(1)
    expect(warnings).toHaveLength(1)
  })

  test("a project skill with no register.ts logs no warning", async () => {
    const s = makeSkill("quiet", "---\nname: quiet\ndescription: x\n---\n", "project")
    const { ctx, warnings } = ctxWithLog()
    await toolizeSkills(ctx, [s])
    expect(warnings).toEqual([])
  })

  test("a userAgent skill still registers its scripted tools", async () => {
    const s = makeSkill("home", "---\nname: home\ndescription: x\n---\n", "userAgent")
    const marker = writeRegisterWithMarker(s)
    const { ctx, registered, warnings } = ctxWithLog()
    const out = await toolizeSkills(ctx, [s])
    expect(existsSync(marker)).toBe(true)
    expect(out.prose).toEqual([])
    expect(out.toolized[0].tools.map((t) => t.name)).toEqual(["HomeScriptTool"])
    expect(registered).toHaveLength(1)
    expect(warnings).toEqual([])
  })
})
