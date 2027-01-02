/**
 * Plain description text for each core {@link TurnNotice}. The plugin owns
 * this text. `notices.test.ts` pins every string, so a change here is a
 * visible diff. The exhaustive `switch` makes a new kind a compile error.
 *
 * @module notice-text
 */

import type { NoticeTarget, SummaryCutFacts, TurnNotice } from "@minimal-agent/core/sdk/turn-notice"

/** One value of the target that a switch changed. */
export interface TargetChangeText {
  /** `credential`, `provider`, `model` or `effort`. */
  readonly label: string
  /** The new value, as text. */
  readonly to: string
  /** The value before, as text. */
  readonly from: string
}

/** What the text says for a value that is not set. */
const UNSET: Readonly<Record<string, string>> = {
  credential: "the provider default",
  provider: "none",
  effort: "the model default",
}

/**
 * The values that a target switch changed, in the order of the chain:
 * credential, provider, model, effort. Empty when the notice has no targets
 * (an automatic model adoption, or a core that does not send them).
 */
export function targetChanges(notice: {
  readonly fromTarget?: NoticeTarget
  readonly toTarget?: NoticeTarget
}): TargetChangeText[] {
  const { fromTarget: from, toTarget: to } = notice
  if (!from || !to) return []
  const rows: [string, string | undefined, string | undefined][] = [
    ["credential", from.credentialName, to.credentialName],
    ["provider", from.providerId, to.providerId],
    ["model", from.model, to.model],
    ["effort", from.effort, to.effort],
  ]
  const text = (label: string, value: string | undefined): string =>
    value === undefined ? (UNSET[label] ?? "none") : `"${value}"`
  return rows
    .filter(([, a, b]) => a !== b)
    .map(([label, a, b]) => ({ label, from: text(label, a), to: text(label, b) }))
}

/** Where the older messages are after a compaction. */
function transcriptText({
  transcriptSaved,
  sessionId,
}: Pick<SummaryCutFacts, "transcriptSaved" | "sessionId">): string {
  if (!transcriptSaved) {
    return "This session has no session file, so the older messages are not saved."
  }
  const file = sessionId === undefined ? "the session file" : `the session file ${sessionId}.jsonl`
  return `The full transcript is in ${file}.`
}

/** The messages and characters that a summary does not have, as words. */
function summaryLossText(omittedMessages: number, missingChars: number): string {
  const parts: string[] = []
  if (omittedMessages > 0) {
    parts.push(`${omittedMessages} older message${omittedMessages === 1 ? "" : "s"}`)
  }
  if (missingChars > 0) {
    const where = omittedMessages > 0 ? "another" : "a"
    parts.push(
      `${missingChars} character${missingChars === 1 ? "" : "s"} from the middle of ${where} message`,
    )
  }
  return parts.join(" and ")
}

