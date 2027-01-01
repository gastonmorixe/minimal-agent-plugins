/**
 * `StopAgent` — cancel a running worker (signal its pid, mark it stopped).
 *
 * @module sub-agents/handlers/stop_agent
 */

import { sessionsDirFromCtx, storeFromCtx } from "../lib/handler-deps.ts"
import type { ToolAvailability, TUIContext, TUIResult } from "../lib/host-types.ts"
import { loginSavePid } from "../lib/login-save.ts"
import { signalWorker, waitForOldProcess } from "../lib/old-process.ts"
import { renderStopDisplay } from "../lib/render.ts"
import { stopAgent } from "../lib/service.ts"
import { ENV_RESULT_PATH } from "../lib/spawn.ts"
import { isActive } from "../lib/types.ts"
import { parseIdArg } from "../lib/validate.ts"

/** Lead-only tool: hide from leaf sub-agents. */
export const available: ToolAvailability = (ctx) => !ctx.env[ENV_RESULT_PATH]?.trim()

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined
}

/**
 * Tool handler for `StopAgent`: signals the worker's process group, marks the
 * handle stopped with the optional reason, and reports the outcome.
 */
export default async function stop(ctx: TUIContext): Promise<TUIResult> {
  if (ctx.trigger.type !== "tool") {
    return { kind: "tool_result", content: "StopAgent: unexpected trigger", is_error: true }
  }
  const id = parseIdArg(ctx.trigger.input)
  if (!id)
    return { kind: "tool_result", content: "StopAgent: an `id` is required.", is_error: true }
  const reason = str(ctx.trigger.input.reason)

  const store = storeFromCtx(ctx)
  if (!store)
    return { kind: "tool_result", content: "StopAgent: no session id available.", is_error: true }

  // The end of a lead clears `lastPid`, but a worker that still saves a login lives.
  const rec = store.get(id)
  const savingPid =
    rec && !isActive(rec.status) && rec.lastPid === undefined
      ? loginSavePid(sessionsDirFromCtx(ctx), rec.sid)
      : undefined

  const emit = (ctx as { emit?: (channel: string, payload?: unknown) => void }).emit
  let unknownPid: number | undefined
  const r = stopAgent(id, reason, {
    store,
    // SIGKILL so Fetch's (or any other) SIGTERM swallower cannot leave a
    // zombie bun + obscura-worker behind. Pipes close → worker exits.
    kill: (pid, target) => {
      const result = signalWorker(pid, target.sid, "SIGKILL")
      if (result === "unknown") unknownPid = pid
      return result
    },
    now: () => new Date(),
    ...(emit ? { emit } : {}),
  })
  if (!r.ok) return { kind: "tool_result", content: r.error, is_error: true }
  if (unknownPid !== undefined) {
    const content = `Process ${unknownPid} of ${r.value.id} was not killed: it could not be identified.`
    return { kind: "tool_result", content, is_error: true }
  }
  if (savingPid !== undefined) {
    const end = await waitForOldProcess(savingPid, r.value.sid, { limitMs: 0 })
    if (end !== "ended") {
      const content = `${r.value.id} still saves a login. It ends by itself in 30 s at most.`
      return { kind: "tool_result", content, is_error: true }
    }
  }

  const disp = renderStopDisplay(r.value, true)
  return {
    kind: "tool_result",
    content: `Stopped sub-agent ${r.value.id}${reason ? ` (${reason})` : ""}.`,
    displayHeader: disp.header,
    displayFooter: disp.footer,
  }
}
