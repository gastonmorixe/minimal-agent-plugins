/**
 * Read the server messages of the Responses WebSocket: the verdict for the
 * transport, the error data and the quota data.
 *
 * Message format: https://developers.openai.com/api/docs/guides/websocket-mode
 *
 * @module llm/providers/openai/responses/ws-events
 */

import { classifyUpstreamError } from "@minimal-agent/core/plugin-api/llm/errors"
import type { WebSocketVerdict } from "@minimal-agent/core/plugin-api/net/types"

type Json = Record<string, unknown>

/** Error code of a socket at its time limit of 60 minutes. */
export const WS_CONNECTION_LIMIT_CODE = "websocket_connection_limit_reached"

/** The data of an error message or of a failed response. */
export interface ResponsesErrorInfo {
  /** HTTP status. Undefined when the event has none, as in `response.failed`. */
  status?: number
  code?: string
  type?: string
  message: string
  /** Quota headers that the server put in the event. The names are lowercase. */
  headers: Record<string, string>
}

function asObject(value: unknown): Json {
  return typeof value === "object" && value !== null ? (value as Json) : {}
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}

function httpStatus(value: unknown): number | undefined {
  return Number.isInteger(value) && (value as number) >= 400 && (value as number) <= 599
    ? (value as number)
    : undefined
}

/**
 * Keep only quota and retry headers with a safe value. The response gets these
 * headers, so a content header or an invalid value must not go through.
 */
function safeHeaders(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, raw] of Object.entries(asObject(value))) {
    if (!/^(?:retry-after(?:-ms)?|x-[\w-]+)$/i.test(name)) continue
    const header = typeof raw === "number" ? String(raw) : raw
    if (typeof header === "string" && /^[\x20-\x7e]*$/.test(header)) {
      out[name.toLowerCase()] = header
    }
  }
  return out
}

/**
 * Read an `error` event or a `response.failed` event.
 *
 * An `error` event has the status in `status` or in `status_code`, or it has
 * none. The error data is in `error`, or directly in the event. The headers can
 * be in the two places, and those of `error` are used first.
 *
 * @returns The error data, or undefined for a different event.
 */
export function readResponsesError(event: unknown): ResponsesErrorInfo | undefined {
  const ev = asObject(event)
  if (ev.type === "response.failed") {
    const error = asObject(asObject(ev.response).error)
    return {
      code: text(error.code),
      type: text(error.type),
      message: text(error.message) ?? "",
      headers: {},
    }
  }
  if (ev.type !== "error") return undefined
  const error = asObject(ev.error)
  return {
    status: httpStatus(ev.status) ?? httpStatus(ev.status_code),
    code: text(error.code) ?? text(ev.code),
    type: text(error.type),
    message: text(error.message) ?? text(ev.message) ?? "",
    headers: { ...safeHeaders(ev.headers), ...safeHeaders(error.headers) },
  }
}

/**
 * The HTTP status for an error event that has none. Core must give it the same
 * class as the code alone, so the classifier of core reads the code here.
 */
function statusFromCode({ code, type }: ResponsesErrorInfo): number {
  const c = classifyUpstreamError({ upstreamCode: code ?? type })
  if (c.recovery === "refresh_credential") return 401
  if (c.recovery === "compact") return 413
  if (c.errorClass !== "transient") return 400
  if (c.category === "rate_limit") return 429
  return c.category === "overloaded" ? 500 : 408
}

/**
 * The text of an error event with the code and the message in `error`, as in an
 * HTTP error body. The adapter reads only that place. Other text stays as it is.
 */
export function nestedErrorText(message: string): string {
  const event = parseEvent(message)
  const info = readResponsesError(event)
  const error = asObject(event.error)
  if (!info?.code || text(error.code)) return message
  return JSON.stringify({
    ...event,
    error: { ...error, code: info.code, message: info.message },
  })
}

/** The event of a message. A message that is not a JSON object gives `{}`. */
function parseEvent(message: string): Json {
  try {
    return asObject(JSON.parse(message))
  } catch {
    return {}
  }
}

/**
 * The verdict of the transport for one server message. A message that is not
 * JSON is an `event`: the SSE parser then reports the lost frame.
 */
export function classifyResponsesMessage(message: string): WebSocketVerdict {
  return verdictOf(parseEvent(message))
}

/**
 * Events that are not a part of the reply. They are not in the public event list,
 * but the Codex client reads them, and its tests send them before
 * `response.created`:
 * https://github.com/openai/codex/blob/main/codex-rs/codex-api/src/endpoint/responses_websocket.rs
 *
 * They must not start the reply. Else a 401 after one of them is a late error,
 * and core does not refresh the token in that attempt.
 */
