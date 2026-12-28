/**
 * Turn skills that declare tools into dynamic tools for the model.
 *
 * A skill declares tools in two ways:
 * 1. `metadata.tools` JSON in SKILL.md frontmatter (parsed by skill-md).
 * 2. `scripts/register.ts` in the skill directory (loaded here).
 *
 * This module collects both sources, converts each ToolSpec into a
 * PluginLoader handler, and pushes the handlers through
 * `ctx.registerDynamicTools`. A toolized skill leaves the Level-1 catalog:
 * the model sees its tools in the function list instead.
 *
 * A skill of a project root (`project`, `projectClaudeCode`) does not run
 * its `scripts/register.ts` at session start (umbrella todo 011). The import
 * runs in the agent process with the rights of the user, and the code comes
 * from the folder where the agent starts. Such a skill keeps its
 * `metadata.tools` and its place in the Level-1 catalog. The fragment logs
 * one warning when the skill has a script.
 *
 * @module lib/toolize
 */

import { existsSync } from "node:fs"
import { join } from "node:path"

import { decideReadOnly } from "./read-only.ts"
import { loadScriptedTools, toolSpecToHandler } from "./tool-registry.ts"
import type { PromptFragmentContext, Skill, SkillScope, ToolizedSkill, ToolSpec } from "./types.ts"

/** True for a scope whose files come from the folder where the agent starts. */
export function isProjectScope(scope: SkillScope): boolean {
  return scope === "project" || scope === "projectClaudeCode"
}

/**
 * Collect the tool specs of one skill: the frontmatter `metadata.tools`
 * entries plus any tools that `scripts/register.ts` registers.
 *
 * @param skill - The skill to collect tools for.
 * @param loadScripts - When false, do not import `scripts/register.ts`.
 *   The caller passes false for a skill of a project root.
 */
export async function collectSkillTools(
  skill: Skill,
  loadScripts: boolean = true,
): Promise<ToolSpec[]> {
  const tools: ToolSpec[] = [...(skill.front.tools ?? [])]
  if (!loadScripts) return tools
  const registerPath = join(skill.dir, "scripts", "register.ts")
  if (existsSync(registerPath)) {
    tools.push(...(await loadScriptedTools(skill.dir)))
  }
  return tools
}

export interface ToolizeOutcome {
  /** Skills with no declared tools. These stay in the Level-1 catalog. */
  prose: Skill[]
  /** Skills that declared tools. These leave the catalog. */
  toolized: ToolizedSkill[]
  /** Handlers pushed to `ctx.registerDynamicTools`, in skill order. */
  handlers: unknown[]
}

/**
 * Split skills into prose and toolized, and register the tool handlers.
 *
 * A skill is toolized when it declares at least one valid tool. When
 * `ctx.registerDynamicTools` is absent (subprocess fragment), the split
 * still happens so the catalog matches the model-facing tool list that a
 * module fragment would produce.
 */
export async function toolizeSkills(
  ctx: Pick<PromptFragmentContext, "registerDynamicTools" | "log">,
  skills: readonly Skill[],
): Promise<ToolizeOutcome> {
  const prose: Skill[] = []
  const toolized: ToolizedSkill[] = []
  const handlers: unknown[] = []

  for (const skill of skills) {
    const project = isProjectScope(skill.scope)
    if (project && existsSync(join(skill.dir, "scripts", "register.ts"))) {
      try {
        ctx.log.warn(
          "skill-tools",
          `skill "${skill.front.name}": tools from scripts/register.ts were skipped. A project skill needs approval, and this version has no approval step. Move the skill to ~/.agents/skills to load its script`,
        )
      } catch {
        // Logging must never break boot.
      }
    }
    let tools: ToolSpec[]
    try {
      tools = await collectSkillTools(skill, !project)
    } catch (e) {
      try {
        ctx.log.warn("skill-tools", `skill "${skill.front.name}" tools not loaded: ${String(e)}`)
      } catch {
        // Logging must never break boot.
      }
      tools = []
    }

    if (tools.length === 0) {
      prose.push(skill)
      continue
    }

    const decided = decideReadOnly(skill.front.name, tools, project)
    if (decided.warning !== undefined) {
      try {
        ctx.log.warn("skill-tools", decided.warning)
      } catch {
        // Logging must never break boot.
      }
    }

    toolized.push({ ...skill, tools: decided.tools })
    for (const spec of decided.tools) {
      handlers.push(toolSpecToHandler(spec, skill.dir))
    }
  }

  if (handlers.length > 0) {
    ctx.registerDynamicTools?.(handlers)
  }

  return { prose, toolized, handlers }
}
