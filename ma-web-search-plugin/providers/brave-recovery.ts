import {
  type RetryDecision,
  type RetryDeps,
  type RetryOptions,
  retry,
} from "@minimal-agent/core/plugin-api/utils/retry"

import type { TUIContext } from "../lib/host-types.ts"

import { WebSearchProviderError } from "./types.ts"

const DEFAULTS = { maxAttempts: 32, maxTotalMs: 30_000, baseDelayMs: 1000, maxDelayMs: 4000 }
const OUTAGE_ATTEMPTS = 3

/** Brave lists the subscription, monthly quota and organization in that order. */
function fields(headers: Headers, name: string) {
  return (
    headers
      .get(`x-ratelimit-${name}`)
      ?.split(",")
      .map((s) => (s.trim() ? Number(s) : NaN)) ?? []
  )
}

function waitMs(headers: Headers, now: number): number | undefined {
  const value = headers.get("retry-after")
  if (!value) return
  if (/^\d+$/.test(value)) return Number(value) * 1000
  const date = Date.parse(value)
  if (Number.isFinite(date)) return Math.max(0, date - now)
}

type Reason = "network" | "outage" | "rate_limit" | "quota" | "billing" | "permanent"
interface Failure extends RetryDecision {
  reason: Reason
}

/** Classify the response before core chooses a delay. */
export function classifyResponse(response: Response, code?: string, now = Date.now()): Failure {
  const { headers, status } = response
  const retryAfterMs = waitMs(headers, now)
  if (status === 402) return { retry: false, reason: "billing" }
  if (status === 429) {
    const limit = fields(headers, "limit")
    const remaining = fields(headers, "remaining")
    const reset = fields(headers, "reset")
    if (code === "QUOTA_LIMITED" || (!code && limit[1] > 0 && remaining[1] === 0)) {
      return {
        retry: false,
        reason: "quota",
        retryAfterMs: reset[1] > 0 ? reset[1] * 1000 : retryAfterMs,
      }
    }
    // A zero monthly limit means unlimited. Never wait for its reset on contention.
    const floor = Math.max(
      1000,
      retryAfterMs ?? 0,
      ...[0, 2].map((i) => (remaining[i] > 0 ? 0 : (reset[i] || 0) * 1000)),
    )
    return { retry: true, reason: "rate_limit", retryAfterMs: floor, jitterAfterFloor: true }
  }
  if ([500, 502, 503, 504].includes(status)) return { retry: true, reason: "outage", retryAfterMs }
  return { retry: false, reason: "permanent" }
}

class RequestFailure extends Error {
  constructor(
    message: string,
    readonly decision: Failure,
  ) {
    super(message)
  }
}

/** Keep the status, code and detail. Never echo headers, metadata or credentials. */
async function httpFailure(response: Response, now: number): Promise<RequestFailure> {
  // A broken error stream must not turn a known 401 or 402 into a network retry.
  const body = await response.text().catch(() => "")
  let code: string | undefined
  let detail = body
  try {
    const error = JSON.parse(body)?.error
    if (typeof error?.code === "string") code = error.code
    detail = typeof error?.detail === "string" ? error.detail : ""
  } catch {
    // Some proxies return plain text instead of a Brave error object.
  }
  return new RequestFailure(
    [`HTTP ${response.status}`, response.statusText, code, detail].filter(Boolean).join(" "),
    classifyResponse(response, code, now),
  )
}

interface RequestOptions {
  fetch: typeof fetch
  url: string
  headers: Record<string, string>
  signal: AbortSignal
  progress: TUIContext["progress"]
  retry?: Omit<RetryOptions, "signal" | "shouldRetry">
  deps?: RetryDeps
}

/** Each search owns its deadline and retry counts. Core owns all scheduling and cancellation. */
export async function requestBrave(request: RequestOptions): Promise<unknown> {
  const { fetch, url, headers, signal, progress, deps } = request
  const now = deps?.now ?? Date.now
  const started = now()
  const options = { ...DEFAULTS, ...request.retry }
  let attempts = 0
  let outages = 0
  try {
    return await retry(
      async (attempt, attemptSignal) => {
        attempts = attempt
        if (attempt > 1) progress?.({ phase: "running" })
        const response = await fetch(url, { headers, signal: attemptSignal })
        if (!response.ok) throw await httpFailure(response, now())
        try {
          return await response.json()
        } catch (err) {
          if (err instanceof SyntaxError)
            throw new RequestFailure("invalid JSON", { reason: "permanent", retry: false })
          throw err
        }
      },
      {
        ...options,
        signal,
        shouldRetry(error) {
          const decision = classifyError(error)
          if (!decision.retry || decision.reason === "rate_limit") return decision
          outages++
          return outages < OUTAGE_ATTEMPTS ? decision : { retry: false }
        },
        onRetry(info) {
          request.retry?.onRetry?.(info)
          const { reason } = classifyError(info.error)
          if (reason === "rate_limit" || reason === "network" || reason === "outage") {
            progress?.({
              phase: "retrying",
              reason,
              retry: info.attempt,
              retryAt: now() + info.delayMs,
            })
          }
        },
      },
      deps,
    )
  } catch (error) {
    signal.throwIfAborted()
    const { reason, retry: retryable, retryAfterMs } = classifyError(error)
    const stoppedBecause = !retryable
      ? reason
      : attempts >= options.maxAttempts || outages >= OUTAGE_ATTEMPTS
        ? "attempt_limit"
        : "deadline"
    const message =
      error instanceof RequestFailure
        ? error.message
        : `fetch failed: ${error instanceof Error ? error.message : String(error)}`
    const safe = message
      .replaceAll(headers["X-Subscription-Token"], "<REDACTED>")
      .replace(/\p{Cc}/gu, " ")
      .slice(0, 500)
    const recovery = {
      reason,
      attempts,
      elapsedMs: now() - started,
      stoppedBecause,
      retryable,
      retryAfterMs,
    }
    throw new WebSearchProviderError(
      "brave",
      `${safe}\n    recovery: ${JSON.stringify(recovery)}`,
      undefined,
      retryable,
    )
  }
}

function classifyError(err: unknown): Failure {
  if (err instanceof RequestFailure) return err.decision
  return { retry: true, reason: "network" }
}
