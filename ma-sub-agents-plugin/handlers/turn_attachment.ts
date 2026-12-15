/**
 * Turn-attachment factory: the per-turn `<ma::agent::subagents>` fleet
 * digest producer.
 *
 * Declared in `manifest.json` under `turnAttachments`; the host loader
 * resolves this module through its runtime-discovery seam and registers
 * the default export into the host's turn-attachment registry. At boot
 * the host calls it with the live session context and threads the
 * returned producer into the agent's per-turn attachment seam.
 *
 * Types for the host envelope are re-declared locally (structural
 * typing); this module imports nothing from the host repo.
 *
 * @module sub-agents/handlers/turn_attachment
 */

import type { SidebandApi } from "@minimal-agent/core/plugin-api/types/sideband"

import { SubagentsAttachment } from "../lib/attachment.ts"
import { tuiHeartbeatActive } from "../lib/headless-supervisor.ts"
import { createLeadDrain, type LeadTextBlock } from "../lib/lead-delivery.ts"
import { createWorkerMailboxDrain, type MailboxTextBlock, mailboxPathFor } from "../lib/mailbox.ts"
import { resolveSessionsDir } from "../lib/runtime.ts"
import { ENV_ID, ENV_LEAD } from "../lib/spawn-plan.ts"

/** Local structural slice of the host's `TurnAttachmentContext`. */
interface TurnAttachmentContext {
  /** The live session id, or `null` when no session is plumbed through. */
  sessionId: string | null
  /** The session sideband API. It renders the tag. */
  sideband?: SidebandApi
}

/**
 * Build the fleet digest producer (for a lead) or the push mailbox drain (for
 * a worker).
 *
 * Inside a worker (`ENV_LEAD` + `ENV_ID` set), returns a `TurnContentDrain`
 * (`consumeAll`) so core automatically injects unread steering/handoff mailbox
 * messages between tool rounds at zero idle token cost.
 *
 * For a lead, returns one object that is the fleet producer and the lead drain
 * (S6 D1): at each seam the drain gives the urgent worker mail and the
 * completion digests to the model, on every host.
 */
export default function makeSubagentsAttachment(
  ctx: TurnAttachmentContext,
):
  | { toAttachment: () => null; consumeAll: () => MailboxTextBlock[]; commit: () => void }
  | LeadTurnContent {
  const leadSid = process.env[ENV_LEAD]?.trim()
  const workerId = process.env[ENV_ID]?.trim()
  if (leadSid && workerId) {
    const path = mailboxPathFor(resolveSessionsDir(process.env), leadSid)
    const drain = createWorkerMailboxDrain(path, workerId)
    return {
      toAttachment: () => null,
      consumeAll: drain.consumeAll,
      commit: drain.commit,
    }
  }
  const fleet = new SubagentsAttachment(ctx.sessionId, {}, Date.now, ctx.sideband)
  const sid = ctx.sessionId?.trim()
  if (!sid) return { toAttachment: () => fleet.toAttachment(), consumeAll: () => [] }
  // A lead: one object that is the fleet producer and the lead drain (S6 D1
  // step 3). Core wires it into both lists. `commit` writes the state file of
  // reader `lead` after the seam is in the session log (S2 4.4).
  // In the TUI the heartbeat delivers by inject (saved, in scrollback), so the
  // drain gives nothing there. A loop-seam block is not saved (finding F4).
  const drain = createLeadDrain(mailboxPathFor(resolveSessionsDir(process.env), sid), sid)
  return {
    toAttachment: () => fleet.toAttachment(),
    consumeAll: () => (tuiHeartbeatActive(sid) ? [] : drain.consumeAll()),
    commit: drain.commit,
  }
}

/** The lead shape: the fleet producer and the lead drain in one object. */
export interface LeadTurnContent {
  readonly toAttachment: () => ReturnType<SubagentsAttachment["toAttachment"]>
  readonly consumeAll: () => LeadTextBlock[]
  readonly commit?: () => void
}
