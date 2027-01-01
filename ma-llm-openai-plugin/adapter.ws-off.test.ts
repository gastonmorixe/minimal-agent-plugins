/**
 * The WebSocket switch is off: `openaiAdapter.run()` sends the same HTTP request
 * as before the WebSocket path, also when the client has a socket pool.
 *
 * @module llm-openai/adapter.ws-off.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { ProviderAuth } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type { NetworkClient, NetworkRequestInput } from "@minimal-agent/core/plugin-api/net/types"

import { openaiAdapter } from "./adapter.ts"
import type { CanonicalRequest } from "./lib/canonical-request.ts"
import { resolveModel } from "./openai.test-helpers.ts"
import { OPENAI_WEBSOCKET_ENV } from "./responses/ws-session.ts"
import { failure } from "./responses/ws-test-server.ts"

const API_KEY: ProviderAuth = { kind: "api-key", key: "sk-test" }
const MODEL = "gpt-5.4-nano"

let saved: string | undefined
beforeEach(() => {
  saved = process.env[OPENAI_WEBSOCKET_ENV]
})
afterEach(() => {
  if (saved === undefined) delete process.env[OPENAI_WEBSOCKET_ENV]
  else process.env[OPENAI_WEBSOCKET_ENV] = saved
})

describe("adapter run(): the switch is off", () => {
  /** Each field of the request to the client, with no server. */
  async function capture(modelId: string, auth: ProviderAuth): Promise<NetworkRequestInput[]> {
    const calls: NetworkRequestInput[] = []
    const client: NetworkClient = {
      webSockets: { status: () => ({ connectionId: "c", busy: false }), close: () => {} },
      request: async (input) => {
        calls.push(input)
        throw new Error("captured")
      },
    }
    const req: CanonicalRequest = {
      modelId,
      system: [{ type: "text", text: "Be short." }],
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    }
    const ctx = { auth, sessionId: "s1", networkClient: client }
    const run = async () => {
      for await (const _event of openaiAdapter.run(req, resolveModel(modelId), ctx)) {
        // No event comes: the client throws.
      }
    }
    expect((await failure(run())).message).toBe("captured")
    return calls
  }

  for (const value of [undefined, "", "0", "true"]) {
    it(`uses HTTP with no new field when the value is ${JSON.stringify(value)}`, async () => {
      if (value === undefined) delete process.env[OPENAI_WEBSOCKET_ENV]
      else process.env[OPENAI_WEBSOCKET_ENV] = value
      const oauth: ProviderAuth = { kind: "oauth", token: "AT", baseUrl: "https://x.test/codex" }
      const cases = [
        [MODEL, API_KEY, "https://api.openai.com/v1/responses"],
        [MODEL, oauth, "https://x.test/codex/responses"],
        [`${MODEL}-chat`, API_KEY, "https://api.openai.com/v1/chat/completions"],
      ] as const
      for (const [modelId, auth, url] of cases) {
        const calls = await capture(modelId, auth)
        expect(calls).toHaveLength(1)
        const [call] = calls
        expect(Object.keys(call!)).toEqual(["label", "method", "url", "headers", "body", "signal"])
        expect(call!.url).toBe(url)
        expect(call!.headers).not.toHaveProperty("openai-beta")
        expect(call!.headers!["content-type"]).toBe("application/json")
        expect(JSON.parse(call!.body as string)).toMatchObject({ stream: true })
      }
    })
  }
})
