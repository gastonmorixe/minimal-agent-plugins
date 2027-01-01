/**
 * The rules of the progress bar (SPEC 7.1): when it is permitted, and when it
 * repeats.
 *
 * @module lib/bar
 */

import type { SignalSetting } from "./settings.ts"
import type { StatusState } from "./types.ts"

/** The time between two sends. Some terminals hide a bar after 15 s. */
export const BAR_REPEAT_MS = 5_000

/** `alternate`: each repeat must have a different value, for tmux. */
export type BarMode = "off" | "plain" | "alternate"

/** What the host knows about the terminal. */
export interface BarProbe {
  /** The terminal answered, or the time limit is over. */
  readonly settled: boolean
  /** The XTVERSION text, or null. */
  readonly name: string | null
  /** The OSC 7501 reply, or null. */
  readonly status: string | null
}

/** Terminals that show OSC 9;4 as a bar. WezTerm shows it as a notification. */
const BAR_TERMINALS = ["ghostty", "iTerm2", "kitty", "xterm.js"]

/** Find the bar mode. The first rule that matches wins. */
export function barMode(signal: SignalSetting, probe: BarProbe, windowsTerminal: boolean): BarMode {
  if (signal === "status") return "off"
  const tmux = probe.name?.startsWith("tmux") === true
  if (signal === "progress") return tmux ? "alternate" : "plain"
  if (!probe.settled) return "off"
  if (tmux) return "alternate"
  if (probe.status !== null) return "off"
  const { name } = probe
  if (name === null || name === "") return windowsTerminal ? "plain" : "off"
  return BAR_TERMINALS.some((known) => name.startsWith(known)) ? "plain" : "off"
}

/**
 * True if the environment is that of Windows Terminal. tmux and SSH can carry
 * the variable into a different terminal, so they make it false.
 */
export function isWindowsTerminal(env: Readonly<Record<string, string | undefined>>): boolean {
  return Boolean(env.WT_SESSION) && !env.TMUX && !env.SSH_CONNECTION
}

/** True while the bar must repeat. It depends only on the state. */
export function barRepeats(state: StatusState): boolean {
  return state === "working" || state === "blocked"
}
