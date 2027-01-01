/**
 * Terminal setup of the terminal plugin. Only the REPL runs it. It reads the
 * settings and connects the handlers to `ctx.terminal`. With a CLI that does
 * not give `ctx.terminal`, it does nothing.
 *
 * @module ui/setup
 */

import { homedir } from "node:os"

import type { TerminalUiContext } from "../lib/host-types.ts"
import { terminalStatus } from "../lib/runtime-holder.ts"
import { loadTerminalSettings } from "../lib/settings-file.ts"

/** The current directory, or nothing if it was removed. */
function startDirectory(): string {
  try {
    return process.cwd()
  } catch {
    return ""
  }
}

/** Connect the plugin to the terminal. */
export default function setup(ctx: TerminalUiContext): void {
  const { terminal } = ctx
  if (!terminal) return
  // `enabled` is not read here: core uses it to decide if the plugin loads.
  const { settings, warnings } = loadTerminalSettings()
  for (const warning of warnings) ctx.log?.warn("settings", warning)
  terminalStatus.connect({
    terminal,
    settings,
    env: process.env,
    directory: startDirectory(),
    home: homedir(),
  })
}
