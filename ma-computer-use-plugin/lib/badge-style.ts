/**
 * The style of the status badge that the helper draws. The user selects it, and
 * the model does not see it.
 *
 * Sources, first wins:
 *
 * 1. The environment variable `CUD_BADGE_STYLE`.
 * 2. `plugins["ma-computer-use"].badgeStyle` in the user config file
 *    (`MINIMAL_AGENT_CONFIG`, else `<agent-home>/config.jsonc`, else
 *    `<agent-home>/config.json`).
 * 3. The default, `regular`.
 *
 * The handler reads it for each `Computer` call, so a change of the config needs
 * no restart. It goes to the helper as a request header, not in the body.
 *
 * @module lib/badge-style
 */

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { resolveAgentHome } from "@minimal-agent/core/plugin-api/utils/agent-paths"
import { parseJsonc } from "@minimal-agent/core/plugin-api/utils/jsonc"

import type { SocketFetch } from "./client.ts"
import type { PluginLogger } from "./types.ts"

/** The styles that the helper knows (`BadgeStyle` in StatusState.swift). The first is the default. */
export const BADGE_STYLES = ["regular", "tinted", "clear"] as const
export type BadgeStyle = (typeof BADGE_STYLES)[number]

/** The environment variable that sets the style. */
export const BADGE_STYLE_ENV = "CUD_BADGE_STYLE"

/** The request header that takes the style to the helper. */
export const BADGE_STYLE_HEADER = "x-badge-style"

/** The plugin id, and the key of its block under `plugins` in the config. */
const PLUGIN_ID = "ma-computer-use"

type Env = Record<string, string | undefined>

/** The wrong values that this process gave a warning for. */
const warned = new Set<string>()

function configPath(env: Env): string {
  const explicit = env.MINIMAL_AGENT_CONFIG?.trim()
  if (explicit) return explicit
  const home = resolveAgentHome(env)
  const jsonc = join(home, "config.jsonc")
  return existsSync(jsonc) ? jsonc : join(home, "config.json")
}

/** The value in the config file, or undefined. Core itself reports a broken file. */
function configValue(env: Env): unknown {
  try {
    const raw = parseJsonc(readFileSync(configPath(env), "utf8")) as {
      plugins?: Record<string, { badgeStyle?: unknown } | null>
    } | null
    return raw?.plugins?.[PLUGIN_ID]?.badgeStyle ?? undefined
  } catch {
    return undefined
  }
}

/**
 * The style that the user selected. An unknown value gives the default, and one
 * warning for each process. It never throws.
 *
 * @param env - The environment to read.
 * @param log - Gets the warning.
 */
export function badgeStyle(env: Env, log?: Pick<PluginLogger, "warn">): BadgeStyle {
  const fromEnv = env[BADGE_STYLE_ENV]?.trim()
  const value = fromEnv ? fromEnv : configValue(env)
  if (value === undefined) return BADGE_STYLES[0]
  const known = BADGE_STYLES.find((style) => style === value)
  if (known) return known

  const source = fromEnv ? BADGE_STYLE_ENV : `plugins["${PLUGIN_ID}"].badgeStyle`
  const text = `${source} has the unknown value ${JSON.stringify(value)}. The badge uses ${BADGE_STYLES[0]}. Use one of: ${BADGE_STYLES.join(", ")}.`
  if (!warned.has(text)) {
    warned.add(text)
    log?.warn("badge", text)
  }
  return BADGE_STYLES[0]
}

/**
 * A transport for one `Computer` call. Only its first request has the style, not
 * counting a `ping`. So the last session that starts a call wins, and the later
 * steps of an older batch do not change the style back.
 */
export function withBadgeStyle(
  socketFetch: SocketFetch,
  env: Env,
  log?: Pick<PluginLogger, "warn">,
): SocketFetch {
  let sent = false
  return (route, body, opts) => {
    if (sent || route === "ping") return socketFetch(route, body, opts)
    sent = true
    return socketFetch(route, body, { ...opts, badgeStyle: badgeStyle(env, log) })
  }
}
