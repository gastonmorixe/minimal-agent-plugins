/**
 * The plugin on the real hook bus, with a manual clock and a fake terminal.
 *
 * The bus is real because the order of its deliveries decides if a result is
 * lost. `contract.test.ts` checks that the manifest connects the same handlers.
 */

import { Hooks } from "@minimal-agent/core/host-kit/hooks"

import onBackgroundDidChange from "../handlers/on_background_did_change.ts"
import onCwdDidChange from "../handlers/on_cwd_did_change.ts"
import onEditorBufferChanged from "../handlers/on_editor_buffer_changed.ts"
import onEditorSubmitted from "../handlers/on_editor_submitted.ts"
import onTurnEnd from "../handlers/on_turn_end.ts"
import onWaitDidChange from "../handlers/on_wait_did_change.ts"
import onWorkDidChange from "../handlers/on_work_did_change.ts"
import type { TerminalSignals } from "../lib/host-types.ts"
import { terminalStatus } from "../lib/runtime-holder.ts"
import { DEFAULT_SETTINGS, type TerminalSettings } from "../lib/settings.ts"

import { FakeTerminal, readStatus } from "./fake-terminal.ts"
import { ManualClock } from "./manual-clock.ts"

/** A hook handler. The second value is the hook context. */
export type Handler = (payload: unknown) => unknown

/** The handlers of the manifest hooks with one payload. */
export const HANDLERS: Readonly<Record<string, Handler>> = {
  "work.didChange": onWorkDidChange,
  "wait.didChange": onWaitDidChange,
  "background.didChange": onBackgroundDidChange,
  "turn.didEnd": onTurnEnd,
  "turn.aborted": onTurnEnd,
  "editor.buffer.changed": onEditorBufferChanged,
  "editor.submitted": onEditorSubmitted,
  "cwd.didChange": onCwdDidChange,
}

/** What a test can change. */
export interface BenchOptions {
  readonly settings?: Partial<TerminalSettings>
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Replaces some handlers, to prove that a test can fail. */
  readonly handlers?: Readonly<Record<string, Handler>>
  /** Give a different host to the plugin. */
  readonly host?: (terminal: FakeTerminal) => TerminalSignals
}

/** Let the bus deliver all events that wait. */
export async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

/** One connected plugin. */
export class Bench {
  readonly clock = new ManualClock()
  readonly terminal = new FakeTerminal(() => this.clock.now())
  readonly hooks = new Hooks({ logger: (message) => this.logs.push(message) })
  readonly logs: string[] = []
  private workId = 0

  constructor(options: BenchOptions = {}) {
    for (const [channel, handler] of Object.entries({ ...HANDLERS, ...options.handlers })) {
      this.hooks.on(channel, handler, { caller: "plugin" })
    }
    terminalStatus.connect({
      terminal: options.host?.(this.terminal) ?? this.terminal,
      settings: { ...DEFAULT_SETTINGS, ...options.settings },
      env: { MINIMAL_AGENT_AGENT_NAME: "Juan", ...options.env },
      directory: "/home/user/project",
      home: "/home/user",
      clock: this.clock,
    })
  }

  /** Attach, and give the full answer of a terminal. */
  attach(probe: { name?: string; status?: string } = {}): this {
    this.terminal.attach()
    this.terminal.reply(probe)
    this.terminal.reply({ settled: true })
    return this
  }

  /** Emit events in one tick, in this order. */
  async emit(...events: [channel: string, payload: unknown][]): Promise<void> {
    for (const [channel, payload] of events) this.hooks.eventBus.emit(channel, payload)
    await flush()
  }

  async start(): Promise<void> {
    this.workId += 1
    await this.emit(["work.didChange", { sid: "s", state: "active", workId: this.workId }])
  }

  /** The turn ends and the work ends in the same tick, as in the REPL. */
  async finish(payload: unknown, channel = "turn.didEnd"): Promise<void> {
    await this.emit(
      [channel, payload],
      ["work.didChange", { sid: "s", state: "idle", workId: this.workId }],
    )
  }

  /** All status records, as `<state>: <text>`. */
  get statuses(): string[] {
    return this.terminal.payloads(7501).map(readStatus)
  }

  /** The last status record. */
  get status(): string | undefined {
    return this.statuses.at(-1)
  }

  get bars(): string[] {
    return this.terminal.payloads(9)
  }

  get titles(): string[] {
    return this.terminal.payloads(0)
  }

  /** Forget the frames until now. */
  clear(): this {
    this.terminal.frames.length = 0
    return this
  }

  close(): void {
    terminalStatus.disconnect()
    this.hooks.dispose()
  }
}
