/**
 * Todo 005: `message_stop` ends an Anthropic reply. A socket that stays open
 * or resets after it must not hold the turn or send the request again.
 *
 * @module llm/providers/anthropic/adapter.open-reply.test
 */

import { beforeEach, describe, expect, it } from "bun:test"

import type { ProviderAuth } from "@minimal-agent/core/plugin-api/llm/provider-auth"

import { MESSAGES_REPLY, runTurn, type Step, serveKeepAlive } from "../tests/support/open-reply.ts"

import { _resetCacheDiagnosisForTest, anthropicAdapter, bootstrapAnthropic } from "./adapter.ts"
import { previousMessageIdFor } from "./cache-diagnosis.ts"
import type { ModelEntry } from "./lib/host-types.ts"
import { makeTestRegistry } from "./lib/test-registry.ts"
import { useTempAgentHome } from "./test-home.ts"

useTempAgentHome()

const OAUTH: ProviderAuth = { kind: "oauth", token: "sk-ant-oat01-test" }
let model: ModelEntry

beforeEach(() => {
  delete process.env.MINIMAL_AGENT_NO_CACHE_DIAGNOSIS
  _resetCacheDiagnosisForTest()
  const reg = makeTestRegistry()
  bootstrapAnthropic(reg.ctx)
  model = reg.resolveModel("claude-opus-4-8")
})

const turn = (...scripts: Step[][]) =>
  runTurn({ adapter: anthropicAdapter, model, scripts, auth: OAUTH })

describe("005: an Anthropic reply that is complete", () => {
  it("keeps the HTTP/1.1 connection for the next turn", async () => {
    const server = await serveKeepAlive(MESSAGES_REPLY)
    try {
      for (let i = 0; i < 3; i++) {
        const r = await runTurn({
          adapter: anthropicAdapter,
          model,
          auth: OAUTH,
          scripts: [],
          server,
        })
        expect(r.response?.text).toBe("hi")
        await Bun.sleep(20)
      }
      expect(server.count()).toBe(3)
      expect(server.connections()).toBe(1)
    } finally {
      server.stop()
    }
  }, 15_000)

  it("ends at message_stop on a held socket, with its usage and its chain id", async () => {
    const r = await turn(MESSAGES_REPLY)
    expect(r.error).toBeUndefined()
    expect(r.requests).toBe(1)
    expect(r.tailMs).toBeLessThan(1000)
    expect(r.response).toMatchObject({ text: "hi", stopReason: "end_turn" })
    expect(r.response?.usage).toMatchObject({
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 7,
      cache_creation_input_tokens: 3,
    })
    // The recorder commits the id only when it sees message_stop.
    const history = [
      { role: "assistant" as const, content: [{ type: "text" as const, text: "hi" }] },
    ]
    expect(previousMessageIdFor(history)).toBe("msg_open_1")
  }, 15_000)

  it("is sent once when the socket resets after message_stop", async () => {
    const r = await turn([...MESSAGES_REPLY, 500, "RST"])
    expect(r.error).toBeUndefined()
    expect(r.requests).toBe(1)
    expect(r.response?.text).toBe("hi")
  }, 15_000)

  it("is sent again when the socket resets before message_stop", async () => {
    const r = await turn([...MESSAGES_REPLY.slice(0, 3), 50, "RST"], MESSAGES_REPLY)
    expect(r.error).toBeUndefined()
    expect(r.requests).toBe(2)
    expect(r.response?.text).toBe("hi")
  }, 15_000)

  it("keeps the text of a clean close before message_stop, with no chain id", async () => {
    const r = await turn([...MESSAGES_REPLY.slice(0, 3), "END"], MESSAGES_REPLY)
    expect(r.error).toBeUndefined()
    expect(r.requests).toBe(1)
    expect(r.response).toMatchObject({
      text: "hi",
      stopDetails: { type: "stream_closed_without_terminal" },
    })
    const history = [
      { role: "assistant" as const, content: [{ type: "text" as const, text: "hi" }] },
    ]
    expect(previousMessageIdFor(history)).toBeNull()
  }, 15_000)

  it("is complete after a clean close that comes after the stop reason", async () => {
    const r = await turn([...MESSAGES_REPLY.slice(0, 5), "END"], MESSAGES_REPLY)
    expect(r.error).toBeUndefined()
    expect(r.requests).toBe(1)
    expect(r.response).toMatchObject({ text: "hi", stopReason: "end_turn", stopDetails: null })
  }, 15_000)

  it("is an abort when the user stops it after the stop reason, also with a clean close", async () => {
    const r = await runTurn({
      adapter: anthropicAdapter,
      model,
      auth: OAUTH,
      scripts: [MESSAGES_REPLY.slice(0, 5), MESSAGES_REPLY],
      abortAfterTextMs: 50,
      abortAsEnd: true,
    })
    expect(r.error).toMatchObject({ name: "AbortError" })
    expect(r.response).toBeUndefined()
    expect(r.requests).toBe(1)
  }, 15_000)

  it("is a cut when the message_stop frame is not complete", async () => {
    const r = await turn([...MESSAGES_REPLY.slice(0, 5), 'data: {"type":"mess', "END"])
    expect(r.error).toBeUndefined()
    expect(r.requests).toBe(1)
    expect(r.response).toMatchObject({
      text: "hi",
      stopDetails: { type: "stream_closed_without_terminal" },
    })
  }, 15_000)

  it("is sent again after a clean close with no output", async () => {
    const r = await turn([...MESSAGES_REPLY.slice(0, 1), "END"], MESSAGES_REPLY)
    expect(r.error).toBeUndefined()
    expect(r.requests).toBe(2)
    expect(r.response?.text).toBe("hi")
  }, 15_000)
})
