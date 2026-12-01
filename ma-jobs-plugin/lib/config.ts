/**
 * The user config of the job service (PROPOSAL 6.2 and 6.3).
 *
 * Source: the agent config file (`MINIMAL_AGENT_CONFIG`, else
 * `<agent home>/config.jsonc`, else `config.json`), key path
 * `plugins["ma-jobs"]`. This phase reads only the job timeout:
 *
 * ```jsonc
 * "plugins": {
 *   "ma-jobs": {
 *     "defaults": { "jobTimeoutMs": 600000 },
 *     "tools": { "Grep": { "jobTimeoutMs": "infinite" } }
 *   }
 * }
 * ```
 *
 * Precedence of the job timeout of a promoted call (6.3, user before
 * manifest before the built-in default): `tools.<T>.jobTimeoutMs`, then the
 * manifest `background.jobTimeoutMs`, then `defaults.jobTimeoutMs`, then 10
 * minutes. `"infinite"` is always accepted. A finite value goes up to the
 * floor of 1 s. There is no ceiling.
 *
 * @module lib/config
 */

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import type { BackgroundJobTimeout } from "@minimal-agent/core/plugin-api/types/background"
import { resolveAgentHome } from "@minimal-agent/core/plugin-api/utils/agent-paths"
import { parseJsonc } from "@minimal-agent/core/plugin-api/utils/jsonc"

import { DEFAULT_JOB_TIMEOUT_MS, resolveJobTimeout } from "./limits.ts"
import type { ManifestBackgroundPolicy } from "./types.ts"

/** The parsed `plugins["ma-jobs"]` block. Absent fields were not set. */
export interface JobsConfig {
  /** `defaults.jobTimeoutMs`. */
  readonly defaultJobTimeoutMs?: BackgroundJobTimeout
  /** `tools.<T>.jobTimeoutMs`, by canonical tool name. */
  readonly toolJobTimeoutMs: Readonly<Record<string, BackgroundJobTimeout>>
}

/** The config with no user value. */
export const EMPTY_JOBS_CONFIG: JobsConfig = { toolJobTimeoutMs: {} }

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

/** A valid job timeout value, or `undefined`. */
function timeoutOf(v: unknown): BackgroundJobTimeout | undefined {
  if (v === "infinite") return "infinite"
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined
}

/**
 * Read the `plugins["ma-jobs"]` block of a parsed config file. A field with
 * a wrong type is dropped. Pure.
 *
 * @param raw - The parsed config file.
 */
export function parseJobsConfig(raw: unknown): JobsConfig {
  if (!isObj(raw) || !isObj(raw.plugins)) return EMPTY_JOBS_CONFIG
  const block = raw.plugins["ma-jobs"]
  if (!isObj(block)) return EMPTY_JOBS_CONFIG
  const def = isObj(block.defaults) ? timeoutOf(block.defaults.jobTimeoutMs) : undefined
  const tools: Record<string, BackgroundJobTimeout> = {}
  if (isObj(block.tools)) {
    for (const [name, v] of Object.entries(block.tools)) {
      const t = isObj(v) ? timeoutOf(v.jobTimeoutMs) : undefined
      if (t !== undefined) tools[name] = t
    }
  }
  return { ...(def !== undefined ? { defaultJobTimeoutMs: def } : {}), toolJobTimeoutMs: tools }
}

/** The path of the agent config file. */
export function jobsConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.MINIMAL_AGENT_CONFIG) return env.MINIMAL_AGENT_CONFIG
  const home = resolveAgentHome(env)
  const jsonc = join(home, "config.jsonc")
  return existsSync(jsonc) ? jsonc : join(home, "config.json")
}

/** Read the job config from disk. Any failure gives {@link EMPTY_JOBS_CONFIG}. */
export function loadJobsConfig(env: NodeJS.ProcessEnv = process.env): JobsConfig {
  try {
    const path = jobsConfigPath(env)
    if (!existsSync(path)) return EMPTY_JOBS_CONFIG
    return parseJobsConfig(parseJsonc(readFileSync(path, "utf8")))
  } catch {
    return EMPTY_JOBS_CONFIG
  }
}

/**
 * The job timeout of a promoted call, in ms, or `null` for no timeout.
 * Pure. See the module doc for the precedence.
 *
 * @param tool - The canonical tool name.
 * @param policy - The manifest `background` object of the tool.
 * @param config - The user config.
 */
export function resolveAdoptTimeout(
  tool: string,
  policy: ManifestBackgroundPolicy | undefined,
  config: JobsConfig,
): number | null {
  const raw =
    config.toolJobTimeoutMs[tool] ??
    timeoutOf(policy?.jobTimeoutMs) ??
    config.defaultJobTimeoutMs ??
    DEFAULT_JOB_TIMEOUT_MS
  return resolveJobTimeout(raw)
}
