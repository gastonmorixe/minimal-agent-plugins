/**
 * Per-request header builder for OpenAI Chat Completions + Responses.
 *
 * Both surfaces share the same header set; the path differs.
 *
 * @module llm/providers/openai/headers
 */

import type { ProviderAuth } from "@minimal-agent/core/plugin-api/llm/provider-auth"

import { buildCodexUserAgent, CODEX_CLIENT_VERSION, CODEX_ORIGINATOR } from "./codex-identity.ts"
import { OPENAI_USER_AGENT } from "./wire-constants.ts"

export interface OpenAIHeadersOpts {
  auth: ProviderAuth
  /** Optional explicit `OpenAI-Beta` header value. */
  beta?: string
  /** Optional `accept` header value (for example `"text/event-stream"` on SSE streams). */
  accept?: string
  /**
   * Trimmed session key for sticky OAuth cache routing (`session-id`,
   * `thread-id`, `x-client-request-id`). Use the value of the body
   * `prompt_cache_key`. Empty or shared ({@link isSharedSessionKey}): not sent.
   */
  sessionId?: string
}

/**
 * Constant session ids that core passes for `adapter.compact` and for the local
 * summary. All sessions share them, so they must not go out as a session identity.
 */
const SHARED_SESSION_KEYS: ReadonlySet<string> = new Set(["compact", "compact-local"])

/** True for a constant compaction id of core, which names no real session. */
export function isSharedSessionKey(key: string | undefined): boolean {
  return key !== undefined && SHARED_SESSION_KEYS.has(key)
}

/** Build the auth + content headers for a Chat/Responses API request. */
export function buildOpenAIHeaders(opts: OpenAIHeadersOpts): Record<string, string> {
  const accept = opts.accept ?? "application/json"
  const headers: Record<string, string> =
    opts.auth.kind === "oauth"
      ? {
          accept,
          "content-type": "application/json",
          "user-agent": buildCodexUserAgent(),
          originator: CODEX_ORIGINATOR,
          version: CODEX_CLIENT_VERSION,
        }
      : {
          accept,
          "content-type": "application/json",
          "user-agent": OPENAI_USER_AGENT,
        }

  switch (opts.auth.kind) {
    case "api-key":
      headers.authorization = `Bearer ${opts.auth.key}`
      if (opts.auth.organization) headers["openai-organization"] = opts.auth.organization
      if (opts.auth.project) headers["openai-project"] = opts.auth.project
      break
    case "oauth":
      headers.authorization = `Bearer ${opts.auth.token}`
      if (opts.auth.headers) Object.assign(headers, opts.auth.headers)
      if (opts.sessionId && !isSharedSessionKey(opts.sessionId)) {
        headers["session-id"] = opts.sessionId
        headers["thread-id"] = opts.sessionId
        headers["x-client-request-id"] = opts.sessionId
      }
      break
    case "custom":
      Object.assign(headers, opts.auth.headers)
      break
  }

  if (opts.beta) headers["openai-beta"] = opts.beta
  return headers
}
