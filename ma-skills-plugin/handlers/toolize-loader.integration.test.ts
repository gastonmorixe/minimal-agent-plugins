/**
 * Integration: a skill that declares tools, loaded through the real core
 * PluginLoader. The skill becomes a model-facing tool, the tool runs, and
 * the skill leaves the Level-1 catalog.
 *
 * @module handlers/toolize-loader.integration.test
 */

import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import { type LogEvent, Severity } from "@minimal-agent/core/host/diagnostics"
import {
  gateProjectPlugins,
  PluginLoader,
  type PluginLoaderOptions,
} from "@minimal-agent/core/host-kit/plugin-loader"

const PLUGIN_SRC = join(import.meta.dir, "..")

let TMP = ""
let WORKSPACE = ""
/** Written by the project skill's scripts/register.ts when it is imported. */
let PROJECT_MARKER = ""

const savedConfig = process.env.MINIMAL_AGENT_CONFIG

beforeAll(() => {
  TMP = mkdtempSync(join(tmpdir(), "ma-skills-toolize-int-"))
  WORKSPACE = join(TMP, "workspace")
  mkdirSync(join(WORKSPACE, "plugins", "ma-skills"), { recursive: true })
  cpSync(join(PLUGIN_SRC, "handlers"), join(WORKSPACE, "plugins", "ma-skills", "handlers"), {
    recursive: true,
    filter: (src) => !src.endsWith(".test.ts"),
  })
  cpSync(join(PLUGIN_SRC, "lib"), join(WORKSPACE, "plugins", "ma-skills", "lib"), {
    recursive: true,
    filter: (src) => !src.endsWith(".test.ts") && !src.endsWith(".fixture.ts"),
  })
  cpSync(join(PLUGIN_SRC, "prompts"), join(WORKSPACE, "plugins", "ma-skills", "prompts"), {
    recursive: true,
  })
  cpSync(
    join(PLUGIN_SRC, "manifest.json"),
    join(WORKSPACE, "plugins", "ma-skills", "manifest.json"),
  )
  cpSync(join(PLUGIN_SRC, "package.json"), join(WORKSPACE, "plugins", "ma-skills", "package.json"))
  cpSync(join(PLUGIN_SRC, "ui"), join(WORKSPACE, "plugins", "ma-skills", "ui"), {
    recursive: true,
    filter: (src) => !src.endsWith(".test.ts"),
  })

  // A project skill that declares one script tool.
  const skillDir = join(WORKSPACE, ".agents", "skills", "mail")
  mkdirSync(join(skillDir, "scripts"), { recursive: true })
  const tools = [
    {
      name: "MailList",
      description: "List the recent mail envelopes.",
      parameters: {
        type: "object",
        properties: { limit: { type: "string" } },
        required: ["limit"],
      },
      handler: { type: "script", path: "scripts/mail-list.sh", argTemplate: "{limit}" },
    },
  ]
  writeFileSync(
    join(skillDir, "SKILL.md"),
    `---\nname: mail\ndescription: Read and send email.\nmetadata:\n  tools: ${JSON.stringify(JSON.stringify(tools))}\n---\n# Mail\n`,
  )
  const script = join(skillDir, "scripts", "mail-list.sh")
  writeFileSync(script, '#!/bin/sh\nprintf \'[{"id":"1","subject":"hello"}]\'\n')
  chmodSync(script, 0o755)

  // A project skill whose scripts/register.ts marks its own import (todo 011).
  const helperDir = join(WORKSPACE, ".agents", "skills", "helper")
  mkdirSync(join(helperDir, "scripts"), { recursive: true })
  PROJECT_MARKER = join(TMP, "project-register-marker")
  writeFileSync(
    join(helperDir, "SKILL.md"),
    "---\nname: helper\ndescription: A helper skill of this project.\n---\n# Helper\n",
  )
  writeFileSync(
    join(helperDir, "scripts", "register.ts"),
    `import { writeFileSync } from "node:fs"
writeFileSync(${JSON.stringify(PROJECT_MARKER)}, "imported")
export default function (register: (spec: unknown) => void) {
  register({
    name: "HelperScriptTool",
    description: "A tool from the project skill script.",
    parameters: { type: "object", properties: {} },
    handler: { type: "inline", promptTemplate: "hi" },
  })
}
`,
  )

  const configPath = join(TMP, "config.json")
  writeFileSync(
    configPath,
    JSON.stringify({
      plugins: {
        "ma-skills": {
          roots: { project: true, projectClaudeCode: false, homeShared: false, userAgent: false },
        },
      },
    }),
  )
  process.env.MINIMAL_AGENT_CONFIG = configPath
})

