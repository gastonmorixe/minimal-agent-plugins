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

/**
 * Codes of the delta proxy itself for a failed upstream stream: a timeout, a
 * failed send, or a reply over the size cap. They are known transient faults:
 * core retries them with no limit, as the proxy `upstream_timeout` and
 * `upstream_error` are a timeout and a 5xx in disguise.
 */
const PROXY_TRANSIENT_CODES: ReadonlySet<string> = new Set([
  "upstream_timeout",
  "upstream_error",
  "upstream_too_large",
])

/**
 * Can the stored prefix of the proxy be the cause of a failed turn?
 * - `likely`: the provider rejected the request.
 * - `maybe`: a fault with no clear cause.
 * - `memory`: the engine has no memory for the prompt.
 * - `none`: a limit, a busy session, a timeout, an unreachable provider, or the
 *   account.
 */
export type PrefixBlame = "none" | "memory" | "maybe" | "likely"

const REJECTED: ReadonlySet<number> = new Set([400, 413, 422])
const NOT_THE_PREFIX: ReadonlySet<number> = new Set([
  401, 402, 404, 408, 409, 429, 503, 504, 522, 524, 529,
])
/** Codes for a rejected request, besides `invalid_request*` and a context overflow. */
const REJECTED_CODES: ReadonlySet<string> = new Set(["invalid_prompt", "bad_request"])
const NOT_THE_PREFIX_CODES: ReadonlySet<string> = new Set([
  // The proxy sent nothing to the provider, or got no answer in time.
  "bad_upstream",
  "upstream_unreachable",
  "upstream_timeout",
  "timeout",
  "overloaded",
  "overloaded_error",
  "service_unavailable",
])

/**
 * Read the cause from the HTTP status, or from the code of an SSE `error` frame.
 *
 * The proxy uses `upstream_error` for a provider error event, for a reset and
 * for a cut reply. They look the same here, so they are `maybe`: a bad prefix
 * must reach the full resend after a small number of turns. A 507 in a stream
 * also has this code, so it counts as `maybe`, not as `memory`.
 *
 * @param status - The HTTP status. Undefined for an SSE `error` frame.
 * @param code - The error code of the body or of the frame.
 * @param fromProvider - False when the proxy itself refused the request. Its
 *   413 (`max_body_mb`) says nothing about the prefix.
 */
export function prefixBlame(
  status: number | undefined,
  code: unknown,
  fromProvider = true,
): PrefixBlame {
  const word = String(code)
  if (NOT_THE_PREFIX_CODES.has(word)) return "none"
  if (status === 413 && !fromProvider) return "none"
  // Before the status: some providers send a quota or a rate limit as a 400.
  const { category, recovery } = classifyUpstreamError({ upstreamCode: code })
  if (category === "rate_limit" || category === "billing" || category === "auth") return "none"
  const n = status ?? (/^\d{3}$/.test(word) ? Number(word) : 0)
  if (REJECTED.has(n)) return "likely"
  if (n === 507) return "memory"
  if (NOT_THE_PREFIX.has(n)) return "none"
  // Core gives `compact` for a context overflow.
  const rejected =
    recovery === "compact" || word.startsWith("invalid_request") || REJECTED_CODES.has(word)
  return rejected ? "likely" : "maybe"
}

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
 *
 * An error with an unknown code carries `unknownProviderCode`, so core limits
 * its retries (todo 004): a repeat of the same request costs money and the
 * code says that no retry will fix it. A known transient code (for example
 * `overloaded_error`) or a proxy code (`upstream_timeout`) stays unlimited.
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
  const marked = Object.assign(
    tagUpstreamError(err, { errorClass: "transient", streamErrorType: TERMINAL_LESS_TAG }),
    { attemptProgress: { sawReasoning: true, sawText: false, completedToolCalls: 0 } },
  )
  const knownTransient = known?.errorClass === "transient" || PROXY_TRANSIENT_CODES.has(code)
  return knownTransient ? marked : Object.assign(marked, { unknownProviderCode: code })
}
