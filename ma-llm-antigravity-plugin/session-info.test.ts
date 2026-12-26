/**
 * Tests for cold-start quota priming (`primeAntigravitySessionInfo`),
 * stored-credential selection from `auth.jsonc`, and the background refresh
 * that `fetchSessionInfo` starts when the cached quota is stale.
 */

import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test"

import { AuthStore, resetDefaultAuthStoreForTests } from "@minimal-agent/core/host/auth-store"
import { clearModelRegistry, clearProviderRegistry } from "@minimal-agent/core/host/model-registry"
import { defaultNetworkClient } from "@minimal-agent/core/host/network"
import {
  clearProviderPlugins,
  registerProviderPlugin,
} from "@minimal-agent/core/host/provider-plugin"
import { primeProviderSessionInfo } from "@minimal-agent/core/host/provider-session"
import type { NetworkClient, NetworkResponse } from "@minimal-agent/core/plugin-api/net/types"
import { registerTestProvider } from "@minimal-agent/core/testing/provider-fixture"

import { antigravityProviderPlugin } from "./adapter.ts"
import { antigravitySecretsToBag } from "./auth.ts"
import { clearAntigravityLiveModelsCache } from "./live-models.ts"
import {
  accumulateAntigravityUsage,
  clearAntigravitySessionUsage,
  fetchAntigravitySessionInfo,
  getAntigravitySessionUsage,
  primeAntigravitySessionInfo,
} from "./session-info.ts"
import { ANTIGRAVITY_CREDENTIAL_NAME, ANTIGRAVITY_SERVICE_ID } from "./wire-constants.ts"

const dirs: string[] = []
const prevHome = process.env.MINIMAL_AGENT_HOME
const prevAuthFile = process.env.MINIMAL_AGENT_AUTH_FILE

const QUOTA_BODY = {
  groups: [
    {
      displayName: "Gemini Models",
      buckets: [
        {
          bucketId: "gemini-5h",
          remainingFraction: 0.75,
          resetTime: "2030-01-02T03:04:05Z",
        },
      ],
    },
  ],
}

interface SeenRequest {
  url: string
  headers?: Record<string, string>
  body?: string
}

function makeAuthHome(entries: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-session-info-"))
  dirs.push(dir)
  writeFileSync(
    join(dir, "auth.jsonc"),
    `// test store\n${JSON.stringify({ entries }, null, 2)}\n`,
    "utf8",
  )
  return dir
}

function oauthEntry(
  name: string,
  opts: { accessToken: string; refreshToken?: string; expiresAt?: number; project?: string },
) {
  return {
    id: ANTIGRAVITY_SERVICE_ID,
    name,
    secrets: antigravitySecretsToBag({
      tokenType: "oauth",
      accessToken: opts.accessToken,
      refreshToken: opts.refreshToken ?? "refresh-1",
      expiresAt: opts.expiresAt ?? Date.now() + 3_600_000,
      ...(opts.project ? { project: opts.project } : {}),
    }),
  }
}

function respond(status: number, body: unknown): NetworkResponse {
  const text = JSON.stringify(body)
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers({ "content-type": "application/json" }),
    body: new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(text))
        c.close()
      },
    }),
    transport: { id: "fake" },
    text: async () => text,
    json: async <T>() => body as T,
  }
}

function fakeNetwork(
  seen: SeenRequest[],
  opts: {
    quotaStatus?: number
    refreshAccessToken?: string
    delayMs?: number
    /** Quota body for each call, by order. The last body repeats. */
    quotaBodies?: unknown[]
  } = {},
): NetworkClient {
  return {
    async request(input) {
      seen.push({
        url: input.url,
        headers: input.headers,
        body: typeof input.body === "string" ? input.body : undefined,
      })
      if (opts.delayMs) await Bun.sleep(opts.delayMs)
      if (input.url.includes("oauth2.googleapis.com/token")) {
        return respond(200, {
          access_token: opts.refreshAccessToken ?? "fresh-token",
          expires_in: 3600,
        })
      }
      if (input.url.includes(":loadCodeAssist")) {
        return respond(200, { cloudaicompanionProject: "aicode-consumers" })
      }
      if (input.url.includes(":retrieveUserQuotaSummary")) {
        const bodies = opts.quotaBodies ?? [QUOTA_BODY]
        const n = seen.filter((r) => r.url.includes(":retrieveUserQuotaSummary")).length
        return respond(opts.quotaStatus ?? 200, bodies[Math.min(n - 1, bodies.length - 1)])
      }
      return respond(404, {})
    },
  } as NetworkClient
}