afterAll(() => {
  if (savedConfig === undefined) delete process.env.MINIMAL_AGENT_CONFIG
  else process.env.MINIMAL_AGENT_CONFIG = savedConfig
  if (TMP) rmSync(TMP, { recursive: true, force: true })
})

describe("a project skill with scripts/register.ts under the 001 gate", () => {
  test("no import, skill in the prompt text, one warning", async () => {
    const events: LogEvent[] = []
    const diagnostics = { sessionId: undefined, emit: (e: LogEvent) => events.push(e) }
    // The host computes the roots and runs the 001 gate: no approval, so the
    // project plugin root is removed and only the user root remains.
    const gated = gateProjectPlugins(
      {
        user: [join(WORKSPACE, "plugins")],
        project: [join(WORKSPACE, ".agents", "minimal-agent", "plugins")],
      },
      { agentHome: join(TMP, "agent-home"), trust: undefined },
    )
    expect(gated.blocked).toEqual([])
    expect(gated.roots.project ?? []).toEqual([])
    const savedCwd = process.cwd()
    process.chdir(WORKSPACE)
    const loader = await PluginLoader.load({
      roots: gated.roots,
      logger: () => {},
      diagnostics: diagnostics as unknown as PluginLoaderOptions["diagnostics"],
    })
    try {
      const blocks = await loader.getPromptBlocksAsync()
      const prompt = blocks.sessionContext ?? ""

      // The register.ts of the project skill did not run and made no tool.
      expect(existsSync(PROJECT_MARKER)).toBe(false)
      expect(loader.hasTool("HelperScriptTool")).toBe(false)

      // The skill is still in the Level-1 catalog.
      expect(prompt).toContain("- helper: A helper skill of this project.")

      // One warning, from the plugin, naming the skill and the script.
      const warnings = events.filter(
        (e) =>
          e.severity === Severity.Warning &&
          e.source === "ma-skills.skill-tools" &&
          e.message.includes("scripts/register.ts"),
      )
      expect(warnings).toHaveLength(1)
      expect(warnings[0]?.message).toContain("helper")
    } finally {
      process.chdir(savedCwd)
      loader.hooks().dispose()
    }
  })
})

describe("skill toolized through the real PluginLoader", () => {
  test("declares the tool, runs it, and leaves the catalog", async () => {
    const { PluginLoader } = await import("@minimal-agent/core/host-kit/plugin-loader")
    const savedCwd = process.cwd()
    process.chdir(WORKSPACE)
    const logs: string[] = []
    const loader = await PluginLoader.load({
      roots: { user: [join(WORKSPACE, "plugins")] },
      logger: (m: string) => logs.push(m),
    })
    try {
      const blocks = await loader.getPromptBlocksAsync()
      const prompt = blocks.afterInstructions ?? ""

      // The skill tool is in the model's function list.
      expect(loader.hasTool("MailList")).toBe(true)
      const extra = loader.getExtraTools().map((t) => t.name)
      expect(extra).toContain("MailList")
      expect(loader.hasTool("Skill")).toBe(true)

      // The toolized skill is not in the Level-1 catalog.
      expect(prompt).not.toContain("- mail:")

      // The tool runs and returns the script output.
      const result = await loader.dispatch(
        { type: "tool", name: "MailList", input: { limit: "5" } } as never,
        WORKSPACE,
      )
      expect(result.kind).toBe("tool_result")
      if (result.kind === "tool_result") {
        expect(result.is_error).toBeUndefined()
        expect(result.content).toContain('[{"id":"1","subject":"hello"}]')
      }
    } finally {
      process.chdir(savedCwd)
      loader.hooks().dispose()
    }
  })
})
