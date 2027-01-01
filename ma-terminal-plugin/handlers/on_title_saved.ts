/**
 * `title.saved`: a plugin saved a session title.
 *
 * @module handlers/on_title_saved
 */

import type { EventHandlerContext } from "@minimal-agent/core/plugin-api/types/plugin"

import { fieldsOf } from "../lib/payload.ts"
import { terminalStatus } from "../lib/runtime-holder.ts"

/** Show the new title, if it is the title of this session. */
export default function onTitleSaved(ctx: Pick<EventHandlerContext, "payload" | "agent">): void {
  const { sid, title } = fieldsOf(ctx.payload)
  if (typeof sid !== "string" || typeof title !== "string") return
  terminalStatus.use((runtime) => runtime.saveTitle(sid, title, ctx.agent?.sessionId))
}
