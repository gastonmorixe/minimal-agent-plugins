/**
 * `session.willStart`: shows the saved title. A session that continues sends
 * no `title.saved`.
 *
 * @module handlers/on_session_will_start
 */

import type { HookHandlerContext } from "@minimal-agent/core/plugin-api/types/plugin"

import { fieldsOf } from "../lib/payload.ts"
import { terminalStatus } from "../lib/runtime-holder.ts"

/** A compaction keeps the session and its title, so it changes nothing. */
export default function onSessionWillStart(
  payload: unknown,
  ctx: Pick<HookHandlerContext, "host">,
): void {
  const { source, sid } = fieldsOf(payload)
  if (source === "compact" || typeof sid !== "string") return
  terminalStatus.use((runtime) => runtime.startSession(sid, savedTitle(sid, ctx)))
}

function savedTitle(sid: string, ctx: Pick<HookHandlerContext, "host">): string | null {
  try {
    return ctx.host?.sessions?.title(sid) ?? null
  } catch {
    return null
  }
}
