/**
 * `title.saved` handler. It starts the work and does not wait for `rex`.
 *
 * @module rex/pane-title/on_title_saved
 */

import type { EventHandlerContext } from "@minimal-agent/core/plugin-api/types/plugin"

import { paneTitle } from "./runtime.ts"

/** Show the new title of the session in the pane. */
export default function onTitleSaved(ctx: EventHandlerContext): void {
  try {
    paneTitle.titleSaved(ctx)
  } catch {
    // A pane name must never disturb the agent.
  }
}
