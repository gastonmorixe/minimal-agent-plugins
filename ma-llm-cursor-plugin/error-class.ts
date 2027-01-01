/**
 * Cursor wire errors mapped to the host's error classes.
 *
 * Cursor speaks Connect over HTTP/2. A failed run ends with a non-2xx HTTP
 * status, or with a Connect end-stream error that names a Connect code
 * (`unavailable`, `unauthenticated`, ...). Both map to an `ErrorClass` here,
 * so the host loop decides from the class and never from Cursor strings.
 *
 * @module error-class
 */

import type { StreamErrorEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import {
  classifyUpstreamError,
  type ErrorClass,
  type ErrorClassFields,
  type RecoveryAction,
  tagUpstreamError,
} from "@minimal-agent/core/plugin-api/llm/errors"

/** Connect codes that clear on their own: retry with backoff. */
const TRANSIENT_CONNECT_CODES: ReadonlySet<string> = new Set([
  "unavailable",
  "deadline_exceeded",
  "aborted",
  "internal",
  "resource_exhausted",
])

/** Class of a Connect end-stream error code. */
export function classifyConnectCode(code: string | undefined): {
  errorClass: ErrorClass
  recovery?: RecoveryAction
  retryable: boolean
} {
  const c = code?.toLowerCase()
  if (c !== undefined && TRANSIENT_CONNECT_CODES.has(c)) {
    return { errorClass: "transient", retryable: true }
  }
  if (c === "unauthenticated") {
    return { errorClass: "recoverable", recovery: "refresh_credential", retryable: false }
  }
  // invalid_argument, not_found, permission_denied, failed_precondition,
  // unimplemented, unknown, and any code Cursor adds later.
  return { errorClass: "permanent", retryable: false }
}

/** An end-stream error's cause, with the class stamped on it. */
export function connectEndStreamCause(
  code: string | undefined,
  message: string,
): Error & ErrorClassFields {
  return tagUpstreamError(new Error(message), classifyConnectCode(code))
}

/**
 * The error of a reply that closed before `turn_ended`. Core keeps partial text
 * and continues, and runs complete tool calls one time. With none of them it
 * sends the request again. With `limited` the error has a provider code, and
 * core limits these retries: each can be a billed reply with no answer. After a
 * lost connection core drops this limit, but not with `endSeen`: the end frame
 * came, so the server ended the reply.
 */
export function cutStreamError(limited: boolean, endSeen = false): StreamErrorEvent {
  const cause = new Error("Cursor closed the connection before the turn ended.")
  const hint = "The server sent no answer. Try again, or change the prompt."
  const code = "no_answer"
  return {
    type: "stream_error",
    retryable: true,
    category: "api",
    upstreamType: "stream_closed_without_terminal",
    cause: limited
      ? Object.assign(cause, { code, unknownProviderCode: code, hint, endSeen })
      : cause,
  }
}

/**
 * The error of a reply with no output at all. Cursor answers HTTP 200 and then
 * closes at once when the account is at its usage limit.
 */
export function emptyStreamError(): StreamErrorEvent {
  return {
    type: "stream_error",
    retryable: false,
    category: "api",
    upstreamType: "cursor_empty_stream",
    // Usually the usage limit: retrying the same request does not help.
    cause: tagUpstreamError(
      new Error(
        "Cursor closed the stream with no content (HTTP 200, zero frames of output). " +
          "This usually means the account hit its usage limit or the request was rejected. " +
          "Check cursor.com usage, or try another Cursor credential.",
      ),
      { errorClass: "permanent" },
    ),
  }
}

/** The error for a non-2xx `AgentService/Run` response. */
export function cursorHttpError(
  status: number,
  headers?: { get(name: string): string | null } | null,
): Error & ErrorClassFields {
  return tagUpstreamError(
    new Error(`cursor AgentService/Run failed (${status})`),
    classifyUpstreamError({ httpStatus: status, retryAfter: headers?.get("retry-after") ?? null }),
  )
}
