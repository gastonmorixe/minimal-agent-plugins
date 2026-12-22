/**
 * Best-effort `/models` probe for the generic endpoint provider.
 *
 * Queries the endpoint's OpenAI-compatible `/models` route once at startup
 * (`ProviderPlugin.onStartupProbe`) to discover server-reported token limits
 * (`contextWindow`, `maxOutputTokens`) when the user did not set them
 * explicitly. Uses global `fetch` with a short timeout and never throws.
 *
 * @module llm/providers/generic-endpoint/models-probe
 */

import type { ProviderAuth } from "@minimal-agent/core/plugin-api/llm/provider-auth"

import { type DeltaProxyConfig, deltaProxyHeaders } from "./config.ts"

const MODELS_PROBE_TIMEOUT_MS = 2_000

/** Path suffixes that map to a sibling `/models` endpoint. */
const GENERATION_PATH_SUFFIXES = [
  "/delta/chat/completions",
  "/chat/completions",
  "/completions",
  "/responses",
  "/messages",
] as const

/** Token limits discovered from a `/models` entry. */
export interface ProbedModelLimits {
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
}

/** Inputs to {@link fetchGenericEndpointModelLimits}. */
export interface FetchGenericEndpointModelLimitsInput {
  readonly normalizedEndpoint: string
  readonly auth: ProviderAuth
  readonly modelId: string
  readonly providerModel?: string
  readonly proxy?: DeltaProxyConfig
  readonly fetchFn?: typeof fetch
  readonly timeoutMs?: number
}

type JsonRecord = Record<string, unknown>

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined
}

function firstPositiveInt(...values: readonly unknown[]): number | undefined {
  for (const v of values) {
    const n = positiveInt(v)
    if (n !== undefined) return n
  }
  return undefined
}

function assignWithoutDelta(target: Record<string, string>, source: Record<string, string>): void {
  for (const [name, value] of Object.entries(source)) {
    if (!name.toLowerCase().startsWith("x-delta-")) target[name] = value
  }
}

/**
 * Derive the `/models` URL from a normalized generation endpoint URL.
 *
 * Replaces a known generation suffix (`/delta/chat/completions`,
 * `/chat/completions`, `/completions`, `/responses`, `/messages`) with
 * `/models`. Returns `null` when the URL is invalid or uses an unrecognized
 * path.
 */
export function modelsEndpointFor(normalizedEndpoint: string): string | null {
  let url: URL
  try {
    url = new URL(normalizedEndpoint)
  } catch {
    return null
  }
  const pathname = url.pathname.replace(/\/+$/, "")
  for (const suffix of GENERATION_PATH_SUFFIXES) {
    if (pathname.endsWith(suffix)) {
      url.pathname = `${pathname.slice(0, -suffix.length)}/models`
      return url.toString()
    }
  }
  return null
}

/** Build HTTP headers for the `/models` probe from provider auth and proxy config. */
export function buildModelsProbeHeaders(
  auth: ProviderAuth,
  proxy?: DeltaProxyConfig,
): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" }
  switch (auth.kind) {
    case "api-key":
      if (auth.key) headers.authorization = `Bearer ${auth.key}`
      if (auth.organization) headers["openai-organization"] = auth.organization
      if (auth.project) headers["openai-project"] = auth.project
      break
    case "oauth":
      if (auth.token) headers.authorization = `Bearer ${auth.token}`
      if (auth.headers) assignWithoutDelta(headers, auth.headers)
      break
    case "custom":
      assignWithoutDelta(headers, auth.headers)
      break
  }
  Object.assign(headers, deltaProxyHeaders(proxy))
  return headers
}

function extractRows(body: unknown): JsonRecord[] {
  const list = Array.isArray(body) ? body : (asRecord(body)?.data ?? asRecord(body)?.models)
  if (!Array.isArray(list)) return []
  return list.map(asRecord).filter((r): r is JsonRecord => r !== undefined)
}

function matchModelRow(
  rows: readonly JsonRecord[],
  modelId: string,
  providerModel?: string,
): JsonRecord | undefined {
  const candidates = [providerModel, modelId].filter((id): id is string => Boolean(id))
  for (const id of candidates) {
    const exact = rows.find((r) => r.id === id)
    if (exact) return exact
  }
  for (const id of candidates) {
    const lower = id.toLowerCase()
    const ci = rows.find((r) => typeof r.id === "string" && r.id.toLowerCase() === lower)
    if (ci) return ci
  }
  // Single-model local servers (for example MTPLX, llama-server, mlx_lm) often
  // accept any client `--model` alias while advertising their single loaded
  // model under an internal id.
  if (rows.length === 1) return rows[0]
  return undefined
}

/**
 * Extract `contextWindow` and `maxOutputTokens` for `modelId` (or
 * `providerModel`) from a parsed `/models` JSON payload.
 *
 * Returns `null` when no model matches or neither limit is present.
 */
export function extractModelLimits(
  body: unknown,
  modelId: string,
  providerModel?: string,
): ProbedModelLimits | null {
  const rows = extractRows(body)
  const row = matchModelRow(rows, modelId, providerModel)
  if (!row) return null

  const meta = asRecord(row.meta)
  const limits = asRecord(row.limits)
  const topProvider = asRecord(row.top_provider)

  const contextWindow = firstPositiveInt(
    row.context_length,
    row.max_context_length,
    row.max_model_len,
    row.context_window,
    row.max_input_tokens,
    row.n_ctx,
    meta?.n_ctx_train,
    limits?.max_context_tokens,
    limits?.context_window,
    topProvider?.context_length,
  )
  const maxOutputTokens = firstPositiveInt(
    row.max_output_tokens,
    row.max_completion_tokens,
    row.max_tokens,
    limits?.max_output_tokens,
    limits?.max_completion_tokens,
    topProvider?.max_completion_tokens,
  )

  if (contextWindow === undefined && maxOutputTokens === undefined) return null
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  }
}

/**
 * Fetch `/models` for a generic endpoint and extract token limits for the
 * selected model. Best-effort: returns `null` on any network, HTTP, timeout,
 * or parse error and never throws.
 */
export async function fetchGenericEndpointModelLimits(
  input: FetchGenericEndpointModelLimitsInput,
): Promise<ProbedModelLimits | null> {
  const url = modelsEndpointFor(input.normalizedEndpoint)
  if (!url) return null
  const headers = buildModelsProbeHeaders(input.auth, input.proxy)
  const runFetch = input.fetchFn ?? fetch
  const timeoutMs = input.timeoutMs ?? MODELS_PROBE_TIMEOUT_MS
  let resp: Response
  try {
    resp = await runFetch(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    return null
  }
  if (!resp.ok) return null
  let body: unknown
  try {
    body = await resp.json()
  } catch {
    return null
  }
  return extractModelLimits(body, input.modelId, input.providerModel)
}
