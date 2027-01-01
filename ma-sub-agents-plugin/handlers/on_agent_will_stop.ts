/**
 * `agent.willStop` broadcast handler — reap the fleet before the lead exits.
 *
 * Without this, a clean lead shutdown (or a crash that still runs willStop)
 * leaves every still-running / lingering-after-ReportResult worker as an
 * orphan under launchd. Those orphans hold detached `obscura-worker`
 * children whose stdin stays open, so the workers never idle-exit.
 *
 * SIGKILL (not SIGTERM): Fetch's parent-exit hook historically swallowed
 * SIGTERM; SIGKILL always reaps the bun process and the worker follows via
 * stdin EOF.
 *
 * A worker whose work ended and that still saves a login is not killed. It ends by itself
 * (`lib/login-save.ts`). In a worker, this hook starts the marker for that.
 *
 * @module sub-agents/handlers/on_agent_will_stop
 */

import { clearProbeDepsCache } from "../lib/handler-deps.ts"
import { stopHeadlessSupervisor } from "../lib/headless-supervisor.ts"
import type { HookHandlerContext } from "../lib/host-types.ts"
import { loginSavePid, startLoginSave } from "../lib/login-save.ts"
import { signalWorker } from "../lib/old-process.ts"
import { presenceDir, removeLeadPresence } from "../lib/presence.ts"
import { resolveSessionsDir } from "../lib/runtime.ts"
import { stopAllAgents } from "../lib/service.ts"
import { SubagentStore } from "../lib/store.ts"

const handler = (_payload: unknown, ctx: HookHandlerContext): void => {
  startLoginSave(ctx.env)
  const leadSid = ctx.agent?.sessionId
  if (!leadSid) return
  const dir = resolveSessionsDir(ctx.env)
  const store = new SubagentStore(leadSid, { dir })
  stopAllAgents("lead shutting down", {
    store,
    kill: (pid, rec) => signalWorker(pid, rec.sid, "SIGKILL"),
    now: () => new Date(),
    savesLogin: (rec, pid) => loginSavePid(dir, rec.sid) === pid,
    ...(ctx.emit ? { emit: ctx.emit } : {}),
  })
  if (ctx.env.MINIMAL_AGENT_SUBAGENT_NO_PRESENCE !== "1") {
    removeLeadPresence(presenceDir(ctx.env), leadSid)
  }
  clearProbeDepsCache(leadSid)
  stopHeadlessSupervisor(leadSid)
}

export default handler
