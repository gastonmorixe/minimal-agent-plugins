/**
 * OpenCode Go session metadata: the Go subscription allowance.
 *
 * Implements TWO seams on `ProviderPlugin`:
 *
 *   - {@link fetchOpencodeGoSessionInfo} → `fetchSessionInfo` (**cache-only**).
 *   - {@link primeOpencodeGoSessionInfo} → `primeSessionInfo` (cold-start warmup).
 *
 * The Go allowance comes from `GET https://opencode.ai/inference/go/v1/usage`
 * with `Authorization: Bearer <token>` and, for OAuth credentials,
 * `x-opencode-org-id: <orgID>`. See the opencode source
 * (`packages/core/src/usage-limits.ts:164-171`) and docs
 * (https://opencode.ai/docs/go#usage). The response has three meters:
 * `rolling` (5-hour), `weekly`, and `monthly`, each with `status`, `percent`
 * (0-100), and `resetsAt` (ISO 8601). HTTP 403 means the workspace has no Go
 * subscription and maps to no quota.
 *
 * Credential resolution for the prime path (plugins cannot call host `getAuth`):
 *   1. Honor `ctx.authKind` / `ctx.credentialName` from the host session.
 *   2. Else the default `opencode-console-oauth` entry in auth.jsonc, then the
 *      default `opencode-api-key` entry, then env `OPENCODE_API_KEY`.
 *
 * @module llm/providers/opencode-go/session-info
 */

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import type { NetworkClient, NetworkResponse } from "@minimal-agent/core/plugin-api/net/types"
import { resolveAgentHome } from "@minimal-agent/core/plugin-api/utils/agent-paths"
import { parseJsonc } from "@minimal-agent/core/plugin-api/utils/jsonc"

import { OPENCODE_API_KEY_AUTH } from "./auth.ts"
import type {
  ProviderSessionContext,
  ProviderSessionInfo,
  QuotaWindow,
} from "./lib/provider-plugin.ts"
import { OPENCODE_CONSOLE_OAUTH } from "./oauth-login.ts"

/** The documented Go usage endpoint. Returns the rolling, weekly, and monthly meters. */
export const OPENCODE_GO_USAGE_URL = "https://opencode.ai/inference/go/v1/usage"

/** Trust a cached snapshot newer than this without treating it as stale. */
const FRESHNESS_MS = 5 * 60_000

const REQUEST_TIMEOUT_MS = 15_000

/** One meter: how much of the limit is used, when it resets, and whether it is exhausted. */
export interface GoUsageMeter {
  status: string
  percent: number
  resetsAt?: string
}

/** Parsed form of the `GET /inference/go/v1/usage` response body. */
export interface GoUsageBody {
  usage?: {
    rolling?: GoUsageMeter
    weekly?: GoUsageMeter
    monthly?: GoUsageMeter
  }
}

/** Meter wire key to the neutral window id (also the footer label). */
const METER_WINDOWS: ReadonlyArray<readonly ["rolling" | "weekly" | "monthly", string]> = [
  ["rolling", "5h"],
  ["weekly", "7d"],
  ["monthly", "30d"],
]

let cache: { windows: QuotaWindow[]; at: number } | null = null

function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

/**
 * Map the usage response body to neutral {@link QuotaWindow}s.
 *
 * `percent` is 0-100. `status: "rate-limited"` pins utilization to 1. A meter
 * with a non-finite `percent` is dropped. Exported for unit testing.
 */
export function parseGoUsageWindows(body: unknown): QuotaWindow[] {
  const usage = (body as GoUsageBody | null | undefined)?.usage
  if (!usage || typeof usage !== "object") return []
  const out: QuotaWindow[] = []
  for (const [key, id] of METER_WINDOWS) {
    const meter = usage[key]
    if (!meter || typeof meter !== "object") continue
    if (typeof meter.percent !== "number" || !Number.isFinite(meter.percent)) continue
    const limited = meter.status === "rate-limited"
    const utilization = limited ? 1 : clampFraction(meter.percent / 100)
    const resetAtMs = typeof meter.resetsAt === "string" ? Date.parse(meter.resetsAt) : Number.NaN
    out.push({
      id,
      utilization,
      ...(Number.isFinite(resetAtMs) ? { resetAtMs } : {}),
    })
  }
  return out
}

