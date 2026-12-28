/**
 * End to end: a `notes` skill on disk, the real plugin loader and the shipped
 * ASK mode. The skill file is the only place that says which tool changes data.
 *
 * @module handlers/read-only-ask.integration.test
 */

import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import { ModeManager } from "@minimal-agent/core/host-kit/modes"
import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
import type { ManifestMode } from "@minimal-agent/core/plugin-api/types/plugin"

import askManifest from "../../ma-ask-mode-plugin/manifest.json" with { type: "json" }

const ASK = askManifest.headless.modes[0] as unknown as ManifestMode
const savedConfig = process.env.MINIMAL_AGENT_CONFIG
let tmp = ""

/** Write a `<prefix>` skill with a List tool that only reads and an Add tool that changes data. */
function writeSkill(root: string, name: string, prefix: string): void {
  const tool = (suffix: string, readOnly: boolean) => ({
    name: `${prefix}${suffix}`,
    description: "d",
    parameters: { type: "object", properties: {} },
    handler: { type: "inline", promptTemplate: "x" },
    readOnly,
  })
  const tools = JSON.stringify(JSON.stringify([tool("List", true), tool("Add", false)]))
  mkdirSync(join(root, name), { recursive: true })
  writeFileSync(
    join(root, name, "SKILL.md"),
    `---\nname: ${name}\ndescription: Keep notes.\nmetadata:\n  tools: ${tools}\n---\n# Notes\n`,
  )
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "ma-skills-read-only-"))
  cpSync(join(import.meta.dir, ".."), join(tmp, "plugins", "ma-skills"), {
    recursive: true,
    filter: (src) => !src.includes("node_modules") && !src.endsWith(".test.ts"),
  })
  writeSkill(join(tmp, "user-skills"), "notes", "Notes")
  writeSkill(join(tmp, "work", ".agents", "skills"), "repo-notes", "Repo")
  const config = join(tmp, "config.json")
  const roots = { project: true, projectClaudeCode: false, homeShared: false, userAgent: false }
  const extraRoots = [join(tmp, "user-skills")]
  writeFileSync(config, JSON.stringify({ plugins: { "ma-skills": { roots, extraRoots } } }))
  process.env.MINIMAL_AGENT_CONFIG = config
})

afterAll(() => {
  if (savedConfig === undefined) delete process.env.MINIMAL_AGENT_CONFIG
  else process.env.MINIMAL_AGENT_CONFIG = savedConfig
  rmSync(tmp, { recursive: true, force: true })
})

describe("skill tools under the shipped ASK mode", () => {
  test("ASK refuses the changing tools, and each tool of a project skill", async () => {
    const savedCwd = process.cwd()
    process.chdir(join(tmp, "work"))
    try {
      const loader = await PluginLoader.load({
        roots: { user: [join(tmp, "plugins")] },
        logger: () => {},
      })
      await loader.getPromptBlocksAsync()
      const names = ["NotesList", "NotesAdd", "RepoList", "RepoAdd"]
      expect(names.filter((n) => loader.hasTool(n))).toEqual(names)
      const runs = (mode: string | null) => {
        const modes = new ModeManager([ASK], mode)
        return names.filter((n) => modes.isToolAllowed(n, {}, loader.toolReadOnly(n)).allowed)
      }
      expect(runs("ask")).toEqual(["NotesList"])
      expect(runs(null)).toEqual(names)
      expect(loader.writeToolNames().sort()).toEqual(["NotesAdd", "RepoAdd", "RepoList"])
      expect(JSON.stringify(loader.getExtraTools())).not.toContain("readOnly")
      loader.hooks().dispose()
    } finally {
      process.chdir(savedCwd)
    }
  })
})
