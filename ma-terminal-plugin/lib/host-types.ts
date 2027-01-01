/**
 * Structural copies of the CLI types of `ctx.terminal`. The plugin does not
 * import from the CLI. A CLI that does not give these fields is valid: the
 * plugin then does nothing.
 *
 * The CLI sources are `src/ui/terminal/terminal-signals.ts` and
 * `src/ui/terminal/probe-types.ts`.
 *
 * @module lib/host-types
 */

import type { UiSetupContext } from "@minimal-agent/core/plugin-api/types/plugin"

/** What the host knows about the terminal. */
export interface TerminalProbe {
  /** True after the terminal answered all queries, or after the time limit. */
  settled: boolean
  /** The XTVERSION text, for example `iTerm2 3.7.11`, or null. */
  name: string | null
  /** The OSC 7501 reply payload, for example `?`, or null. */
  status: string | null
}

/** One claimed OSC code. */
export interface TerminalSlot {
  /** The payload after `ESC ] <code> ;`. False: nothing was sent or kept. */
  write(payload: string): boolean
  /** Send the reset of this code and free it. */
  release(): void
}

/** The way to send control sequences to the terminal. */
export interface TerminalSignals {
  /** Null: no permission, an unknown code, or a code of another plugin. */
  claim(code: number, opts?: { crash?: string }): TerminalSlot | null
  /** Ask for one probe. The listener can run more than one time, or never. */
  onProbe(listener: (probe: TerminalProbe) => void): () => void
}

/** The `ui.setup` context that this plugin reads. */
export type TerminalUiContext = UiSetupContext & {
  readonly terminal?: TerminalSignals
  /** The plugin logger, when the host gives one. */
  readonly log?: { warn(source: string, message: string): void }
}
