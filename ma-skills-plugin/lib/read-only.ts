/**
 * Decide the `readOnly` value of each skill tool.
 *
 * Core gets a boolean for each skill tool, so a mode can refuse the tools that
 * change something (the mode group `@writes`). The unclear cases are `false`:
 * - no value, or a value that is not a boolean.
 * - `true` in a skill of a project folder: a cloned repo must not vouch for
 *   itself. Skills in the folders of the user are believed.
 *
 * @module lib/read-only
 */

import type { ToolSpec } from "./types.ts"

/** The decided tools of one skill. */
export interface ReadOnlyDecision {
  /** The tools, each with a boolean `readOnly`. */
  tools: ToolSpec[]
  /** One text for the log, or `undefined` when each value was clear. */
  warning?: string
}

/**
 * `Name`, or `Name (bad value)` when the value is not a boolean. A string shows
 * its text, each other value only its type: a value of a script can be one that
 * JSON cannot write, and a throw here would stop the tools of every skill.
 */
function label(tool: ToolSpec): string {
  const value: unknown = tool.readOnly
  if (value == null) return tool.name
  return `${tool.name} (${typeof value === "string" ? JSON.stringify(value) : typeof value})`
}

/** A copy of the known fields. A spec of a script can have them as getters of a class. */
function withReadOnly(t: ToolSpec, readOnly: boolean): ToolSpec {
  return {
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    handler: t.handler,
    ...(t.priority !== undefined ? { priority: t.priority } : {}),
    ...(t.tags !== undefined ? { tags: t.tags } : {}),
    readOnly,
  }
}

/**
 * Decide the values for the tools of one skill.
 *
 * @param skillName - For the warning text.
 * @param tools - The tools as the skill declares them.
 * @param project - True for a skill of a project folder.
 */
export function decideReadOnly(
  skillName: string,
  tools: readonly ToolSpec[],
  project: boolean,
): ReadOnlyDecision {
  const unclear = tools.filter((t) => typeof t.readOnly !== "boolean")
  const notBelieved = project ? tools.filter((t) => t.readOnly === true) : []
  const parts: string[] = []
  if (unclear.length > 0) {
    parts.push(`no readOnly: true or false for ${unclear.map(label).join(", ")}`)
  }
  if (notBelieved.length > 0) {
    parts.push(
      `readOnly: true is not accepted from a project skill for ${notBelieved.map((t) => t.name).join(", ")}`,
    )
  }
  return {
    tools: tools.map((t) => withReadOnly(t, !project && t.readOnly === true)),
    ...(parts.length > 0
      ? {
          warning: `skill "${skillName}": ${parts.join(". Also ")}. A mode that refuses tools that change data (for example ask) refuses these tools`,
        }
      : {}),
  }
}