/** Read the latest snapshot, or `null` when nothing has been cached this session. */
export function getOpencodeGoQuotaCache(): { windows: QuotaWindow[]; at: number } | null {
  return cache
}

/** Reset the cache. Tests call this between cases so fixtures do not leak. */
export function clearOpencodeGoSessionCache(): void {
  cache = null
}

// ---------------------------------------------------------------------------
// Auth store read
// ---------------------------------------------------------------------------

interface AuthEntry {
  id?: string
  name?: string
  secrets?: Record<string, unknown>
}

interface ResolvedGoCredential {
  token: string
  authKind: "oauth" | "api-key"
  orgID?: string
}

function authFilePath(): string {
  const override = process.env["MINIMAL_AGENT_AUTH_FILE"]?.trim()
  if (override) return override
  return join(resolveAgentHome(), "auth.jsonc")
}

function readAuthEntries(): AuthEntry[] {
  try {
    const path = authFilePath()
    if (!existsSync(path)) return []
    const data = parseJsonc(readFileSync(path, "utf8")) as { entries?: unknown }
    if (!data || !Array.isArray(data.entries)) return []
    return data.entries.filter((e): e is AuthEntry => Boolean(e) && typeof e === "object")
  } catch {
    return []
  }
}

/** Pick the default entry for one service id: the legacy display name, then the lowest `{id}-N`, then the first. */
function defaultEntry(
  entries: AuthEntry[],
  serviceId: string,
  displayName: string,
): AuthEntry | undefined {
  const matches = entries.filter((e) => e.id === serviceId)
  if (matches.length === 0) return undefined
  const legacy = matches.find(
    (e) => e.name?.trim().toLowerCase() === displayName.trim().toLowerCase(),
  )
  if (legacy) return legacy
  let best: { n: number; entry: AuthEntry } | undefined
  for (const entry of matches) {
    const name = entry.name?.trim().toLowerCase() ?? ""
    if (!name.startsWith(`${serviceId}-`)) continue
    const rest = name.slice(serviceId.length + 1)
    if (!/^\d+$/.test(rest)) continue
    const n = Number(rest)
    if (best === undefined || n < best.n) best = { n, entry }
  }
  return best?.entry ?? matches[0]
}

function pickNamed(
  entries: AuthEntry[],
  serviceId: string,
  credentialName: string,
): AuthEntry | undefined {
  const wanted = credentialName.trim().toLowerCase()
  return entries.find((e) => e.id === serviceId && e.name?.trim().toLowerCase() === wanted)
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined
}

function resolveCredential(ctx: ProviderSessionContext): ResolvedGoCredential | null {
  const entries = readAuthEntries()
  const oauthEntry = ctx.credentialName
    ? pickNamed(entries, OPENCODE_CONSOLE_OAUTH.serviceId, ctx.credentialName)
    : defaultEntry(entries, OPENCODE_CONSOLE_OAUTH.serviceId, OPENCODE_CONSOLE_OAUTH.displayName)
  const apiKeyEntry = ctx.credentialName
    ? pickNamed(entries, OPENCODE_API_KEY_AUTH.serviceId, ctx.credentialName)
    : defaultEntry(entries, OPENCODE_API_KEY_AUTH.serviceId, OPENCODE_API_KEY_AUTH.displayName)
  const envKey = str(process.env["OPENCODE_API_KEY"])

  if (ctx.authKind === "oauth") {
    const token = str(oauthEntry?.secrets?.accessToken)
    return token ? { token, authKind: "oauth", orgID: str(oauthEntry?.secrets?.orgID) } : null
  }
  if (ctx.authKind === "api-key") {
    const key = str(apiKeyEntry?.secrets?.apiKey) ?? envKey
    return key ? { token: key, authKind: "api-key" } : null
  }

  if (ctx.credentialName) {
    const oauthToken = str(oauthEntry?.secrets?.accessToken)
    if (oauthToken)
      return { token: oauthToken, authKind: "oauth", orgID: str(oauthEntry?.secrets?.orgID) }
    const key = str(apiKeyEntry?.secrets?.apiKey)
    return key ? { token: key, authKind: "api-key" } : null
  }

  const oauthToken = str(oauthEntry?.secrets?.accessToken)
  if (oauthToken)
    return { token: oauthToken, authKind: "oauth", orgID: str(oauthEntry?.secrets?.orgID) }
  const key = str(apiKeyEntry?.secrets?.apiKey) ?? envKey
  if (key) return { token: key, authKind: "api-key" }
  return null
}

