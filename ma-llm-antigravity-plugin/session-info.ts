/**
 * Session metadata for the status bar.
 *
 * Two sources, both cheap:
 *
 * 1. Usage of this process, accumulated from the final `message_delta` of each
 *    stream, so the footer shows real token totals.
 * 2. The plan quota windows, from `retrieveUserQuotaSummary`. That call spends
 *    no inference quota, and the result is cached for 60 s.
 *
 * `fetchSessionInfo` itself makes no network call, as the host contract
 * requires. `primeSessionInfo` is the background probe that fills the cache.
 *
 * The host primes only one time, at boot. So when `fetchSessionInfo` finds a
 * stale cache (older than the TTL, or a window whose reset time is past), it
 * starts a background re-prime with the context of the boot prime, and it
 * returns the old snapshot at once. The next redraw shows the new data.
 * Without this, the footer showed the boot snapshot for the full session.
 *
 * @module llm/providers/antigravity/session-info
 */

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import type { ProviderAuth } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type { NetworkClient } from "@minimal-agent/core/plugin-api/net/types"
import { parseJsonc } from "@minimal-agent/core/plugin-api/utils/jsonc"

// Cycle with account-plan.ts is safe: each side reads the other at call time.
import { fetchNetworkClient } from "./account-plan.ts"
import { type AntigravitySecrets, isExpired, readAntigravitySecrets } from "./auth.ts"
import type {
  ProviderSessionContext,
  ProviderSessionInfo,
  QuotaWindow,
} from "./lib/provider-plugin.ts"
import { fetchQuotaSummary, type QuotaSummaryResponse } from "./live-models.ts"
import { ANTIGRAVITY_CREDENTIAL_NAME, ANTIGRAVITY_SERVICE_ID } from "./wire-constants.ts"

/** Accumulated usage of this process. */
let sessionUsage: { inputTokens: number; outputTokens: number; at: number } | null = null

/** Each account owns its snapshot, pending request and retry timer. */
interface QuotaState {
  ctx: ProviderSessionContext
  cache?: { at: number; info: ProviderSessionInfo }
  pending?: Promise<void>
  lastAttempt: number
}

const accounts = new Map<string, QuotaState>()
let activeKey = ""

function quotaKey(ctx: ProviderSessionContext): string {
  return JSON.stringify([ctx.authKind ?? "oauth", ctx.credentialName ?? null])
}

/** Cache lifetime of the quota probe. */
const QUOTA_TTL_MS = 60_000

/** Upper bound on a cold-start quota probe. */
const PRIME_TIMEOUT_MS = 15_000

interface StoredAuthEntry {
  id?: string
  name?: string
  secrets?: Record<string, string>
}

interface StoredAuthFile {
  entries?: StoredAuthEntry[]
}

/** Add one response's usage to the process totals. Non-throwing. */
export function accumulateAntigravityUsage(usage: {
  inputTokens: number
  outputTokens: number
}): void {
  if (!sessionUsage) {
    sessionUsage = { ...usage, at: Date.now() }
    return
  }
  sessionUsage.inputTokens += usage.inputTokens
  sessionUsage.outputTokens += usage.outputTokens
  sessionUsage.at = Date.now()
}

/** Read the accumulated usage of this process. */
export function getAntigravitySessionUsage(): typeof sessionUsage {
  return sessionUsage
}

/** Reset the accumulated usage. Tests call this between cases. */
export function clearAntigravitySessionUsage(): void {
  sessionUsage = null
  accounts.clear()
  activeKey = ""
}

/** Resolve the host auth store path. */
function authStorePath(): string {
  const override = process.env.MINIMAL_AGENT_AUTH_FILE?.trim()
  if (override) return override
  const home = process.env.MINIMAL_AGENT_HOME?.trim() || join(homedir(), ".minimal-agent")
  return join(home, "auth.jsonc")
}

