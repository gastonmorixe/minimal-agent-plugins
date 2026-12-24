/**
 * Todo 005: Ollama ends the reply at `done: true` with no grace. A held or
 * reset socket after it does not send the request again, and a user abort
 * before the end stays an abort.
 *
 * @module llm/providers/ollama/adapter.open-reply.test
 */

import { describe, expect, it } from "bun:test"

import { runTurn, type Step, serveKeepAlive } from "../tests/support/open-reply.ts"

import { ollamaAdapter } from "./adapter.ts"
import { ollamaCaps } from "./capabilities.ts"

const MODEL = {
  id: "m",
  providerId: "ollama",
  surfaceId: "custom",
  displayName: "m",
  capabilities: ollamaCaps({ contextWindow: 128_000 }),
}

const TEXT = `${JSON.stringify({ model: "m", message: { role: "assistant", content: "hi" }, done: false })}\n`
const DONE = JSON.stringify({
  model: "m",
  message: { role: "assistant", content: "" },
  done: true,
  done_reason: "stop",
  prompt_eval_count: 10,
  eval_count: 5,
})

const adapter = ollamaAdapter as Parameters<typeof runTurn>[0]["adapter"]

const turn = (script: Step[], abort: { ms?: number; asEnd?: boolean } = {}) =>
  runTurn({
    adapter,
    model: MODEL,
    scripts: [script],
    abortAfterTextMs: abort.ms,
    abortAsEnd: abort.asEnd,
  })

describe("005: a complete reply (ollama)", () => {
  it("keeps the HTTP/1.1 connection for the next turn", async () => {
    const server = await serveKeepAlive([TEXT, `${DONE}\n`])
    try {
      for (let i = 0; i < 3; i++) {
        const r = await runTurn({ adapter, model: MODEL, scripts: [], server })
        expect(r.response?.text).toBe("hi")
        await Bun.sleep(20)
      }
      expect(server.count()).toBe(3)
      expect(server.connections()).toBe(1)
    } finally {
      server.stop()
    }
  }, 15_000)

  for (const [name, script] of [
    ["a held socket", [TEXT, `${DONE}\n`]],
    ["a reset", [TEXT, `${DONE}\n`, 100, "RST"]],
    ["a reset with no final newline", [TEXT, DONE, 100, "RST"]],
  ] as Array<[string, Step[]]>) {
    it(`${name} after done keeps the reply with one request`, async () => {
      const r = await turn(script)
      expect(r.error).toBeUndefined()
      expect(r.requests).toBe(1)
      expect(r.tailMs).toBeLessThan(3000)
      expect(r.response).toMatchObject({ text: "hi", stopReason: "end_turn" })
      expect(r.response?.usage).toMatchObject({ input_tokens: 10, output_tokens: 5 })
    }, 15_000)
  }

  for (const [name, script] of [
    ["before done", [TEXT]],
    ["after done with no final newline", [TEXT, DONE]],
  ] as Array<[string, Step[]]>) {
    for (const asEnd of [false, true]) {
      const shape = asEnd ? "a clean end" : "a read error"
      it(`a user abort ${name}, seen as ${shape}, is an abort`, async () => {
        const r = await turn(script, { ms: 200, asEnd })
        expect(r.response).toBeUndefined()
        expect((r.error as Error).name).toBe("AbortError")
        expect(r.requests).toBe(1)
      }, 15_000)
    }
  }
})