const META_EVENTS: ReadonlySet<unknown> = new Set([
  "codex.rate_limits",
  "codex.response.metadata",
  "response.metadata",
  "responsesapi.websocket_timing",
])

function verdictOf(event: Json): WebSocketVerdict {
  if (META_EVENTS.has(event.type)) return { kind: "meta" }
  switch (event.type) {
    case "response.completed":
      return { kind: "last", keep: true }
    // The state of the server after these is not certain. Use a new socket.
    case "response.failed":
    case "response.incomplete":
      return { kind: "last", keep: false }
    case "error": {
      const info = readResponsesError(event)!
      return { kind: "reject", status: info.status ?? statusFromCode(info), headers: info.headers }
    }
    default:
      return { kind: "event" }
  }
}

function responseId(event: unknown): string | undefined {
  return text(asObject(asObject(event).response).id)
}

/**
 * Classifies the messages of one request, and finds a late frame of the reply
 * before it on the same socket. Most events have no response id, so the sequence
 * is the proof: each reply starts with `response.created`. An error or one of
 * {@link META_EVENTS} can come before it. A `response.failed` can come first
 * when its id shows that it is not from the reply before.
 *
 * The transport cannot skip a message. Thus a late frame ends the request with
 * `reject`, and {@link ReplyGuard.foreign} tells the caller the cause.
 */
export class ReplyGuard {
  /** True after a frame that is not a part of this reply. */
  foreign = false
  /** Id of this reply, after `response.completed`. */
  completedId: string | undefined
  private started: boolean

  /**
   * Make the guard of one request.
   *
   * @param reused - True when the socket had a reply before.
   * @param previousId - Id of that reply, when it is known.
   */
  constructor(
    reused: boolean,
    private readonly previousId?: string,
  ) {
    this.started = !reused
  }

  /** The `classify` function of the request. */
  readonly classify = (message: string): WebSocketVerdict => {
    const event = parseEvent(message)
    const { type } = event
    if (!this.started) {
      // Keep it, but do not let it start the reply.
      if (type === "keepalive") return { kind: "meta" }
      if (type === "response.created") this.started = true
      else if (type !== "error" && !META_EVENTS.has(type) && !this.isNewFailure(event)) {
        return this.reject()
      }
    }
    if (this.isPrevious(event)) return this.reject()
    if (type === "response.completed") this.completedId = responseId(event)
    return verdictOf(event)
  }

  /** True for an event with the id of the reply before this one. */
  isPrevious(event: unknown): boolean {
    return this.previousId !== undefined && responseId(event) === this.previousId
  }

  /** True for a `response.failed` whose id can be compared with the id of the reply before. */
  private isNewFailure(event: Json): boolean {
    const known = this.previousId !== undefined && responseId(event) !== undefined
    return event.type === "response.failed" && known
  }

  private reject(): WebSocketVerdict {
    this.foreign = true
    return { kind: "reject", status: 409 }
  }
}

/**
 * The quota headers that agree with a `codex.rate_limits` event, for
 * `setOpenAIRateLimits`. The event format is in the Codex client:
 * https://github.com/openai/codex/blob/main/codex-rs/codex-api/src/rate_limits.rs
 *
 * An event can be about a different limit than the main one. It must not
 * replace the main quota, so the result is then undefined.
 */
export function codexRateLimitHeaders(event: unknown): Headers | undefined {
  const ev = asObject(event)
  if (ev.type !== "codex.rate_limits") return undefined
  const limit = text(ev.metered_limit_name) ?? text(ev.limit_name) ?? "codex"
  if (limit.trim().toLowerCase() !== "codex") return undefined
  const headers = new Headers()
  const limits = asObject(ev.rate_limits)
  for (const slot of ["primary", "secondary"]) {
    const window = asObject(limits[slot])
    if (!Number.isFinite(window.used_percent)) continue
    headers.set(`x-codex-${slot}-used-percent`, String(window.used_percent))
    for (const field of ["window_minutes", "reset_at"]) {
      const value = window[field]
      if (Number.isFinite(value)) {
        headers.set(`x-codex-${slot}-${field.replace("_", "-")}`, String(value))
      }
    }
  }
  // A plan name with no window must not replace a cached quota.
  if ([...headers.keys()].length === 0) return undefined
  const plan = text(ev.plan_type)
  if (plan && /^[\w-]+$/.test(plan)) headers.set("x-codex-plan-type", plan)
  return headers
}