/** Read one stored Antigravity OAuth credential, and its name, from `auth.jsonc`. */
function readStoredSecrets(
  credentialName?: string,
): { name?: string; secrets: AntigravitySecrets } | null {
  try {
    const raw = readFileSync(authStorePath(), "utf8")
    const parsed = parseJsonc(raw) as StoredAuthFile | null
    const entries = (parsed?.entries ?? []).filter((e) => e.id === ANTIGRAVITY_SERVICE_ID)
    if (entries.length === 0) return null
    const selected = credentialName
      ? entries.find((e) => e.name === credentialName)
      : (entries.find((e) => e.name === ANTIGRAVITY_CREDENTIAL_NAME) ?? entries[0])
    if (!selected?.secrets) return null
    const secrets = readAntigravitySecrets(selected.secrets)
    return secrets ? { name: selected.name, secrets } : null
  } catch {
    return null
  }
}

/** Combine an optional caller abort signal with the cold-start timeout. */
function primeSignal(caller?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(PRIME_TIMEOUT_MS)
  return caller ? AbortSignal.any([caller, timeout]) : timeout
}

/** Start `work` and wait for it until `signal` aborts. `work` itself continues. */
export async function untilAborted<T>(
  work: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return work()
  signal.throwIfAborted()
  const { promise: aborted, reject } = Promise.withResolvers<never>()
  const onAbort = (): void => reject(signal.reason)
  signal.addEventListener("abort", onAbort, { once: true })
  try {
    return await Promise.race([work(), aborted])
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}

/**
 * Resolve token and optional project for the cold-start quota probe.
 *
 * An expired token goes through the refresh of the host, which holds the lock
 * of the credential and stores the new token (todo 030). The probe never
 * sends its own refresh request. With a host that has no such refresh, there
 * is no quota data until the next model request refreshes the token.
 */
async function resolvePrimeTarget(
  ctx: ProviderSessionContext,
  auth: ProviderAuth | undefined,
  signal: AbortSignal,
  nowMs: number,
): Promise<{ token: string; project?: string } | null> {
  if (auth) {
    const token = auth.kind === "oauth" ? auth.token : auth.kind === "api-key" ? auth.key : ""
    return token ? { token } : null
  }
  if (ctx.authKind === "api-key") return null
  const stored = readStoredSecrets(ctx.credentialName)
  if (!stored) return null
  const { name, secrets } = stored
  if (!isExpired(secrets, nowMs)) {
    return { token: secrets.accessToken, ...(secrets.project ? { project: secrets.project } : {}) }
  }
  const refresh = ctx.refreshStoredOAuth
  if (!refresh || !name) return null
  const refreshed = await untilAborted(() => refresh(name), signal)
  if (!refreshed) return null
  // A login during the refresh can put a different account in this entry. Use
  // only the project that is stored with this token. With no project, the
  // quota request finds the project of the token itself.
  const now = readStoredSecrets(name)?.secrets
  const same = now?.accessToken === refreshed.token
  return { token: refreshed.token, ...(same && now.project ? { project: now.project } : {}) }
}

/** Convert a quota bucket to a canonical window. The label is the bucket id. */
function toWindow(
  buckets: NonNullable<NonNullable<QuotaSummaryResponse["groups"]>[number]["buckets"]>,
  i: number,
): QuotaWindow | null {
  const b = buckets[i]
  if (!b) return null
  const remaining = typeof b.remainingFraction === "number" ? b.remainingFraction : 1
  const resetAt = b.resetTime ? Date.parse(b.resetTime) : undefined
  const id = b.bucketId ?? b.displayName ?? b.window ?? `window-${i + 1}`
  return {
    id,
    utilization: Math.max(0, Math.min(1, 1 - remaining)),
    ...(resetAt !== undefined && Number.isFinite(resetAt) ? { resetAtMs: resetAt } : {}),
  }
}

/** Convert a quota summary to a canonical session view. */
export function antigravitySessionInfoFromQuota(
  response: QuotaSummaryResponse,
  modelLabel?: string,
): ProviderSessionInfo {
  const windows: QuotaWindow[] = []
  for (const group of response.groups ?? []) {
    const buckets = group.buckets ?? []
    buckets.forEach((_, i) => {
      const w = toWindow(buckets, i)
      if (w) windows.push(w)
    })
  }
  return {
    ...(modelLabel ? { modelLabel } : {}),
    ...(windows.length > 0 ? { quota: { windows } } : {}),
  }
}

/**
 * Is the cached quota still good at `now`? False when the cache is empty,
 * older than {@link QUOTA_TTL_MS}, or when the reset time of a window is past.
 * A past reset means the shown utilization is wrong, whatever the cache age.
 */
function quotaIsFresh(quotaCache: QuotaState["cache"], now: number): boolean {
  if (!quotaCache) return false
  if (now - quotaCache.at >= QUOTA_TTL_MS) return false
  const windows = quotaCache.info.quota?.windows ?? []
  return !windows.some((w) => w.resetAtMs !== undefined && w.resetAtMs <= now)
}

/**
 * Start a background re-prime when the cache is stale. Never blocks and never
 * throws. It does nothing before the first prime, while a probe runs, or when
 * the last probe started less than {@link QUOTA_TTL_MS} before. The throttle
 * stops a failing backend from getting a request on each redraw.
 */
function maybeRefreshInBackground(state: QuotaState, ctx?: ProviderSessionContext): void {
  const now = Date.now()
  if (state.pending || ctx?.signal?.aborted || quotaIsFresh(state.cache, now)) return
  if (now - state.lastAttempt < QUOTA_TTL_MS) return
  // A refresh must not change the active account or reuse a slot timeout.
  void probe(state, { ...state.ctx, networkClient: ctx?.networkClient ?? state.ctx.networkClient })
}

/**
 * Read the cached plan quota. No network call on this path: a stale cache
 * starts a background re-prime, and this read gives the old snapshot.
 */
export function fetchAntigravitySessionInfo(
  ctx?: ProviderSessionContext,
): ProviderSessionInfo | undefined {
  const key = ctx?.credentialName !== undefined || ctx?.authKind ? quotaKey(ctx) : activeKey
  const state = accounts.get(key)
  if (!state) return undefined
  maybeRefreshInBackground(state, ctx)
  return state.cache?.info
}

/**
 * Background probe: fill the quota cache from the backend.
 * Never throws. Resolves the stored OAuth credential when `auth` is omitted,
 * deduplicates concurrent probes, and falls back to `fetchNetworkClient`.
 */
export async function primeAntigravitySessionInfo(
  ctx: ProviderSessionContext,
  auth?: ProviderAuth,
): Promise<void> {
  if (ctx.signal?.aborted) return
  const { signal: _callerSignal, ...reusable } = ctx
  activeKey = quotaKey(ctx)
  const state: QuotaState = accounts.get(activeKey) ?? { ctx: reusable, lastAttempt: 0 }
  state.ctx = reusable
  accounts.set(activeKey, state)
  return probe(state, ctx, auth)
}

async function probe(
  state: QuotaState,
  ctx: ProviderSessionContext,
  auth?: ProviderAuth,
): Promise<void> {
  const now = Date.now()
  if (quotaIsFresh(state.cache, now)) return
  if (state.pending) return state.pending

  state.lastAttempt = now
  const run = (async () => {
    const networkClient = (ctx.networkClient as NetworkClient | undefined) ?? fetchNetworkClient
    const signal = primeSignal(ctx.signal)
    try {
      const target = await resolvePrimeTarget(ctx, auth, signal, now)
      if (!target) return
      const response = await fetchQuotaSummary({
        token: target.token,
        ...(target.project ? { project: target.project } : {}),
        networkClient,
        signal,
        nowMs: now,
      })
      state.cache = { at: Date.now(), info: antigravitySessionInfoFromQuota(response) }
    } catch {
      // A quota probe never breaks a session.
    }
  })()

  state.pending = run
  try {
    await run
  } finally {
    delete state.pending
  }
}
