/**
 * LIVE e2e: an OpenCode Go error body reaches the user as readable text.
 *
 * Bug (2026-12-19): the gateway answered 403 with a gzip JSON body over h2.
 * node:http2 does not decode `content-encoding`, so the adapter put raw gzip
 * bytes into the error message. Core `Http2Transport` now decodes the body.
 *
 * Both tests send a real request. With an ended subscription the gateway
 * answers a gzip 403, and the error text must be readable. With an active
 * one, the reply must be readable text.
 *
 * NOT RUN BY DEFAULT (`.e2e.ts`). Opt in:
 *
 * ```sh
 * # from minimal-agent-plugins/ma-llm-opencode-go-plugin
 * MA_E2E_LIVE=1 MA_E2E_CREDENTIAL_NAME="<name>" \
 *   bun test ./e2e/error-body-decoding.e2e.ts --timeout 60000
 * ```
 *
 * The token is read through `AuthStore` and is never printed.
 *
 * @module e2e/error-body-decoding.e2e
 */

import { describe, expect, it } from "bun:test"

import { AuthStore } from "@minimal-agent/core/host/auth-store"
import { Http2Transport, NetworkClient } from "@minimal-agent/core/host/network"
import { userText } from "@minimal-agent/core/plugin-api/llm/canonical-messages"
import type { ProviderAuth } from "@minimal-agent/core/plugin-api/llm/provider-auth"

import { bootstrapOpencode } from "../adapter.ts"
import { OPENCODE_API_KEY_AUTH } from "../auth.ts"
import { makeTestRegistry } from "../lib/test-registry.ts"
import { OPENCODE_CONSOLE_OAUTH, readOpencodeOAuthAuth } from "../oauth-login.ts"

const LIVE = process.env.MA_E2E_LIVE === "1" || process.env.MA_E2E_LIVE === "true"
const CREDENTIAL_NAME = process.env.MA_E2E_CREDENTIAL_NAME ?? "opencode-console-oauth-2"
const MODEL = process.env.MA_E2E_MODEL ?? "deepseek-v4.1-flash"
const URL = "https://opencode.ai/inference/go/openai/v1/chat/completions"

function resolveLiveAuth(): ProviderAuth | null {
  try {
    const store = new AuthStore()
    for (const serviceId of [OPENCODE_CONSOLE_OAUTH.serviceId, OPENCODE_API_KEY_AUTH.serviceId]) {
      const secrets = store.getSecrets(serviceId, CREDENTIAL_NAME)
      if (!secrets) continue
      const oauth = readOpencodeOAuthAuth(secrets)
      if (oauth) return oauth
      if (typeof secrets.apiKey === "string") return { kind: "api-key", key: secrets.apiKey }
    }
    return null
  } catch {
    return null
  }
}

const AUTH = LIVE ? resolveLiveAuth() : null
const SKIP = !LIVE || AUTH === null
if (LIVE && AUTH === null) console.warn(`[e2e] no stored credential "${CREDENTIAL_NAME}", skipping`)

function authHeaders(auth: ProviderAuth): Record<string, string> {
  if (auth.kind === "oauth") return { authorization: `Bearer ${auth.token}`, ...auth.headers }
  if (auth.kind === "api-key") return { authorization: `Bearer ${auth.key}` }
  return {}
}

/** U+FFFD appears when binary bytes are decoded as UTF-8. */
const REPLACEMENT_CHAR = "\uFFFD"

describe.skipIf(SKIP)("opencode-go live: error body decoding", () => {
  const T = { timeout: 60_000 }

  // The gateway picks the encoding per response (observed 2026-12-19): the
  // 403 "subscription ended" was gzip, a 200 SSE stream and a 400 for an
  // unknown model or a missing session were identity. So this test uses the
  // real model and accepts both outcomes. Whatever came, the caller gets
  // text. The offline wire test in core pins the gzip decode itself.
  it("Http2Transport alone returns a readable body, gzip or identity", T, async () => {
    const h2 = new Http2Transport({ connectTimeoutMs: 10_000 })
    try {
      const client = new NetworkClient({ primary: h2 })
      const sessionId = `ses_${Date.now().toString(16).padStart(12, "0")}E2EerrBody`
      const res = await client.request({
        label: "e2e-error-body",
        method: "POST",
        url: URL,
        headers: {
          "content-type": "application/json",
          "accept-encoding": "gzip",
          "x-opencode-session": sessionId,
          "x-opencode-session-id": sessionId,
          "x-session-affinity": sessionId,
          ...authHeaders(AUTH!),
        },
        body: JSON.stringify({
          model: MODEL,
          messages: [{ role: "user", content: "Say ok" }],
          stream: true,
          max_completion_tokens: 16,
        }),
      })
      const text = await res.text()
      console.log(
        `[e2e] transport=${res.transport.id}/${res.transport.protocol} status=${res.status} ` +
          `content-encoding=${res.headers.get("content-encoding")} body=${text.slice(0, 200)}`,
      )
      expect(res.transport.protocol).toBe("h2")
      expect(["gzip", null]).toContain(res.headers.get("content-encoding"))
      expect(text).not.toContain(REPLACEMENT_CHAR)
      if (res.ok) expect(text).toContain("data:")
      else expect(JSON.parse(text)).toHaveProperty("error")
    } finally {
      await h2.close()
    }
  })

  it("the adapter over h2 gives readable text: an error message or a reply", T, async () => {
    const reg = makeTestRegistry()
    bootstrapOpencode({ models: reg.models, providers: reg.providers })
    const adapter = reg.resolveProvider("opencode-go")
    const model = reg.resolveModel(MODEL)
    if (!adapter || !model) throw new Error("opencode-go provider or model not registered")

    const h2 = new Http2Transport({ connectTimeoutMs: 10_000 })
    let message: string | null = null
    let reply = ""
    try {
      const run = adapter.run({ modelId: MODEL, messages: [userText("Say ok")] }, model, {
        auth: AUTH!,
        sessionId: `e2e-err-${Date.now()}`,
        networkClient: new NetworkClient({ primary: h2 }),
      })
      for await (const ev of run) {
        const e = ev as unknown as { type?: string; text?: string }
        if (e.type === "text_delta" && typeof e.text === "string") reply += e.text
      }
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    } finally {
      await h2.close()
    }
    console.log(
      `[e2e] adapter error=${message?.slice(0, 300) ?? "none"} reply=${reply.slice(0, 80)}`,
    )
    if (message === null) {
      // Live subscription: the gzip SSE stream decoded into text.
      expect(reply.trim().length).toBeGreaterThan(0)
      return
    }
    // Ended subscription (the 2026-12-19 bug): readable upstream JSON.
    expect(message).toMatch(/OpenCode Go/)
    expect(message).not.toContain(REPLACEMENT_CHAR)
    expect(message).toContain('"error"')
  })
})
