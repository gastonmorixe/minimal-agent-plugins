/**
 * `CronDelete` tool — cancel a scheduled task by id.
 *
 * @module schedule/handlers/cron_delete
 */

import type { TUIContext, TUIResult } from "../lib/host-types.ts"
import { cronStoreForSession, scheduleIdentity } from "../lib/store.ts"

/**
 * Tool handler for `CronDelete`: cancels one scheduled task by its
 * case-insensitive id and confirms with the count of tasks that remain (or
 * reports the miss).
 */
export default async function cronDelete(ctx: TUIContext): Promise<TUIResult> {
  if (ctx.env.MINIMAL_AGENT_DISABLE_CRON === "1") {
    return { kind: "tool_result", content: "Scheduling is disabled.", is_error: true }
  }
  const sid = ctx.agent?.sessionId
  if (!sid) {
    return { kind: "tool_result", content: "No active session id.", is_error: true }
  }
  const input = ctx.trigger.type === "tool" ? ctx.trigger.input : {}
  const id = String(input.id ?? "").trim()
  if (!id) {
    return { kind: "tool_result", content: "`id` is required.", is_error: true }
  }

  const store = cronStoreForSession(sid, ctx.env)
  const entry = store.get(id)
  if (!entry || !store.delete(entry.id)) {
    return {
      kind: "tool_result",
      content: `No scheduled task with id "${id}". Use ScheduleCronList to see current ids.`,
      is_error: true,
    }
  }
  if (entry.recurs) ctx.cancelSchedulePrompt?.(scheduleIdentity(entry))
  const remaining = store.count()
  return {
    kind: "tool_result",
    content: `Canceled scheduled task ${entry.id}. ${remaining} scheduled task${remaining === 1 ? "" : "s"} remain${remaining === 1 ? "s" : ""}.`,
    display: `✓ canceled ${entry.id} (${entry.prompt.replace(/\s+/g, " ").trim().slice(0, 60)})`,
    displayHeader: entry.id,
  }
}
