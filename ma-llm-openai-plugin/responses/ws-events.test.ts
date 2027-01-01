import { describe, expect, it } from "bun:test"

import { classifyResponsesMessage, codexRateLimitHeaders, readResponsesError } from "./ws-events.ts"

const classify = (event: unknown) => classifyResponsesMessage(JSON.stringify(event))

describe("classifyResponsesMessage", () => {
  it("gives the verdict of each event type", () => {
    for (const type of [
      "codex.rate_limits",
      "codex.response.metadata",
      "response.metadata",
      "responsesapi.websocket_timing",
    ]) {
      expect(classify({ type })).toEqual({ kind: "meta" })
    }
    expect(classify({ type: "response.created" })).toEqual({ kind: "event" })
    expect(classify({ type: "some.future.event" })).toEqual({ kind: "event" })
    expect(classify({ type: "response.completed" })).toEqual({ kind: "last", keep: true })
    expect(classify({ type: "response.failed" })).toEqual({ kind: "last", keep: false })
    expect(classify({ type: "response.incomplete" })).toEqual({ kind: "last", keep: false })
  })

  it("does not throw for a message that is not a JSON object", () => {
    for (const text of ["", "{", "null", "1", "[]"]) {
      expect(classifyResponsesMessage(text)).toEqual({ kind: "event" })
    }
  })

  it("reads status and status_code, else gets the status from the code", () => {
    const status = (more: object) => {
      const verdict = classify({ type: "error", ...more })
      return verdict.kind === "reject" ? verdict.status : undefined
    }
    expect(status({ status: 404 })).toBe(404)
    expect(status({ status_code: 429 })).toBe(429)
    expect(status({ error: { type: "invalid_request_error" } })).toBe(400)
    expect(status({ error: { type: "server_error" } })).toBe(500)
    // A Response cannot have these values.
    expect(status({ status: 200 })).toBe(400)
    expect(status({ status: "404" })).toBe(400)
    expect(status({ status: 9999, code: "server_error" })).toBe(500)
    const byCode: Record<string, number> = {
      invalid_prompt: 400,
      image_parse_error: 400,
      previous_response_not_found: 400,
      websocket_connection_limit_reached: 400,
      insufficient_quota: 400,
      invalid_api_key: 401,
      context_length_exceeded: 413,
      rate_limit_exceeded: 429,
      server_error: 500,
      overloaded: 500,
    }
    for (const [code, expected] of Object.entries(byCode)) {
      expect([code, status({ code, message: "flat" })]).toEqual([code, expected])
      expect([code, status({ error: { code, message: "nested" } })]).toEqual([code, expected])
    }
  })

  it("keeps only the quota and retry headers that are valid", () => {
    const headers = {
      "X-Codex-Primary-Used-Percent": "100",
      "x-codex-primary-window-minutes": 10080,
      "Retry-After": "7",
      "content-length": "3",
      "set-cookie": "a=b",
      "x-bad": "a\r\nb: c",
      "x-object": {},
    }
    expect(classify({ type: "error", status_code: 429, headers })).toEqual({
      kind: "reject",
      status: 429,
      headers: {
        "x-codex-primary-used-percent": "100",
        "x-codex-primary-window-minutes": "10080",
        "retry-after": "7",
      },
    })
  })
})

describe("readResponsesError", () => {
  it("reads the headers of the error too, and they replace the event headers", () => {
    const event = {
      type: "error",
      status: 429,
      headers: { "Retry-After": "9", "x-codex-plan-type": "pro" },
      error: { headers: { "retry-after": "7", "set-cookie": "a=b" } },
    }
    expect(readResponsesError(event)?.headers).toEqual({
      "retry-after": "7",
      "x-codex-plan-type": "pro",
    })
  })

  it("reads a nested error, a flat error and a failed response", () => {
    const nested = { type: "error", status: 400, error: { type: "t", code: "c", message: "m" } }
    expect(readResponsesError(nested)).toMatchObject({ status: 400, code: "c", message: "m" })
    const flat = { type: "error", code: "c", message: "m" }
    expect(readResponsesError(flat)).toMatchObject({
      status: undefined,
      code: "c",
      message: "m",
    })
    const failed = { type: "response.failed", response: { error: { code: "c", message: "m" } } }
    expect(readResponsesError(failed)).toEqual({
      status: undefined,
      code: "c",
      message: "m",
      headers: {},
    })
    expect(readResponsesError({ type: "response.completed" })).toBeUndefined()
  })
})

describe("codexRateLimitHeaders", () => {
  const primary = { used_percent: 12.5, window_minutes: 300, reset_at: 1799199617 }
  const event = (more: object) => ({ type: "codex.rate_limits", ...more })

  it("maps the windows and the plan", () => {
    const headers = codexRateLimitHeaders(
      event({ plan_type: "pro", rate_limits: { primary, secondary: { used_percent: 0 } } }),
    )
    expect(Object.fromEntries(headers!)).toEqual({
      "x-codex-plan-type": "pro",
      "x-codex-primary-used-percent": "12.5",
      "x-codex-primary-window-minutes": "300",
      "x-codex-primary-reset-at": "1799199617",
      "x-codex-secondary-used-percent": "0",
    })
  })

  it("gives nothing for a different limit, no window or a different event", () => {
    const other = event({ metered_limit_name: "codex_other", rate_limits: { primary } })
    expect(codexRateLimitHeaders(other)).toBeUndefined()
    expect(codexRateLimitHeaders(event({ plan_type: "pro", rate_limits: null }))).toBeUndefined()
    expect(codexRateLimitHeaders({ type: "error" })).toBeUndefined()
  })
})
