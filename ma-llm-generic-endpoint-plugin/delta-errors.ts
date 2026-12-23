/**
 * Errors of the delta proxy, with the class that the core retry policy reads.
 *
 * The proxy fails in two places:
 * - Before the headers: an HTTP status with `{ error: { code, message } }`.
 * - After the headers: an SSE frame with the same body, then the stream closes
 *   with no `delta.done`. The provider already ran and was billed. The codec
 *   ignores the frame after a `finish_reason`, because the reply is complete.
 *
 * @module llm/providers/generic-endpoint/delta-errors
 */

import {
  classifyUpstreamError,
  ProviderError,
  tagUpstreamError,
  type UpstreamErrorClassification,
} from "@minimal-agent/core/plugin-api/llm/errors"

const PROVIDER_ID = "generic-endpoint"

/** Core tag of a stream that closed with no terminal event. */
export const TERMINAL_LESS_TAG = "stream_closed_without_terminal"

/** The first field that core knows as a provider error, for example `insufficient_quota`. */
function knownUpstreamClass(fields: readonly unknown[]): UpstreamErrorClassification | undefined {
  for (const field of fields) {
    const c = classifyUpstreamError(
      typeof field === "number" ? { httpStatus: field } : { upstreamCode: field },
    )
    if (c.category !== "unknown") return c
  }
  return undefined
}

/**
 * The error for an SSE `error` frame.
 *
 * A provider error that core knows as a rate limit, or as not transient, keeps
 * its core class. Every other code gets the
 * terminal-less tag: core then retries on its mid-stream curve (at least 1 s,
 * exponential, 60 s ceiling). The fast curve of a 5xx can start at 0 ms, and each repeat here
 * can be a billed provider call.
 */
export function deltaFrameError(error: unknown): ProviderError {
  const fields = (typeof error === "object" && error !== null ? error : { message: error }) as {
    code?: unknown
    type?: unknown
    message?: unknown
  }
  const code = String(fields.code ?? fields.type ?? "unknown_error")
  const detail = typeof fields.message === "string" ? fields.message : JSON.stringify(error)

  const err = new ProviderError(`Delta proxy stream error ${code}: ${detail}`, PROVIDER_ID, {
    code,
  })
  const known = knownUpstreamClass([fields.code, fields.type])
  if (known && (known.errorClass !== "transient" || known.category === "rate_limit")) {
    return tagUpstreamError(err, known)
  }
  // Core picks the mid-stream curve from the attempt progress. The provider ran,
  // so this holds also when no text arrived. No tool call ran: core runs tools
  // only after a complete response, so a repeat is safe.
  return Object.assign(
    tagUpstreamError(err, { errorClass: "transient", streamErrorType: TERMINAL_LESS_TAG }),
    { attemptProgress: { sawReasoning: true, sawText: false, completedToolCalls: 0 } },
  )
}
