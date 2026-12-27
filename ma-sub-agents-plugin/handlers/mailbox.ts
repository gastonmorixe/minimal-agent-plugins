/**
 * `Mailbox` — opt-in sibling coordination over a shared durable board. A worker
 * `post`s a short message to a specific sibling (`to`) or broadcasts (`to:"*"`),
 * and `read`s messages addressed to it or broadcast. Identity comes from the
 * spawn env (a worker is its handle, e.g. "A2"; the lead is "lead").
 *
 * A worker gets new mail by a push between tool rounds. The lead gets only
 * blocker and interrupt by a push. Bounded; use only when coordinating.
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
  mailKey,
  makeMailId,
  markShown,
  parseSince,
  postMessage,
  RESUMED_KIND,
  readMailbox,
  resolveRecipient,
  unreadMailKeys,
  visibleTo,
} from "../lib/mailbox.ts"
import { formatPeersReport } from "../lib/peers.ts"
import { resolveSessionsDir } from "../lib/runtime.ts"
import { resumeAgent } from "../lib/service.ts"
import { ENV_ID, ENV_LEAD } from "../lib/spawn-plan.ts"
import { ANSI, color, GLYPHS } from "../lib/style.ts"
import { isActive } from "../lib/types.ts"

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined
}

/** The S3 M5 flag of one `read` line. */
type ReadFlag = "sent" | "new" | ""

function fmt(m: MailMessage, flag: ReadFlag): string {
  const ts = m.ts.length >= 19 ? m.ts.slice(11, 19) : ""
  const arrow = m.to === "*" ? "→ all" : `→ ${m.to}`
  const tail = flag ? `  (${flag})` : ""
  return `${ts}  ${m.id ?? "-"}  ${m.from} ${arrow} [${m.kind}] ${m.body}${tail}`
}

/** The statuses of a record that still consumes resources, in the M9 sense. */
const ACTIVE_STATUSES: ReadonlySet<string> = new Set(["queued", "running"])

/** The most ids that a `*` reply lists before `and N more` (S3 M3). */
const STAR_ID_LIMIT = 10

/** `A4, A7`, then `and N more` past the limit (S3 M3). */
function idList(ids: readonly string[]): string {
  const shown = ids.slice(0, STAR_ID_LIMIT)
  const rest = ids.length - shown.length
  return rest > 0 ? `${shown.join(", ")} and ${rest} more` : shown.join(", ")
}

/** When a running worker sees the post (S3 M3). */
const RUNNING_WHEN = "when its current tool step ends"

/**
 * The S3 M3 post replies. Each says what the tool did and when the target can
 * see it. Never "delivered" and never "queued" (that is a worker status). Pure.
 */
function postReply(
  me: string,
  to: string,
  kind: string,
  target: string | undefined,
  active: readonly string[],
): { readonly content: string; readonly isError: boolean } {
  if (to === "*") {
    if (me === "lead") {
      if (active.length === 0) {
        return {
          content: "Mailbox post: no sub-agent runs now, so nothing was posted.",
          isError: true,
        }
      }
      const n = active.length
      const one = n === 1
      return {
        content: `Posted to the ${n} sub-agent${one ? "" : "s"} that run${one ? "s" : ""} now: ${idList(active)}. ${one ? "It gets" : "Each gets"} it when its current tool step ends.`,
        isError: false,
      }
    }
    if (active.length === 0) {
      return {
        content: "Posted. No other sub-agent runs now. The lead sees it only when it calls read.",
        isError: false,
      }
    }
    const n = active.length
    const one = n === 1
    return {
      content: `Posted to the ${n} other sub-agent${one ? "" : "s"} that run${one ? "s" : ""} now: ${idList(active)}. The lead sees it only when it calls read.`,
      isError: false,
    }
  }
  if (to === "lead") {
    const urgent = kind === "blocker" || kind === "interrupt"
    return {
      content: urgent
        ? "Posted to the lead. A blocker starts a lead turn."
        : "Posted to the lead. The lead sees a note only when it calls read. Put your findings in SubAgentsReportResult. Use kind blocker only when you cannot continue without the lead.",
      isError: false,
    }
  }
  if (target === undefined) {
    // The record is gone. The post is written; no time claim is possible.
    return { content: `Posted to ${to}.`, isError: false }
  }
  if (me === "lead") {
    if (ACTIVE_STATUSES.has(target)) {
      const when = target === "running" ? RUNNING_WHEN : "when it starts"
      if (kind === "continue") {
        return {
          content: `${to} still runs, so continue did not start it again. Posted to ${to}. ${to} gets it ${when}.`,
          isError: false,
        }
      }
      return { content: `Posted to ${to}. ${to} gets it ${when}.`, isError: false }
    }
    return {
      content: `Posted to ${to}, but ${to} is ${target}. ${to} gets it only if you start it again with kind continue.`,
      isError: false,
    }
  }
  const when = target === "running" ? RUNNING_WHEN : "when it starts"
  return { content: `Posted to ${to}. ${to} gets it ${when}.`, isError: false }
}

