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
 * @module lib/toolize
 */

import { existsSync } from "node:fs"
import { join } from "node:path"

import { loadScriptedTools, toolSpecToHandler } from "./tool-registry.ts"
import type { PromptFragmentContext, Skill, ToolizedSkill, ToolSpec } from "./types.ts"

/**
 * Collect the tool specs of one skill: the frontmatter `metadata.tools`
 * entries plus any tools that `scripts/register.ts` registers.
 */
export async function collectSkillTools(skill: Skill): Promise<ToolSpec[]> {
  const tools: ToolSpec[] = [...(skill.front.tools ?? [])]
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
    let tools: ToolSpec[]
    try {
      tools = await collectSkillTools(skill)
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

    toolized.push({ ...skill, tools })
    for (const spec of tools) {
      handlers.push(toolSpecToHandler(spec, skill.dir))
    }
  }

  if (handlers.length > 0) {
    ctx.registerDynamicTools?.(handlers)
  }

  return { prose, toolized, handlers }
}
