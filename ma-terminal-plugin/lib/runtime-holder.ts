/**
 * The one runtime of this process.
 *
 * `ui.setup` connects it, and the handlers use it. They are separate modules,
 * and this module is the only thing that they share. Before the connection,
 * and in a host with no `ctx.terminal`, each handler does nothing.
 *
 * @module lib/runtime-holder
 */

import { type RuntimeDeps, TerminalRuntime } from "./runtime.ts"
import type { MachineEvent } from "./types.ts"

/** Holds the runtime. No method throws. */
export class RuntimeHolder {
  private runtime: TerminalRuntime | null = null

  /** Connect the plugin to a terminal. An old connection ends first. */
  connect(deps: RuntimeDeps): void {
    this.disconnect()
    this.runtime = new TerminalRuntime(deps)
  }

  /** Stop the timers and free the codes. Safe to call again. */
  disconnect(): void {
    this.use((runtime) => runtime.dispose())
    this.runtime = null
  }

  /** Apply one event at once. */
  send(event: MachineEvent): void {
    this.use((runtime) => runtime.send(event))
  }

  /** Call the runtime, if there is one. An error must never reach the agent. */
  use(call: (runtime: TerminalRuntime) => void): void {
    if (this.runtime === null) return
    try {
      call(this.runtime)
    } catch {
      // The status is then old. That is better than an error in a turn.
    }
  }
}

/** The holder that `ui.setup` and the handlers share. */
export const terminalStatus = new RuntimeHolder()
