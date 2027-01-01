/**
 * The settings of the plugin: key `plugins.terminal` of the config file.
 *
 * ```jsonc
 * { "plugins": { "terminal": { "signal": "auto", "title": true, "notifications": "auto" } } }
 * ```
 *
 * Lenient: a bad value gives the default and one warning. An absent value
 * gives the default and no warning. The parser never throws.
 *
 * @module lib/settings
 */

/** The values of `signal`. */
export const SIGNALS = ["auto", "status", "progress"] as const
/** The values of `notifications`. */
export const NOTIFICATIONS = ["auto", "off"] as const

/** `status`: OSC 7501 only. `progress`: OSC 9;4 only. `auto`: what the terminal supports. */
export type SignalSetting = (typeof SIGNALS)[number]
/** `auto`: only where the terminal does not support OSC 7501. */
export type NotificationSetting = (typeof NOTIFICATIONS)[number]

/** The plugin settings. */
export interface TerminalSettings {
  /** Core reads it also, and does not load the plugin if it is false. */
  readonly enabled: boolean
  readonly signal: SignalSetting
  /** Show the session title and the agent name in the tab. */
  readonly title: boolean
  readonly notifications: NotificationSetting
}

/** The defaults. */
export const DEFAULT_SETTINGS: TerminalSettings = Object.freeze({
  enabled: true,
  signal: "auto",
  title: true,
  notifications: "auto",
})

/** The settings, and one warning for each bad value. */
export interface ParsedSettings {
  readonly settings: TerminalSettings
  readonly warnings: readonly string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Read the settings from the parsed config file. The warnings contain no value. */
export function parseTerminalSettings(config: unknown): ParsedSettings {
  const warnings: string[] = []
  const plugins = isRecord(config) ? config.plugins : undefined
  const own = isRecord(plugins) ? plugins.terminal : undefined
  if (own !== undefined && !isRecord(own)) {
    warnings.push("plugins.terminal must be an object. The plugin uses the defaults.")
  }
  const raw = isRecord(own) ? own : {}

  function read<T extends string | boolean>(name: string, allowed: readonly T[], fallback: T): T {
    const value = raw[name]
    if (value === undefined) return fallback
    const found = allowed.find((option) => option === value)
    if (found !== undefined) return found
    const options = allowed.map((option) => JSON.stringify(option)).join(", ")
    warnings.push(
      `plugins.terminal.${name} must be one of ${options}. The plugin uses ${JSON.stringify(fallback)}.`,
    )
    return fallback
  }

  const settings: TerminalSettings = {
    enabled: read("enabled", [true, false], DEFAULT_SETTINGS.enabled),
    signal: read("signal", SIGNALS, DEFAULT_SETTINGS.signal),
    title: read("title", [true, false], DEFAULT_SETTINGS.title),
    notifications: read("notifications", NOTIFICATIONS, DEFAULT_SETTINGS.notifications),
  }
  return { settings, warnings }
}