function readHeader(me: string, shown: number, total: number, fresh: number, sent: number): string {
  const count = total > shown ? `newest ${shown} of ${total}` : `${shown}`
  return `Messages for ${me} (${count}, ${fresh} new, ${sent} sent by you).`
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

  if (action === "peers") {
    const store = storeFromCtx(ctx)
    const records = store ? store.all() : []
    const myDepth = me === "lead" ? undefined : records.find((r) => r.id === me)?.depth
    const { count, content } = formatPeersReport(records, me, myDepth)
    return {
      kind: "tool_result",
      content,
      displayHeader: `${headerIcon} ${color(true, ANSI.BOLD, me)} ${color(true, ANSI.DIM, GLYPHS.bullet)} ${color(true, ANSI.LGRAY, `peers (${count})`)}`,
    }
  }

  if (action === "post") {
    const body = str(input.body)
    if (!body)
      return { kind: "tool_result", content: "Mailbox post: `body` is required.", is_error: true }
    // S3 M9 step 1: the `to` text says it is necessary for `post`, so a post
    // with no `to` is an error and nothing is posted.
    const rawTo = str(input.to)
    if (rawTo === undefined) {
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
    let recipients: { id: string; status: string }[] = []
    try {
      recipients = (storeFromCtx(ctx)?.all() ?? []).map((r) => ({
        id: r.id,
        status: r.status.kind,
      }))
    } catch {
      // A fleet file that does not read is the same as no fleet file (M9 step 5).
    }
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
          content: `Started ${resumed.value.id} again (${resumed.value.type}, sid ${resumed.value.sid}). Your message is its next task. Its result comes between turns when it stops.`,
          displayHeader: `${headerIcon} ${color(true, ANSI.BOLD, me)} ${color(true, ANSI.DIM, GLYPHS.bullet)} ${color(true, ANSI.LGRAY, `resume → ${to}`)}`,
          display: body,
        }
      }
    }
    // S3 M3: the reply states what the tool did and when the target can see it.
    // A `*` reply names only the sub-agents that run now (S3 M10, S2 T13). The
    // reply is built before the write, because a lead broadcast with no running
    // sub-agent is an error and posts nothing.
    const targetRec = to === "*" ? null : storeFromCtx(ctx)?.get(to)
    const activeOthers = recipients
      .filter((r) => r.id !== me && ACTIVE_STATUSES.has(r.status))
      .map((r) => r.id)
    const reply = postReply(me, to, kind, targetRec?.status.kind, activeOthers)
    if (reply.isError) return { kind: "tool_result", content: reply.content, is_error: true }
    const msg: MailMessage = {
      id: makeMailId(),
      ts: new Date().toISOString(),
      from: me,
      to,
      kind,
      body,
    }
    postMessage(path, msg)
    return {
      kind: "tool_result",
      content: reply.content,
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
  const visible = visibleTo(readMailbox(path), me, sinceMs)
  const mine = visible.slice(-30)
  if (mine.length === 0) {
    return {
      kind: "tool_result",
      content: since ? `No messages for ${me} after ${since}.` : `No messages for ${me}.`,
      displayHeader: `${headerIcon} ${color(true, ANSI.BOLD, me)} ${color(true, ANSI.DIM, GLYPHS.bullet)} ${color(true, ANSI.LGRAY, "read (0, 0 new)")}`,
    }
  }
  // S3 M5: flags come from the delivery state BEFORE this read marks (M1).
  const unread = unreadMailKeys(path, me)
  const flagOf = (m: MailMessage): ReadFlag =>
    m.from === me ? "sent" : unread.has(mailKey(m)) ? "new" : ""
  const flags = mine.map(flagOf)
  const fresh = flags.filter((f) => f === "new").length
  const sent = flags.filter((f) => f === "sent").length
  const lines = mine.map((m, i) => fmt(m, flags[i] ?? ""))
  // S3 M1: `read` shows its incoming lines to a model, so it marks them.
  // `markShown` covers only the 1 MiB window from `offset` (spec 25, E11).
  markShown(
    path,
    me,
    mine.filter((m) => m.from !== me),
  )
  return {
    kind: "tool_result",
    content: `${readHeader(me, mine.length, visible.length, fresh, sent)}\n${lines.join("\n")}`,
    displayHeader: `${headerIcon} ${color(true, ANSI.BOLD, me)} ${color(true, ANSI.DIM, GLYPHS.bullet)} ${color(true, ANSI.LGRAY, `read (${mine.length}, ${fresh} new)`)}`,
    display: lines.map((l) => color(true, ANSI.DGRAY, l)).join("\n"),
  }
}
