/**
 * Lead delivery (S6 D1): pull is the source of truth, push is only a wake.
 *
 * The supervisor tick PEEKS the urgent lead mail (`blocker`, `interrupt`) and
 * emits one short `prompt.inject` wake per new message. It marks nothing. The
 * lead turn-attachment drain ({@link createLeadDrain}) runs at each
 * user-message seam: it drains the urgent mail (this marks it, rule R0) and
 * takes the digests of the lead outbox, and puts both in the model input. So
 * mail is marked only when a model gets it, on every host (REPL, `-p`, web).
 *
 * The delivery state is durable since wave W7: `commit` writes the state file
 * of reader `lead` after the seam is in the session log (S2 4.4).
 *
 * @module sub-agents/lib/lead-delivery
 */

import { pendingDigests, takeDigests } from "./lead-outbox.ts"
import {
  commitMailboxCursor,
  drainUnreadBatch,
  type MailMessage,
  mailKey,
  peekUnreadMessages,
} from "./mailbox.ts"

/** The reader name of the lead in the mailbox. */
export const LEAD_READER = "lead"

/** The sideband mark of the lead alert and digest blocks (same as the worker mailbox block). */
export const LEAD_BLOCK_SIDEBAND = { kind: "mailbox" } as const

/** True for the mail kinds that wake the lead and that the lead drain pushes. */
export function isUrgentLeadMail(m: MailMessage): boolean {
  return m.kind === "blocker" || m.kind === "interrupt"
}

/** A text block with the sideband mark (structural mirror of core `TextBlock`). */
export interface LeadTextBlock {
  readonly type: "text"
  readonly text: string
  readonly sideband: { readonly kind: string }
}

/** The text of the lead alert block: `1. [A3 blocker (m-1)] body`, plus an overflow line. */
export function formatLeadAlert(messages: readonly MailMessage[], passedOver: number): string {
  const lines = messages
    .map((m, i) => `${i + 1}. [${m.from} ${m.kind}${m.id ? ` (${m.id})` : ""}] ${m.body}`)
    .join("\n")
  const more =
    passedOver > 0
      ? `\n${passedOver === 1 ? "1 older message was" : `${passedOver} older messages were`} not shown. Use SubAgentsMailbox read.`
      : ""
  return `Sub-agent mailbox alert:\n${lines}${more}`
}

/** The unread urgent lead mail. Changes no state. */
export function peekUrgentLeadMail(mailPath: string): MailMessage[] {
  return peekUnreadMessages(mailPath, LEAD_READER).messages.filter(isUrgentLeadMail)
}

/** True when the lead has an unread urgent message or a pending digest. Changes no state. */
export function leadItemsReady(mailPath: string, leadSid: string): boolean {
  return pendingDigests(leadSid) > 0 || peekUrgentLeadMail(mailPath).length > 0
}

/**
 * The lead drain: at a seam, drain the urgent mail (the `keep` filter runs
 * inside the drain, so a note stays unread) and take the digests. One alert
 * block and one block per digest, each with {@link LEAD_BLOCK_SIDEBAND}.
 */
export function createLeadDrain(
  mailPath: string,
  leadSid: string,
): { consumeAll: () => LeadTextBlock[]; commit: () => void } {
  return {
    consumeAll: () => {
      const out: LeadTextBlock[] = []
      try {
        const { messages, passedOver } = drainUnreadBatch(mailPath, LEAD_READER, isUrgentLeadMail)
        if (messages.length > 0) {
          out.push({
            type: "text",
            text: formatLeadAlert(messages, passedOver),
            sideband: LEAD_BLOCK_SIDEBAND,
          })
        }
      } catch {
        // best-effort: the mail stays unread for the next seam
      }
      for (const text of takeDigests(leadSid)) {
        out.push({ type: "text", text, sideband: LEAD_BLOCK_SIDEBAND })
      }
      return out
    },
    // S2 4.4: core calls this after the lead seam is in the session log, so
    // the lead state file never gets ahead of the transcript.
    commit: () => commitMailboxCursor(mailPath, LEAD_READER),
  }
}

/** Per lead: the keys of the urgent messages that already got a wake. */
const wokenKeys = new Map<string, Set<string>>()

/**
 * The urgent messages that did not get a wake yet. It records them as woken.
 * The woken set keeps only keys that are still unread, so it stays small.
 */
export function takeNewUrgent(leadSid: string, unread: readonly MailMessage[]): MailMessage[] {
  const before = wokenKeys.get(leadSid) ?? new Set<string>()
  const next = new Set<string>()
  const fresh: MailMessage[] = []
  for (const m of unread) {
    const key = mailKey(m)
    next.add(key)
    if (!before.has(key)) fresh.push(m)
  }
  if (next.size > 0) wokenKeys.set(leadSid, next)
  else wokenKeys.delete(leadSid)
  return fresh
}

/** The wake text for new urgent mail. It names the items, not the body. */
export function mailWakeText(fresh: readonly MailMessage[]): string {
  const items = fresh.map((m) => `${m.kind} from ${m.from}${m.id ? ` (${m.id})` : ""}`)
  return `Sub-agent update: ${items.join(", ")}. The text is in this turn.`
}

/** The wake text for a digest (`source` is `subagent:A3` or `subagents:wave`). */
export function digestWakeText(source: string): string {
  const id = source.startsWith("subagent:") ? source.slice("subagent:".length) : ""
  return id
    ? `Sub-agent update: ${id} finished. The digest is in this turn.`
    : "Sub-agent update: sub-agents finished. The digest is in this turn."
}

/** Test seam: forget the woken keys. */
export function resetLeadWakes(): void {
  wokenKeys.clear()
}
