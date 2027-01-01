/**
 * Reads the settings of the plugin from the config file of the agent.
 *
 * The file is `MINIMAL_AGENT_CONFIG`, else `config.jsonc`, else `config.json`
 * in the agent home. An absent file gives the defaults. A bad file gives the
 * defaults and one warning. The reader never throws.
 *
 * @module lib/settings-file
 */

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { resolveAgentHome } from "@minimal-agent/core/plugin-api/utils/agent-paths"
import { parseJsonc } from "@minimal-agent/core/plugin-api/utils/jsonc"

import { DEFAULT_SETTINGS, type ParsedSettings, parseTerminalSettings } from "./settings.ts"

function configPath(env: NodeJS.ProcessEnv): string {
  const explicit = env.MINIMAL_AGENT_CONFIG?.trim()
  if (explicit) return explicit
  const home = resolveAgentHome(env)
  const jsonc = join(home, "config.jsonc")
  return existsSync(jsonc) ? jsonc : join(home, "config.json")
}

/** Load the settings. The warnings contain no text of the file. */
export function loadTerminalSettings(env: NodeJS.ProcessEnv = process.env): ParsedSettings {
  try {
    const path = configPath(env)
    return parseTerminalSettings(existsSync(path) ? parseJsonc(readFileSync(path, "utf8")) : {})
  } catch {
    return {
      settings: DEFAULT_SETTINGS,
      warnings: ["The config file cannot be read. The plugin uses the defaults."],
    }
  }
}