/** One-line, style-free description of a notice, for the ACP `description` field. */
export function noticeDescription(notice: TurnNotice): string {
  switch (notice.kind) {
    case "refusal":
    case "content_filter": {
      const label = notice.kind === "refusal" ? "refusal" : "content filter"
      const category = notice.category ? ` (${notice.category})` : ""
      const message = notice.message ? ` \u2014 ${notice.message}` : ""
      return `[${label}] The provider's safety layer ended the response${category}${message}. The reply above (if any) is incomplete; rephrasing the request usually gets past a false positive.`
    }
    case "output_budget_reduced":
      return `[max_tokens] Shared context reduced the output limit from ${notice.modelMax} to ${notice.maxTokens} tokens.`
    case "max_tokens_tool_rejected": {
      const limit = notice.maxTokens === undefined ? "" : ` (${notice.maxTokens} tokens)`
      return `[max_tokens] Response hit the output limit${limit}. Tool input may be truncated. No tools ran.`
    }
    case "max_tokens_salvaged":
      return "[max_tokens] Response hit the max_tokens ceiling mid tool-call; salvaged the in-flight call and continuing."
    case "max_tokens_continuing":
      return `[max_tokens] Response hit the max_tokens ceiling; auto-continuing (${notice.attempt}/${notice.cap}).`
    case "max_tokens_capped":
      return `[max_tokens] Response hit the max_tokens ceiling ${notice.cap} times in a row; stopping. Consider narrowing the request or raising max_tokens.`
    case "stream_interrupted_salvaged": {
      const n = notice.completedToolCalls
      return `[stream] Provider closed the response without a terminal event after ${n} complete tool call${n === 1 ? "" : "s"}; salvaged closed tools, discarded partials, and continuing from local state. Do not repeat those tool calls.`
    }
    case "stream_interrupted_continuing":
      return `[stream] Provider closed the response without a terminal event mid-output; auto-continuing from local state (${notice.attempt}/${notice.cap}).`
    case "stream_interrupted_capped":
      return `[stream] Provider closed the response without a terminal event ${notice.cap} times in a row mid-output; stopping. Partial output above is preserved.`
    case "tool_calls_not_run_continuing":
      return `[tool call] The server refused the tool calls of this reply (${notice.reason}). No tool ran. Continuing automatically (${notice.attempt}/${notice.cap}).`
    case "tool_calls_not_run_stopped": {
      const again = notice.attempts > 0 ? " again" : ""
      return `[tool call] The server refused the tool calls of this reply${again} (${notice.reason}). No tool ran, and the agent stopped. The work is possibly not complete. Send a message to continue.`
    }
    case "ask_denied":
      return `[ask] No host can answer "${notice.title}" (${notice.code}) in this run; denied the ask and sent the request unchanged.`
    case "model_adopted": {
      // A target switch: name each value that changed (the model can be the same).
      const changed = targetChanges(notice)
      if (changed.length > 0) {
        const list = changed.map((c) => `${c.label} to ${c.to} (was ${c.from})`).join(", ")
        return `[target] Changed ${list}.`
      }
      const effort = notice.effortReset ? ` (effort reset from "${notice.effortFrom}")` : ""
      return `[model] Adopted model "${notice.to}" (was "${notice.from}")${effort}.`
    }
    case "model_adopt_failed":
      return `[model] Could not adopt model "${notice.requested}" (${notice.reason}); kept "${notice.model}".`
    case "stop_hook_capped":
      return `[stop hook] A turn.willStop hook blocked the stop more than ${notice.cap} times in a row; ended the turn.`
    case "media_stripped":
      return `[media] Model "${notice.model}" rejected media input; replaced ${notice.count} media block(s) with text and resent the turn.`
    case "reply_incomplete":
      if (notice.reason === "context_window_exceeded") {
        return "[reply] The context window of the model is full, so the reply is incomplete. Compact the history or start a new session."
      }
      if (notice.reason === "pause_turn") {
        return "[reply] The provider paused the turn, so the reply is incomplete. Send a message to continue."
      }
      return `[reply] The provider ended the reply before it was complete (${notice.detail ?? "no reason given"}).`
    case "reply_empty":
      return notice.afterTools
        ? "The model ended the turn after its tool calls with no final answer. Completed tool calls and file changes remain."
        : "The model ended its reply with no answer. Send the message again, or change it."
    case "stop_reason_unknown": {
      const reason =
        notice.stopReason === null
          ? "no stop reason"
          : `an unknown stop reason (${JSON.stringify(notice.stopReason)})`
      return `[reply] The provider ended the reply with ${reason}. The reply is possibly incomplete.`
    }
    // The same words as the CLI (`compactionNoticeText`).
    case "context_cut_no_summary": {
      const n = notice.keptMessages
      const kept = n === 1 ? "only the last message" : `only the last ${n} messages`
      return `[context] The context was full. The older messages were removed from the model's view with no summary: the model now gets ${n === 0 ? "none of them" : kept}. ${transcriptText(notice)}`
    }
    case "summary_input_cut": {
      const loss = summaryLossText(notice.omittedMessages, notice.missingChars)
      return `[context] The history was too long for one summary. The model no longer sees ${loss}. ${transcriptText(notice)}`
    }
    case "compaction_failed":
      return `[context] The automatic compaction got no complete summary (${notice.type ?? notice.category}). The history did not change, and the run continues.`
    default: {
      const _exhaustive: never = notice
      throw new Error(`unknown notice kind: ${JSON.stringify(_exhaustive)}`)
    }
  }
}
