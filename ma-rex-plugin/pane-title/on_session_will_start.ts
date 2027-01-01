/**
 * `session.willStart` handler. It starts the work and returns nothing at once,
 * so the session does not wait for `rex`.
 *
 * @module rex/pane-title/on_session_will_start
 */

import type { HookHandlerContext } from "@minimal-agent/core/plugin-api/types/plugin"

import { paneTitle } from "./runtime.ts"

/** Show the saved title of the session in the pane. */
export default function onSessionWillStart(payload: unknown, ctx: HookHandlerContext): void {
  try {
    paneTitle.sessionStarted(payload, ctx)
  } catch {
    // A pane name must never disturb the agent.
  }
}
