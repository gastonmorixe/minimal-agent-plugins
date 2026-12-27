/**
 * Session identity on ChatGPT OAuth requests: the session headers and the body
 * `prompt_cache_key` are always equal, and `x-codex-turn-state` is not sent.
 */

import { describe, expect, it } from "bun:test"

import {
  type CanonicalMessage,
  toolResult,
  userText,
} from "@minimal-agent/core/plugin-api/llm/canonical-messages"
import type { ProviderAuth } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type { NetworkClient, NetworkRequestInput } from "@minimal-agent/core/plugin-api/net/types"

import { openaiAdapter } from "./adapter.ts"
import type { CanonicalRequest } from "./lib/canonical-request.ts"
import { collect, resolveModel, sseStream } from "./openai.test-helpers.ts"

const SESSION_HEADERS = ["session-id", "thread-id", "x-client-request-id"]
const SYSTEM = [{ type: "text" as const, text: "Rule." }]
const OAUTH: ProviderAuth = {
  kind: "oauth",
  token: "AT",
  baseUrl: "https://chatgpt.com/backend-api/codex",
  headers: { "ChatGPT-Account-ID": "acct-1" },
}
const TURN: CanonicalMessage[] = [userText("one")]
const TURN_STEP_2: CanonicalMessage[] = [
  ...TURN,
  { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "Read", input: {} }] },
  toolResult("c1", "ok"),
]

/** A client that returns a turn-state token on each response. */
function client() {
  const calls: NetworkRequestInput[] = []
  const networkClient: NetworkClient = {
    async request(input) {
      calls.push(input)
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "x-codex-turn-state": "token" }),
        body: sseStream('data: {"type":"response.completed","response":{"id":"r"}}\n\n'),
        transport: { id: "test" },
        text: async () => '{"output":[]}',
        json: async <T>() => ({}) as T,
      }
    },
  }
  return { calls, networkClient }
}

interface SendOpts {
  auth?: ProviderAuth
  sessionId?: string
  patch?: Partial<CanonicalRequest>
}

async function send(networkClient: NetworkClient, opts: SendOpts = {}): Promise<void> {
  const model = resolveModel("gpt-6-astra")
  const req = { modelId: model.id, messages: TURN, ...opts.patch }
  const { auth = OAUTH, sessionId = "s-1" } = opts
  await collect(openaiAdapter.run(req, model, { auth, sessionId, networkClient }))
}

async function compact(networkClient: NetworkClient, sessionId: string): Promise<void> {
  const model = resolveModel("gpt-6-astra")
  const req = { modelId: model.id, messages: TURN, system: SYSTEM, stream: false }
  await openaiAdapter.compact!({ req }, model, { auth: OAUTH, sessionId, networkClient })
}

const bodyOf = (call: NetworkRequestInput | undefined) => JSON.parse(String(call?.body))

function expectSession(call: NetworkRequestInput | undefined, key: string): void {
  for (const name of SESSION_HEADERS) expect(call?.headers?.[name]).toBe(key)
  expect(JSON.stringify(call?.headers)).not.toMatch(/minimal.?agent/i)
}

function expectNoSession(call: NetworkRequestInput | undefined): void {
  for (const name of SESSION_HEADERS) expect(call?.headers).not.toHaveProperty(name)
}

describe("openaiAdapter OAuth session identity", () => {
  it("stays constant over tool steps, new turns and title requests", async () => {
    const { calls, networkClient } = client()
    await send(networkClient)
    await send(networkClient, { patch: { messages: TURN_STEP_2 } })
    await send(networkClient, { patch: { messages: [...TURN_STEP_2, userText("two")] } })
    await send(networkClient, { patch: { purpose: "title" } })
    expect(calls).toHaveLength(4)
    for (const call of calls) {
      expectSession(call, "s-1")
      expect(bodyOf(call).prompt_cache_key).toBe("s-1")
      expect(call.headers?.accept).toBe("text/event-stream")
    }
  })

  it("does not send back the x-codex-turn-state of a response", async () => {
    const { calls, networkClient } = client()
    await send(networkClient)
    await send(networkClient, { patch: { messages: TURN_STEP_2 } })
    await compact(networkClient, "s-1")
    expect(calls).toHaveLength(3)
    for (const call of calls) expect(call.headers).not.toHaveProperty("x-codex-turn-state")
  })

  it("trims the key one time for the headers and the body", async () => {
    const { calls, networkClient } = client()
    await send(networkClient, { sessionId: " s-2 " })
    await send(networkClient, { patch: { metadata: { sessionId: "\ts-2\n" } } })
    await send(networkClient, { patch: { vendor: { openai: { promptCacheKey: " s-2" } } } })
    for (const call of calls) {
      expectSession(call, "s-2")
      expect(bodyOf(call).prompt_cache_key).toBe("s-2")
    }
  })

  it("prefers the prompt cache key override, and skips a blank one", async () => {
    const { calls, networkClient } = client()
    for (const promptCacheKey of ["shard", " "]) {
      await send(networkClient, { patch: { vendor: { openai: { promptCacheKey } } } })
    }
    expectSession(calls[0], "shard")
    expect(bodyOf(calls[0]).prompt_cache_key).toBe("shard")
    expectSession(calls[1], "s-1")
    expect(bodyOf(calls[1]).prompt_cache_key).toBe("s-1")
  })

  it("sends no session headers for an empty key or an API key", async () => {
    const { calls, networkClient } = client()
    await send(networkClient, { sessionId: "" })
    await send(networkClient, { sessionId: "  " })
    await send(networkClient, { auth: { kind: "api-key", key: "sk" } })
    for (const call of calls) expectNoSession(call)
    expect(bodyOf(calls[0])).not.toHaveProperty("prompt_cache_key")
    expect(bodyOf(calls[1])).not.toHaveProperty("prompt_cache_key")
    expect(bodyOf(calls[2]).prompt_cache_key).toBe("s-1")
  })

  it("compact sends the session identity of a real session", async () => {
    const { calls, networkClient } = client()
    await compact(networkClient, " s-1 ")
    expectSession(calls[0], "s-1")
    expect(calls[0]?.headers?.accept).toBe("application/json")
  })
})

describe("constant session ids of the core compaction", () => {
  it('sends no session headers for "compact" (adapter.compact)', async () => {
    const { calls, networkClient } = client()
    await compact(networkClient, "compact")
    expectNoSession(calls[0])
    expect(bodyOf(calls[0]).instructions).toBe("Rule.")
    expect(bodyOf(calls[0])).not.toHaveProperty("prompt_cache_key")
  })

  it('sends no session headers for "compact-local" and keeps the old body', async () => {
    const { calls, networkClient } = client()
    await send(networkClient, {
      sessionId: "compact-local",
      patch: { purpose: "compaction", system: SYSTEM },
    })
    expectNoSession(calls[0])
    const body = bodyOf(calls[0])
    expect(body.prompt_cache_key).toBe("compact-local")
    expect(body.instructions).toBe("Rule.")
    expect(body.input).toHaveLength(1)
    expect(body.input[0].role).toBe("user")
  })
})
