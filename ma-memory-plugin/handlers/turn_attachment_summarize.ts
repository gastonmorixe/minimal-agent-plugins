/**
 * Turn-attachment factory: the one-shot `memory-summarize` request of
 * strategy A (`inline-turn`, SPEC 5.2 step 5).
 *
 * The producer gives the attachment only on the inject turn: the session
 * has a pending inline request, the `turn.willStart` hook saw the source
 * `memory-summary`, and the attachment did not go out yet. The body is the
 * instruction (`prompts/summarize-inline.tmpl.md`) and then the raw
 * `memory.md` text of the request. A user turn queued before the inject
 * gets nothing. The job does not arm a request for a `memory.md` above
 * `INLINE_MAX_CHARS` characters, and the instruction uses the same value
 * as the max length of the summary (template var `maxChars`).
 *
 * @module memory/handlers/turn_attachment_summarize
 */

import type { SidebandApi } from "@minimal-agent/core/plugin-api/types/sideband"

import { INLINE_MAX_CHARS, noteSession, takeInlineDelivery } from "../lib/inline-turn.ts"
import type { AttachmentTextBlock } from "../lib/save-echo.ts"

/** Template of the instruction. */
const TEMPLATE = "summarize-inline.tmpl.md"

/** Local structural slice of the host's `TurnAttachmentContext`. */
interface TurnAttachmentContext {
  /** The live session id, or `null` when no session is plumbed through. */
  sessionId: string | null
  /** The session sideband API. It renders the tag. */
  sideband?: Pick<SidebandApi, "render">
}

/** The producer of the `memory-summarize` attachment. */
export interface SummarizeAttachment {
  toAttachment(): AttachmentTextBlock | null
}

/** Build the producer for this session. */
export default function makeSummarizeAttachment(ctx: TurnAttachmentContext): SummarizeAttachment {
  return {
    toAttachment(): AttachmentTextBlock | null {
      const sid = ctx.sessionId
      if (!sid) return null
      noteSession(sid)
      const sb = ctx.sideband
      if (!sb) return null
      const p = takeInlineDelivery(sid)
      if (!p) return null
      try {
        const framing = p.scope === "global" ? "framing.global.md" : "framing.project.md"
        const head = p.render(TEMPLATE, {
          scopeFraming: p.render(framing),
          maxChars: INLINE_MAX_CHARS,
        })
        const text = sb.render("memory-summarize", { body: `${head}\n${p.sourceText}` })
        return text === "" ? null : { type: "text", text }
      } catch {
        // No attachment: the turn end then fails the request.
        return null
      }
    },
  }
}
