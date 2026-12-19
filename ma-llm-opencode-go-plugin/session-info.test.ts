/**
 * OpenCode Go quota tests (offline).
 *
 * The usage body fixture matches the live response from
 * `GET https://opencode.ai/inference/go/v1/usage` (2026-12-19):
 * `rolling`, `weekly`, and `monthly` meters with `percent` 0-100.
 *
 * @module llm/providers/opencode-go/session-info.test
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import type { NetworkClient } from "@minimal-agent/core/plugin-api/net/types"

import { opencodeProviderPlugin } from "./adapter.ts"
import {
  _resetOpencodeGoPrimeInFlight,
  clearOpencodeGoSessionCache,
  fetchOpencodeGoSessionInfo,
  OPENCODE_GO_USAGE_URL,
  parseGoUsageWindows,
  primeOpencodeGoSessionInfo,
} from "./session-info.ts"

const LIVE_BODY = JSON.stringify({
  usage: {
    rolling: { status: "ok", percent: 0, resetsAt: "2026-12-19T17:55:33.000Z" },
    weekly: { status: "ok", percent: 8, resetsAt: "2026-12-21T00:00:00.000Z" },
    monthly: { status: "ok", percent: 30, resetsAt: "2026-12-20T21:01:48.000Z" },
  },
})

type Call = { url: string; headers?: Record<string, string> }

function mockClient(reply: { status?: number; text?: string } = {}): {
  client: NetworkClient
  calls: Call[]
} {
  const calls: Call[] = []
  const status = reply.status ?? 200
  const text = reply.text ?? LIVE_BODY
  const client = {
    async request(input: { url: string; headers?: Record<string, string> }) {
      calls.push({ url: input.url, headers: input.headers })
      return {
        ok: status >= 200 && status < 300,
        status,
        headers: new Headers(),
        body: new ReadableStream(),
        transport: { id: "mock" },
        text: async () => text,
        json: async () => JSON.parse(text),
      }
    },
  } as unknown as NetworkClient
  return { client, calls }
}

const dirs: string[] = []

function withAuthFile(entries: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "ma-opencode-go-auth-"))
  dirs.push(dir)
  writeFileSync(join(dir, "auth.jsonc"), JSON.stringify({ version: 1, entries }))
  process.env["MINIMAL_AGENT_HOME"] = dir
  return dir
}

afterEach(() => {
  delete process.env["MINIMAL_AGENT_HOME"]
  delete process.env["MINIMAL_AGENT_AUTH_FILE"]
  delete process.env["OPENCODE_API_KEY"]
  delete process.env["MINIMAL_AGENT_OPENCODE_API_KEY"]
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  clearOpencodeGoSessionCache()
  _resetOpencodeGoPrimeInFlight()
})

describe("opencode-go session info", () => {
  it("exposes the fetchSessionInfo and primeSessionInfo hooks", () => {
    expect(typeof opencodeProviderPlugin.fetchSessionInfo).toBe("function")
    expect(typeof opencodeProviderPlugin.primeSessionInfo).toBe("function")
  })

  it("parseGoUsageWindows maps rolling, weekly, and monthly meters", () => {
    const windows = parseGoUsageWindows(JSON.parse(LIVE_BODY))
    expect(windows.map((w) => w.id)).toEqual(["5h", "7d", "30d"])
    expect(windows.map((w) => w.utilization)).toEqual([0, 0.08, 0.3])
    expect(windows[0]?.resetAtMs).toBe(Date.parse("2026-12-19T17:55:33.000Z"))
    expect(windows[2]?.resetAtMs).toBe(Date.parse("2026-12-20T21:01:48.000Z"))
  })

  it("primeOpencodeGoSessionInfo calls the usage endpoint with the OAuth token", async () => {
    withAuthFile([
      {
        id: "opencode-console-oauth",
        name: "opencode-console-oauth-1",
        secrets: {
          tokenType: "oauth",
          accessToken: "oauth-token",
          orgID: "wrk_test",
        },
      },
    ])
    const { client, calls } = mockClient()
    await primeOpencodeGoSessionInfo({ modelId: "deepseek-v4.1-flash", networkClient: client })
    expect(calls.length).toBe(1)
    expect(calls[0]?.url).toBe(OPENCODE_GO_USAGE_URL)
    expect(calls[0]?.headers?.authorization).toBe("Bearer oauth-token")
    expect(calls[0]?.headers?.["x-opencode-org-id"]).toBe("wrk_test")

    const info = await fetchOpencodeGoSessionInfo({ modelId: "deepseek-v4.1-flash" })
    expect(info?.quota?.windows.map((w) => w.id)).toEqual(["5h", "7d", "30d"])
  })

  it("primeOpencodeGoSessionInfo uses a stored API key without an org header", async () => {
    withAuthFile([
      {
        id: "opencode-api-key",
        name: "opencode-api-key-1",
        secrets: { tokenType: "api-key", apiKey: "sk-test" },
      },
    ])
    const { client, calls } = mockClient()
    await primeOpencodeGoSessionInfo({ modelId: "deepseek-v4.1-flash", networkClient: client })
    expect(calls.length).toBe(1)
    expect(calls[0]?.headers?.authorization).toBe("Bearer sk-test")
    expect(calls[0]?.headers?.["x-opencode-org-id"]).toBeUndefined()
  })

  it("maps HTTP 403 to no quota and never throws", async () => {
    withAuthFile([
      {
        id: "opencode-console-oauth",
        name: "opencode-console-oauth-1",
        secrets: { tokenType: "oauth", accessToken: "oauth-token" },
      },
    ])
    const { client } = mockClient({ status: 403, text: '{"error":"Go subscription required"}' })
    await primeOpencodeGoSessionInfo({ modelId: "deepseek-v4.1-flash", networkClient: client })
    const info = await fetchOpencodeGoSessionInfo({ modelId: "deepseek-v4.1-flash" })
    expect(info?.quota?.windows ?? []).toEqual([])
  })

  it("fetchOpencodeGoSessionInfo is cache-only and makes no network call", async () => {
    withAuthFile([])
    const info = await fetchOpencodeGoSessionInfo({ modelId: "deepseek-v4.1-flash" })
    expect(info?.quota?.windows ?? []).toEqual([])
  })
})