beforeEach(() => {
  clearAntigravitySessionUsage()
  clearAntigravityLiveModelsCache()
  delete process.env.MINIMAL_AGENT_AUTH_FILE
})

afterEach(() => {
  setSystemTime()
  clearAntigravitySessionUsage()
  clearAntigravityLiveModelsCache()
  if (prevHome === undefined) delete process.env.MINIMAL_AGENT_HOME
  else process.env.MINIMAL_AGENT_HOME = prevHome
  if (prevAuthFile === undefined) delete process.env.MINIMAL_AGENT_AUTH_FILE
  else process.env.MINIMAL_AGENT_AUTH_FILE = prevAuthFile
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("primeAntigravitySessionInfo", () => {
  test("reads the stored OAuth credential through antigravityProviderPlugin.primeSessionInfo", async () => {
    process.env.MINIMAL_AGENT_HOME = makeAuthHome([
      oauthEntry(ANTIGRAVITY_CREDENTIAL_NAME, { accessToken: "tok-default" }),
    ])
    const seen: SeenRequest[] = []

    await antigravityProviderPlugin.primeSessionInfo?.({
      modelId: "gemini-4-neon",
      networkClient: fakeNetwork(seen),
    })

    const info = fetchAntigravitySessionInfo()
    expect(info?.quota?.windows).toEqual([
      {
        id: "gemini-5h",
        utilization: 0.25,
        resetAtMs: Date.UTC(2030, 0, 2, 3, 4, 5),
      },
    ])
    const quotaCall = seen.find((r) => r.url.includes(":retrieveUserQuotaSummary"))
    expect(quotaCall?.headers?.authorization).toBe("Bearer tok-default")
  })

  test("honors ctx.credentialName and never falls back to entries[0] on a miss", async () => {
    process.env.MINIMAL_AGENT_HOME = makeAuthHome([
      oauthEntry("First", { accessToken: "tok-first", project: "proj-1" }),
      oauthEntry("Work", { accessToken: "tok-work", project: "proj-2" }),
    ])

    const seenHit: SeenRequest[] = []
    await primeAntigravitySessionInfo({
      modelId: "gemini-4-neon",
      credentialName: "Work",
      networkClient: fakeNetwork(seenHit),
    })
    expect(
      seenHit.find((r) => r.url.includes(":retrieveUserQuotaSummary"))?.headers?.authorization,
    ).toBe("Bearer tok-work")

    clearAntigravitySessionUsage()
    const seenMiss: SeenRequest[] = []
    await primeAntigravitySessionInfo({
      modelId: "gemini-4-neon",
      credentialName: "Missing",
      networkClient: fakeNetwork(seenMiss),
    })
    expect(seenMiss).toEqual([])
    expect(fetchAntigravitySessionInfo()).toBeUndefined()
  })

  test("skips priming when ctx.authKind is api-key", async () => {
    process.env.MINIMAL_AGENT_HOME = makeAuthHome([
      oauthEntry(ANTIGRAVITY_CREDENTIAL_NAME, { accessToken: "tok-oauth" }),
    ])
    const seen: SeenRequest[] = []

    await primeAntigravitySessionInfo({
      modelId: "gemini-4-neon",
      authKind: "api-key",
      networkClient: fakeNetwork(seen),
    })

    expect(seen).toEqual([])
    expect(fetchAntigravitySessionInfo()).toBeUndefined()
  })

  test("uses the refresh of the host for an expired stored OAuth access token", async () => {
    process.env.MINIMAL_AGENT_HOME = makeAuthHome([
      oauthEntry(ANTIGRAVITY_CREDENTIAL_NAME, {
        accessToken: "expired-tok",
        refreshToken: "refresh-expired",
        expiresAt: Date.now() - 10_000,
        project: "aicode-consumers",
      }),
    ])
    const seen: SeenRequest[] = []
    const names: string[] = []

    await primeAntigravitySessionInfo({
      modelId: "gemini-4-neon",
      networkClient: fakeNetwork(seen),
      refreshStoredOAuth: async (name) => {
        names.push(name)
        return { token: "refreshed-tok" }
      },
    })

    expect(names).toEqual([ANTIGRAVITY_CREDENTIAL_NAME])
    // The probe sends no refresh request of its own.
    expect(seen.some((r) => r.url.includes("oauth2.googleapis.com/token"))).toBe(false)
    const quotaCall = seen.find((r) => r.url.includes(":retrieveUserQuotaSummary"))
    expect(quotaCall?.headers?.authorization).toBe("Bearer refreshed-tok")
    expect(fetchAntigravitySessionInfo()?.quota?.windows).toHaveLength(1)
  })

  test("never sends the project of the old account with the token of a new login", async () => {
    const entry = (accessToken: string, project: string, expiresAt?: number) =>
      oauthEntry(ANTIGRAVITY_CREDENTIAL_NAME, { accessToken, project, expiresAt })
    const probe = async (stored: unknown, token: string): Promise<SeenRequest[]> => {
      clearAntigravitySessionUsage()
      clearAntigravityLiveModelsCache()
      const dir = makeAuthHome([entry("a-old", "proj-a", 1)])
      process.env.MINIMAL_AGENT_HOME = dir
      const seen: SeenRequest[] = []
      await primeAntigravitySessionInfo({
        modelId: "gemini-4-neon",
        networkClient: fakeNetwork(seen),
        refreshStoredOAuth: async () => {
          // A login writes the entry while the refresh runs.
          writeFileSync(join(dir, "auth.jsonc"), JSON.stringify({ entries: [stored] }))
          return { token }
        },
      })
      return seen
    }

    // The host gives the token of the new login B.
    const b = await probe(entry("b-tok", "proj-b"), "b-tok")
    expect(b).toHaveLength(1)
    expect(b[0]?.headers?.authorization).toBe("Bearer b-tok")
    expect(b[0]?.body).toContain("proj-b")

    // The login came after the refresh: the token and the entry do not agree,
    // so the backend gives the project of the token.
    const late = await probe(entry("b-tok", "proj-b"), "a-new")
    expect(late.map((r) => new URL(r.url).pathname.split(":")[1])).toEqual([
      "loadCodeAssist",
      "retrieveUserQuotaSummary",
    ])
    expect(late.every((r) => r.headers?.authorization === "Bearer a-new")).toBe(true)
    expect(JSON.stringify(late)).not.toContain("proj-")
  })

  test("sends nothing and never throws when an expired token cannot be refreshed", async () => {
    process.env.MINIMAL_AGENT_HOME = makeAuthHome([
      oauthEntry(ANTIGRAVITY_CREDENTIAL_NAME, { accessToken: "old", expiresAt: 1 }),
    ])
    const seen: SeenRequest[] = []
    const ctx = { modelId: "gemini-4-neon", networkClient: fakeNetwork(seen) }

    // An older host with no refresh function.
    await primeAntigravitySessionInfo(ctx)
    await primeAntigravitySessionInfo({ ...ctx, refreshStoredOAuth: async () => null })
    await primeAntigravitySessionInfo({
      ...ctx,
      refreshStoredOAuth: async () => {
        throw new Error("refresh failed")
      },
    })

    expect(seen).toEqual([])
    expect(fetchAntigravitySessionInfo()).toBeUndefined()
  })

  test("an abort ends the wait for a refresh that hangs", async () => {
    process.env.MINIMAL_AGENT_HOME = makeAuthHome([
      oauthEntry(ANTIGRAVITY_CREDENTIAL_NAME, { accessToken: "old", expiresAt: 1 }),
    ])
    const seen: SeenRequest[] = []
    const ac = new AbortController()
    const probe = primeAntigravitySessionInfo({
      modelId: "gemini-4-neon",
      signal: ac.signal,
      networkClient: fakeNetwork(seen),
      refreshStoredOAuth: () => new Promise(() => {}),
    })
    ac.abort()
    await probe
    expect(seen).toEqual([])
  })

  test("deduplicates concurrent calls and serves cached quota within TTL", async () => {
    process.env.MINIMAL_AGENT_HOME = makeAuthHome([
      oauthEntry(ANTIGRAVITY_CREDENTIAL_NAME, {
        accessToken: "tok-concurrent",
        project: "aicode-consumers",
      }),
    ])
    const seen: SeenRequest[] = []
    const client = fakeNetwork(seen, { delayMs: 25 })

    await Promise.all([
      primeAntigravitySessionInfo({ modelId: "gemini-4-neon", networkClient: client }),
      primeAntigravitySessionInfo({ modelId: "gemini-4-neon", networkClient: client }),
    ])
    await primeAntigravitySessionInfo({ modelId: "gemini-4-neon", networkClient: client })

    const quotaCalls = seen.filter((r) => r.url.includes(":retrieveUserQuotaSummary"))
    expect(quotaCalls).toHaveLength(1)
  })

  test("falls back to global fetch when ctx.networkClient is omitted", async () => {
    process.env.MINIMAL_AGENT_HOME = makeAuthHome([
      oauthEntry(ANTIGRAVITY_CREDENTIAL_NAME, {
        accessToken: "tok-fetch",
        project: "aicode-consumers",
      }),
    ])
    const originalFetch = globalThis.fetch
    const seenUrls: string[] = []
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      seenUrls.push(url)
      return new Response(JSON.stringify(QUOTA_BODY), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch

    try {
      await antigravityProviderPlugin.primeSessionInfo?.({ modelId: "gemini-4-neon" })
      expect(seenUrls.some((u) => u.includes(":retrieveUserQuotaSummary"))).toBe(true)
      expect(fetchAntigravitySessionInfo()?.quota?.windows).toHaveLength(1)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("never throws when auth store is missing or backend returns 500", async () => {
    process.env.MINIMAL_AGENT_HOME = join(tmpdir(), "agy-missing-dir-does-not-exist")
    await primeAntigravitySessionInfo({ modelId: "gemini-4-neon" })
    expect(fetchAntigravitySessionInfo()).toBeUndefined()

    process.env.MINIMAL_AGENT_HOME = makeAuthHome([
      oauthEntry(ANTIGRAVITY_CREDENTIAL_NAME, {
        accessToken: "tok-500",
        project: "aicode-consumers",
      }),
    ])
    const seen: SeenRequest[] = []
    await primeAntigravitySessionInfo({
      modelId: "gemini-4-neon",
      networkClient: fakeNetwork(seen, { quotaStatus: 500 }),
    })
    expect(fetchAntigravitySessionInfo()).toBeUndefined()
  })
})

/** A fixed start time, before the 2030 reset time of {@link QUOTA_BODY}. */
const T0 = Date.UTC(2029, 5, 1, 12, 0, 0)
/** Past the 60 s cache lifetime. */
const AFTER_TTL = 61_000

/** A quota body with one bucket. */
function quotaBody(remainingFraction: number, resetTime = "2030-01-02T03:04:05Z") {
  return {
    groups: [{ buckets: [{ bucketId: "gemini-5h", remainingFraction, resetTime }] }],
  }
}

/** The number of quota calls that the fake network saw. */
function quotaCalls(seen: SeenRequest[]): number {
  return seen.filter((r) => r.url.includes(":retrieveUserQuotaSummary")).length
}

/** Wait on real time until `cond` is true. Fake system time does not stop it. */
async function until(cond: () => boolean, label: string, ms = 2_000): Promise<void> {
  const end = performance.now() + ms
  while (!cond()) {
    if (performance.now() > end) throw new Error(`timed out: ${label}`)
    await Bun.sleep(1)
  }
}

/** Let a background probe that started finish. */
async function settle(): Promise<void> {
  await Bun.sleep(20)
}

/** The utilization of the first cached window, with no network side effect. */
function cachedUtilization(info = fetchAntigravitySessionInfo()): number | undefined {
  return info?.quota?.windows[0]?.utilization
}

/** Read the way the quota-status slot does: through the plugin seam. */
async function slotRead(ctx: { signal?: AbortSignal; networkClient?: NetworkClient } = {}) {
  return antigravityProviderPlugin.fetchSessionInfo?.({ modelId: "gemini-4-neon", ...ctx })
}

function primeHome(): void {
  process.env.MINIMAL_AGENT_HOME = makeAuthHome([
    oauthEntry(ANTIGRAVITY_CREDENTIAL_NAME, {
      accessToken: "tok-refresh",
      project: "aicode-consumers",
    }),
  ])
}

describe("fetchAntigravitySessionInfo background refresh", () => {
  test("REGRESSION: a stale cache refreshes in the background, so the footer does not keep the boot snapshot", async () => {
    setSystemTime(new Date(T0))
    primeHome()
    const seen: SeenRequest[] = []
    const client = fakeNetwork(seen, { quotaBodies: [quotaBody(0.75), quotaBody(0.1)] })

    await antigravityProviderPlugin.primeSessionInfo?.({
      modelId: "gemini-4-neon",
      networkClient: client,
    })
    expect(cachedUtilization()).toBe(0.25)
    expect(quotaCalls(seen)).toBe(1)

    setSystemTime(new Date(T0 + AFTER_TTL))
    // The read does not wait for the network: it gives the old snapshot.
    const first = await slotRead()
    expect(first?.quota?.windows[0]?.utilization).toBe(0.25)
    expect(quotaCalls(seen)).toBe(2)

    await until(() => cachedUtilization() === 0.9, "refreshed utilization")
    expect(quotaCalls(seen)).toBe(2)
  })

  test("a read within the TTL makes no network call", async () => {
    setSystemTime(new Date(T0))
    primeHome()
    const seen: SeenRequest[] = []
    await primeAntigravitySessionInfo({
      modelId: "gemini-4-neon",
      networkClient: fakeNetwork(seen),
    })

    setSystemTime(new Date(T0 + 59_000))
    for (let i = 0; i < 5; i++) await slotRead()
    await settle()

    expect(quotaCalls(seen)).toBe(1)
    expect(cachedUtilization()).toBe(0.25)
  })

  test("a read before any prime stays cache-only and gives undefined", async () => {
    primeHome()
    const seen: SeenRequest[] = []

    expect(await slotRead({ networkClient: fakeNetwork(seen) })).toBeNull()
    expect(fetchAntigravitySessionInfo()).toBeUndefined()
    await settle()

    expect(seen).toEqual([])
  })

  test("a window whose reset time is past refreshes before the TTL ends", async () => {
    setSystemTime(new Date(T0))
    primeHome()
    const seen: SeenRequest[] = []
    const resetSoon = new Date(T0 + 5_000).toISOString()
    const client = fakeNetwork(seen, {
      quotaBodies: [quotaBody(0.2, resetSoon), quotaBody(1)],
    })
    await primeAntigravitySessionInfo({ modelId: "gemini-4-neon", networkClient: client })
    expect(cachedUtilization()).toBe(0.8)

    // The TTL blocks a re-prime here: the last probe started 3 s ago.
    setSystemTime(new Date(T0 + 3_000))
    await slotRead()
    await settle()
    expect(quotaCalls(seen)).toBe(1)

    // Reset time past and throttle window past: the probe runs.
    setSystemTime(new Date(T0 + AFTER_TTL))
    await slotRead()
    await until(() => cachedUtilization() === 0, "reset utilization")
    expect(quotaCalls(seen)).toBe(2)
  })

  test("a past reset time also makes a direct prime fetch again", async () => {
    setSystemTime(new Date(T0))
    primeHome()
    const seen: SeenRequest[] = []
    const client = fakeNetwork(seen, {
      quotaBodies: [quotaBody(0.2, new Date(T0 + 1_000).toISOString()), quotaBody(1)],
    })
    await primeAntigravitySessionInfo({ modelId: "gemini-4-neon", networkClient: client })

    setSystemTime(new Date(T0 + 2_000))
    await primeAntigravitySessionInfo({ modelId: "gemini-4-neon", networkClient: client })

    expect(quotaCalls(seen)).toBe(2)
    expect(cachedUtilization()).toBe(0)
  })

  test("a window with no reset time stays fresh until the TTL", async () => {
    setSystemTime(new Date(T0))
    primeHome()
    const seen: SeenRequest[] = []
    const noReset = { groups: [{ buckets: [{ bucketId: "flat", remainingFraction: 0.5 }] }] }
    await primeAntigravitySessionInfo({
      modelId: "gemini-4-neon",
      networkClient: fakeNetwork(seen, { quotaBodies: [noReset] }),
    })

    setSystemTime(new Date(T0 + 30_000))
    await slotRead()
    await settle()

    expect(quotaCalls(seen)).toBe(1)
    expect(fetchAntigravitySessionInfo()?.quota?.windows).toEqual([
      { id: "flat", utilization: 0.5 },
    ])
  })

  test("many reads during one probe start only one request", async () => {
    setSystemTime(new Date(T0))
    primeHome()
    const seen: SeenRequest[] = []
    const client = fakeNetwork(seen, {
      delayMs: 30,
      quotaBodies: [quotaBody(0.75), quotaBody(0.5)],
    })
    await primeAntigravitySessionInfo({ modelId: "gemini-4-neon", networkClient: client })

    setSystemTime(new Date(T0 + AFTER_TTL))
    await Promise.all(Array.from({ length: 10 }, () => slotRead()))
    await until(() => cachedUtilization() === 0.5, "refreshed utilization")

    expect(quotaCalls(seen)).toBe(2)
  })

  test("a failing backend gets at most one probe per TTL, not one per redraw", async () => {
    setSystemTime(new Date(T0))
    primeHome()
    const seen: SeenRequest[] = []
    await primeAntigravitySessionInfo({
      modelId: "gemini-4-neon",
      networkClient: fakeNetwork(seen, { quotaStatus: 500 }),
    })
    expect(quotaCalls(seen)).toBe(1)
    expect(fetchAntigravitySessionInfo()).toBeUndefined()

    setSystemTime(new Date(T0 + 10_000))
    await slotRead()
    await settle()
    expect(quotaCalls(seen)).toBe(1)

    setSystemTime(new Date(T0 + AFTER_TTL))
    await slotRead()
    await until(() => quotaCalls(seen) === 2, "second probe")
    await settle()

    setSystemTime(new Date(T0 + AFTER_TTL + 30_000))
    for (let i = 0; i < 5; i++) await slotRead()
    await settle()
    expect(quotaCalls(seen)).toBe(2)

    setSystemTime(new Date(T0 + 2 * AFTER_TTL))
    await slotRead()
    await until(() => quotaCalls(seen) === 3, "third probe")
    await settle()
    expect(fetchAntigravitySessionInfo()).toBeUndefined()
  })

  test("the re-prime uses the credential that the boot prime selected", async () => {
    setSystemTime(new Date(T0))
    process.env.MINIMAL_AGENT_HOME = makeAuthHome([
      oauthEntry("First", { accessToken: "tok-first", project: "proj-1" }),
      oauthEntry("Work", { accessToken: "tok-work", project: "proj-2" }),
    ])
    const seen: SeenRequest[] = []
    await primeAntigravitySessionInfo({
      modelId: "gemini-4-neon",
      credentialName: "Work",
      networkClient: fakeNetwork(seen, { quotaBodies: [quotaBody(0.75), quotaBody(0.4)] }),
    })

    setSystemTime(new Date(T0 + AFTER_TTL))
    await slotRead()
    await until(() => cachedUtilization() === 0.6, "refreshed utilization")

    const auths = seen
      .filter((r) => r.url.includes(":retrieveUserQuotaSummary"))
      .map((r) => r.headers?.authorization)
    expect(auths).toEqual(["Bearer tok-work", "Bearer tok-work"])
  })

  test("an api-key session never starts a background probe", async () => {
    setSystemTime(new Date(T0))
    primeHome()
    const seen: SeenRequest[] = []
    const client = fakeNetwork(seen)
    await primeAntigravitySessionInfo({
      modelId: "gemini-4-neon",
      authKind: "api-key",
      networkClient: client,
    })

    setSystemTime(new Date(T0 + AFTER_TTL))
    await slotRead({ networkClient: client })
    await settle()

    expect(seen).toEqual([])
  })

  test("the network client of the read replaces the remembered one", async () => {
    setSystemTime(new Date(T0))
    primeHome()
    const bootSeen: SeenRequest[] = []
    await primeAntigravitySessionInfo({
      modelId: "gemini-4-neon",
      networkClient: fakeNetwork(bootSeen),
    })

    setSystemTime(new Date(T0 + AFTER_TTL))
    const readSeen: SeenRequest[] = []
    await slotRead({ networkClient: fakeNetwork(readSeen, { quotaBodies: [quotaBody(0.3)] }) })
    await until(() => cachedUtilization() === 0.7, "refreshed utilization")

    expect(quotaCalls(bootSeen)).toBe(1)
    expect(quotaCalls(readSeen)).toBe(1)
  })

  test("a read with an aborted signal starts no probe", async () => {
    setSystemTime(new Date(T0))
    primeHome()
    const seen: SeenRequest[] = []
    await primeAntigravitySessionInfo({
      modelId: "gemini-4-neon",
      networkClient: fakeNetwork(seen),
    })

    setSystemTime(new Date(T0 + AFTER_TTL))
    const ac = new AbortController()
    ac.abort()
    expect(
      cachedUtilization(
        fetchAntigravitySessionInfo({ modelId: "gemini-4-neon", signal: ac.signal }),
      ),
    ).toBe(0.25)
    await settle()

    expect(quotaCalls(seen)).toBe(1)
  })

  test("the slot abort signal does not cancel the background probe", async () => {
    setSystemTime(new Date(T0))
    primeHome()
    const seen: SeenRequest[] = []
    const client = fakeNetwork(seen, {
      delayMs: 30,
      quotaBodies: [quotaBody(0.75), quotaBody(0.2)],
    })
    await primeAntigravitySessionInfo({ modelId: "gemini-4-neon", networkClient: client })

    setSystemTime(new Date(T0 + AFTER_TTL))
    const ac = new AbortController()
    await slotRead({ signal: ac.signal })
    ac.abort()

    await until(() => cachedUtilization() === 0.8, "refreshed utilization")
    expect(quotaCalls(seen)).toBe(2)
  })

  test("the boot abort signal is not kept for later re-primes", async () => {
    setSystemTime(new Date(T0))
    primeHome()
    const seen: SeenRequest[] = []
    const boot = new AbortController()
    await primeAntigravitySessionInfo({
      modelId: "gemini-4-neon",
      signal: boot.signal,
      networkClient: fakeNetwork(seen, { quotaBodies: [quotaBody(0.75), quotaBody(0.45)] }),
    })
    boot.abort()

    setSystemTime(new Date(T0 + AFTER_TTL))
    await slotRead()
    await until(() => cachedUtilization() === 0.55, "refreshed utilization")
    expect(quotaCalls(seen)).toBe(2)
  })

  test("clearAntigravitySessionUsage forgets the remembered prime context", async () => {
    setSystemTime(new Date(T0))
    primeHome()
    const seen: SeenRequest[] = []
    const client = fakeNetwork(seen)
    await primeAntigravitySessionInfo({ modelId: "gemini-4-neon", networkClient: client })

    clearAntigravitySessionUsage()
    setSystemTime(new Date(T0 + AFTER_TTL))
    expect(await slotRead({ networkClient: client })).toBeNull()
    await settle()

    expect(quotaCalls(seen)).toBe(1)
  })
})

test("a late response cannot replace the quota of a new credential", async () => {
  process.env.MINIMAL_AGENT_HOME = makeAuthHome([
    oauthEntry("A", { accessToken: "one", project: "p" }),
    oauthEntry("B", { accessToken: "two", project: "p" }),
  ])
  const a = { modelId: "m", credentialName: "A" }
  const b = { modelId: "m", credentialName: "B" }
  const slow = primeAntigravitySessionInfo({
    ...a,
    networkClient: fakeNetwork([], { delayMs: 30 }),
  })
  await primeAntigravitySessionInfo({
    ...b,
    networkClient: fakeNetwork([], { quotaBodies: [quotaBody(0.5)] }),
  })
  await slow
  expect(fetchAntigravitySessionInfo(b)?.quota?.windows[0]?.utilization).toBe(0.5)
  expect(fetchAntigravitySessionInfo(a)?.quota?.windows[0]?.utilization).toBe(0.25)
  await primeAntigravitySessionInfo({ modelId: "m", credentialName: "missing" })
  expect(fetchAntigravitySessionInfo()).toBeUndefined()
})

describe("primeAntigravitySessionInfo with explicit auth", () => {
  test("uses the OAuth token of the auth argument and reads no store", async () => {
    process.env.MINIMAL_AGENT_HOME = join(tmpdir(), "agy-missing-dir-does-not-exist")
    const seen: SeenRequest[] = []
    await primeAntigravitySessionInfo(
      { modelId: "gemini-4-neon", networkClient: fakeNetwork(seen) },
      { kind: "oauth", token: "tok-explicit" } as Parameters<typeof primeAntigravitySessionInfo>[1],
    )

    const quotaCall = seen.find((r) => r.url.includes(":retrieveUserQuotaSummary"))
    expect(quotaCall?.headers?.authorization).toBe("Bearer tok-explicit")
    expect(fetchAntigravitySessionInfo()?.quota?.windows).toHaveLength(1)
  })

  test("uses the key of an api-key auth argument", async () => {
    const seen: SeenRequest[] = []
    await primeAntigravitySessionInfo(
      { modelId: "gemini-4-neon", networkClient: fakeNetwork(seen) },
      { kind: "api-key", key: "key-explicit" } as Parameters<typeof primeAntigravitySessionInfo>[1],
    )

    const quotaCall = seen.find((r) => r.url.includes(":retrieveUserQuotaSummary"))
    expect(quotaCall?.headers?.authorization).toBe("Bearer key-explicit")
  })

  test("an auth argument with no token makes no request", async () => {
    const seen: SeenRequest[] = []
    await primeAntigravitySessionInfo(
      { modelId: "gemini-4-neon", networkClient: fakeNetwork(seen) },
      { kind: "oauth", token: "" } as Parameters<typeof primeAntigravitySessionInfo>[1],
    )

    expect(seen).toEqual([])
    expect(fetchAntigravitySessionInfo()).toBeUndefined()
  })
})

describe("accumulateAntigravityUsage", () => {
  test("starts empty, then adds each response to the process totals", () => {
    expect(getAntigravitySessionUsage()).toBeNull()

    setSystemTime(new Date(T0))
    accumulateAntigravityUsage({ inputTokens: 100, outputTokens: 20 })
    expect(getAntigravitySessionUsage()).toEqual({ inputTokens: 100, outputTokens: 20, at: T0 })

    setSystemTime(new Date(T0 + 5_000))
    accumulateAntigravityUsage({ inputTokens: 50, outputTokens: 7 })
    expect(getAntigravitySessionUsage()).toEqual({
      inputTokens: 150,
      outputTokens: 27,
      at: T0 + 5_000,
    })

    clearAntigravitySessionUsage()
    expect(getAntigravitySessionUsage()).toBeNull()
  })
})

/**
 * The full path with the real refresh of core: its lock and its store
 * (todo 030). The store is a temporary file with made accounts, and the
 * default network client is replaced, so no request leaves this process.
 */
describe("quota probe with an expired token and the refresh of core", () => {
  const MODEL = "agy-probe-model"

  function resetRegistries(): void {
    resetDefaultAuthStoreForTests()
    clearProviderPlugins()
    clearProviderRegistry()
    clearModelRegistry()
  }

  test("two probes at the same time send one refresh, and the new token is stored", async () => {
    const dir = makeAuthHome([
      oauthEntry(ANTIGRAVITY_CREDENTIAL_NAME, {
        accessToken: "expired-tok",
        refreshToken: "refresh-made-up",
        expiresAt: Date.now() - 10_000,
        project: "proj-1",
      }),
    ])
    process.env.MINIMAL_AGENT_HOME = dir
    process.env.MINIMAL_AGENT_AUTH_FILE = join(dir, "auth.jsonc")
    resetRegistries()
    registerTestProvider({ id: "antigravity", models: [{ id: MODEL }] })
    registerProviderPlugin(antigravityProviderPlugin)

    const refreshes: SeenRequest[] = []
    const tokenServer = fakeNetwork(refreshes, { refreshAccessToken: "new-tok", delayMs: 50 })
    const spy = spyOn(defaultNetworkClient, "request").mockImplementation(
      tokenServer.request as unknown as typeof defaultNetworkClient.request,
    )
    try {
      const seen: SeenRequest[] = []
      const networkClient = fakeNetwork(seen)
      // Two names of one credential: each probe has its own state, so only the
      // lock of core can stop the second refresh.
      const opts = { providerId: "antigravity", networkClient }
      await Promise.all([
        primeProviderSessionInfo(MODEL, opts),
        primeProviderSessionInfo(MODEL, { ...opts, credentialName: ANTIGRAVITY_CREDENTIAL_NAME }),
      ])

      expect(refreshes.map((r) => new URL(r.url).host)).toEqual(["oauth2.googleapis.com"])
      const quota = seen.filter((r) => r.url.includes(":retrieveUserQuotaSummary"))
      expect(quota.map((r) => r.headers?.authorization)).toEqual([
        "Bearer new-tok",
        "Bearer new-tok",
      ])

      const saved = new AuthStore({ path: join(dir, "auth.jsonc") }).getSecrets(
        ANTIGRAVITY_SERVICE_ID,
        ANTIGRAVITY_CREDENTIAL_NAME,
      )
      expect(saved).toMatchObject({
        accessToken: "new-tok",
        refreshToken: "refresh-made-up",
        project: "proj-1",
      })
      expect(saved?.expiresAt as number).toBeGreaterThan(Date.now())
      expect(readdirSync(dir).filter((f) => f.includes(".lock"))).toEqual([])
    } finally {
      spy.mockRestore()
      resetRegistries()
    }
  })
})