// ---------------------------------------------------------------------------
// Fetch (cache-only) and prime (network warmup)
// ---------------------------------------------------------------------------

function isFresh(): boolean {
  return cache !== null && Date.now() - cache.at < FRESHNESS_MS
}

/**
 * Cache-only session metadata for the status bar.
 *
 * Returns the cached Go windows with no network call. When the cache is stale
 * and a credential exists, it kicks a background re-prime (fire-and-forget).
 * Cold cache, or no credential, returns `{}` and the footer keeps its context
 * bar only.
 */
export async function fetchOpencodeGoSessionInfo(
  ctx: ProviderSessionContext,
): Promise<ProviderSessionInfo | null> {
  if (ctx.signal?.aborted) return {}
  if (!cache) return {}
  if (!isFresh()) {
    // Stale: refresh in the background. Never await network on this path.
    void primeOpencodeGoSessionInfo(ctx).catch(() => {})
  }
  if (cache.windows.length === 0) return {}
  return { quota: { windows: cache.windows } }
}

let inFlightPrime: Promise<void> | null = null

/** Test-only: clear the in-flight prime promise so a new prime can start. */
export function _resetOpencodeGoPrimeInFlight(): void {
  inFlightPrime = null
}

async function requestUsage(
  networkClient: NetworkClient | undefined,
  cred: ResolvedGoCredential,
  signal: AbortSignal,
): Promise<unknown> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${cred.token}`,
    accept: "application/json",
  }
  if (cred.orgID) headers["x-opencode-org-id"] = cred.orgID

  let response: NetworkResponse | Response
  if (networkClient) {
    response = await networkClient.request({
      label: "opencode-go.quota",
      method: "GET",
      url: OPENCODE_GO_USAGE_URL,
      headers,
      signal,
    })
  } else {
    response = await fetch(OPENCODE_GO_USAGE_URL, { headers, signal })
  }
  if (!response.ok) return undefined
  const text = await response.text()
  if (!text) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/**
 * Warm the Go quota cache from the usage endpoint.
 *
 * Never throws. Self-deduplicates concurrent callers. A successful response
 * replaces the cache, including 403 (workspace not on Go) which clears it.
 * Network failures keep the last snapshot so the footer does not blank.
 */
export function primeOpencodeGoSessionInfo(ctx: ProviderSessionContext): Promise<void> {
  if (inFlightPrime) return inFlightPrime
  if (isFresh()) return Promise.resolve()

  const work = (async () => {
    const cred = resolveCredential(ctx)
    if (!cred) return
    const networkClient = ctx.networkClient as NetworkClient | undefined
    const signal: AbortSignal = ctx.signal
      ? AbortSignal.any([ctx.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
      : AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    try {
      const body = await requestUsage(networkClient, cred, signal)
      if (body === undefined) {
        // 403/401 or a non-2xx status: the workspace has no Go allowance.
        cache = { windows: [], at: Date.now() }
        return
      }
      cache = { windows: parseGoUsageWindows(body), at: Date.now() }
    } catch {
      // Network failure: keep the last snapshot.
    }
  })()

  inFlightPrime = work.finally(() => {
    inFlightPrime = null
  })
  return inFlightPrime
}
