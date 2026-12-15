/**
 * `Mailbox` — opt-in sibling coordination over a shared durable board. A worker
 * `post`s a short message to a specific sibling (`to`) or broadcasts (`to:"*"`),
 * and `read`s messages addressed to it or broadcast. Identity comes from the
 * spawn env (a worker is its handle, e.g. "A2"; the lead is "lead").
 *
 * Pull-based by design: this is why it works across processes where a push
 * channel would not. Bounded; use only when coordinating.
 *
 * @module sub-agents/handlers/mailbox
 */

import { serviceDepsFromCtx, storeFromCtx } from "../lib/handler-deps.ts"
import type { TUIContext, TUIResult } from "../lib/host-types.ts"
import {
  CONTINUE_KINDS,
  DEFAULT_MAIL_KIND,
  MAIL_KINDS,
  type MailMessage,
  makeMailId,
  parseSince,
  postMessage,
  RESUMED_KIND,
  readMailbox,
  resolveRecipient,
  visibleTo,
} from "../lib/mailbox.ts"
import { resolveSessionsDir } from "../lib/runtime.ts"
import { resumeAgent } from "../lib/service.ts"
import { ENV_ID, ENV_LEAD } from "../lib/spawn-plan.ts"
import { ANSI, color, GLYPHS } from "../lib/style.ts"
import { isActive } from "../lib/types.ts"

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined
}

function fmt(m: MailMessage): string {
  const ts = m.ts.length >= 19 ? m.ts.slice(11, 19) : ""
  const arrow = m.to === "*" ? "→ all" : `→ ${m.to}`
  return `${ts}  ${m.from} ${arrow} [${m.kind}] ${m.body}`
}

/**
 * Tool handler for `Mailbox`: posts a message to a sibling worker (or
 * broadcast) or reads the caller's addressed + broadcast messages from the
 * shared board.
 */
export default async function mailbox(ctx: TUIContext): Promise<TUIResult> {
  if (ctx.trigger.type !== "tool") {
    return { kind: "tool_result", content: "Mailbox: unexpected trigger", is_error: true }
  }
  const input = ctx.trigger.input
  const me = str(ctx.env[ENV_ID]) ?? "lead"
  const leadSid = str(ctx.env[ENV_LEAD]) ?? ctx.agent?.sessionId
  if (!leadSid) {
    return { kind: "tool_result", content: "Mailbox: no lead session available.", is_error: true }
  }
  const path = `${resolveSessionsDir(ctx.env)}/${leadSid}.mailbox.jsonl`
  const action = str(input.action) ?? "read"
  const headerIcon = color(true, ANSI.SKY, "✉")

  if (action === "post") {
    const body = str(input.body)
    if (!body)
      return { kind: "tool_result", content: "Mailbox post: `body` is required.", is_error: true }
    const rawTo = str(input.to)
    if (!rawTo) {
      return {
        kind: "tool_result",
        content:
          "Mailbox post: to is necessary. Use lead, * or a sub-agent id. Nothing was posted.",
        is_error: true,
      }
    }
    const kind = str(input.kind) ?? DEFAULT_MAIL_KIND
    if (kind.toLowerCase() === RESUMED_KIND) {
      return {
        kind: "tool_result",
        content: `Mailbox post: kind ${RESUMED_KIND} is reserved. Use ${MAIL_KINDS.join(", ").replace(/, (\w+)$/, " or $1")}. Nothing was posted.`,
        is_error: true,
      }
    }
    // S3 M9: check the recipient before any write. With no fleet file yet, the
    // store is empty and only `lead` and `*` are valid.
    const recipients = (storeFromCtx(ctx)?.all() ?? []).map((r) => ({
      id: r.id,
      status: r.status.kind,
    }))
    const checked = resolveRecipient(rawTo, me, recipients)
    if (!checked.ok) return { kind: "tool_result", content: checked.error, is_error: true }
    const to = checked.to
    // Lead-initiated resume of a terminal worker: continue its existing session
    // in place (--resume-same-sid <childSid>) with the follow-up message
    // instead of cold-spawning.
    if (me === "lead" && CONTINUE_KINDS.has(kind) && to !== "*") {
      const store = storeFromCtx(ctx)
      const target = store?.get(to)
      if (target && !isActive(target.status)) {
        const deps = serviceDepsFromCtx(ctx)
        if (!deps) {
          return {
            kind: "tool_result",
            content: "Mailbox resume: no lead session available.",
            is_error: true,
          }
        }
        const resumed = await resumeAgent(to, body, deps)
        if (!resumed.ok) return { kind: "tool_result", content: resumed.error, is_error: true }
        // Audit record of the continue (S1 F11). Best effort: the worker already runs.
        try {
          postMessage(path, {
            id: makeMailId(),
            ts: new Date().toISOString(),
            from: me,
            to,
            kind: RESUMED_KIND,
            body,
          })
        } catch {
          // ignore: an audit line must not fail a resume that started
        }
        return {
          kind: "tool_result",
          content: `Resumed ${resumed.value.id} (${resumed.value.type}, sid ${resumed.value.sid}) with follow-up message.`,
          displayHeader: `${headerIcon} ${color(true, ANSI.BOLD, me)} ${color(true, ANSI.DIM, GLYPHS.bullet)} ${color(true, ANSI.LGRAY, `resume → ${to}`)}`,
          display: body,
        }
      }
    }
    const msg: MailMessage = {
      id: makeMailId(),
      ts: new Date().toISOString(),
      from: me,
      to,
      kind,
      body,
    }
    postMessage(path, msg)
    const targetRec = me === "lead" && to !== "*" ? storeFromCtx(ctx)?.get(to) : null
    const deliveryNote =
      targetRec && isActive(targetRec.status)
        ? " Delivered automatically on its next tool round."
        : ""
    return {
      kind: "tool_result",
      content: `Posted to ${to === "*" ? "all sub-agents" : to} as ${me}.${deliveryNote}`,
      displayHeader: `${headerIcon} ${color(true, ANSI.BOLD, me)} ${color(true, ANSI.DIM, GLYPHS.bullet)} ${color(true, ANSI.LGRAY, `post → ${to}`)} ${color(true, ANSI.DIM, `[${kind}]`)}`,
      display: body,
    }
  }

  // read
  const since = str(input.since)
  const sinceMs = since === undefined ? undefined : parseSince(since)
  if (since !== undefined && sinceMs === undefined) {
    return {
      kind: "tool_result",
      content: `Mailbox read: since must be a full ISO time with a zone, for example 2026-12-15T11:58:45.000Z. Got "${since}".`,
      is_error: true,
    }
  }
  const mine = visibleTo(readMailbox(path), me, sinceMs).slice(-30)
  const content =
    mine.length === 0
      ? `No messages${since ? " since the cursor" : ""} for ${me}.`
      : `Messages for ${me}:\n${mine.map(fmt).join("\n")}`
  return {
    kind: "tool_result",
    content,
    displayHeader: `${headerIcon} ${color(true, ANSI.BOLD, me)} ${color(true, ANSI.DIM, GLYPHS.bullet)} ${color(true, ANSI.LGRAY, `read (${mine.length})`)}`,
    display:
      mine.length > 0 ? mine.map((m) => color(true, ANSI.DGRAY, fmt(m))).join("\n") : undefined,
  }
}
