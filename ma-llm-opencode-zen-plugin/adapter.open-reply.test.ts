/**
 * Todo 005: a complete reply on each of the three surfaces is sent once, when
 * the socket stays open, resets, or the user aborts after the end event.
 *
 * @module llm/providers/opencode-zen/adapter.open-reply.test
 */

import { describe, expect, it } from "bun:test"

import {
  CHAT_REPLY,
  frame,
  MESSAGES_REPLY,
  RESPONSES_REPLY,
  runTurn,
  type Step,
} from "../tests/support/open-reply.ts"

import { bootstrapOpencodeZen, opencodeZenAdapter } from "./adapter.ts"
import type { ProviderModelSpec } from "./lib/provider-plugin.ts"
import { makeTestRegistry } from "./lib/test-registry.ts"

const reg = makeTestRegistry()
const specs: ProviderModelSpec[] = []
bootstrapOpencodeZen({
  models: { ...reg.models, register: (spec) => void specs.push(spec) },
  providers: reg.providers,
})

/** The first registered model of a surface. */
function modelOf(surfaceId: string) {
  const model = specs.find((m) => m.surfaceId === surfaceId)
  if (!model) throw new Error(`no model for ${surfaceId}`)
  return model
}

const turn = (
  surfaceId: string,
  scripts: Step[][],
  abort: { ms?: number; reason?: unknown } = {},
) =>
  runTurn({
    adapter: opencodeZenAdapter,
    model: modelOf(surfaceId),
    scripts,
    abortAfterTextMs: abort.ms,
    abortReason: abort.reason,
  })

const SURFACES: Array<[surfaceId: string, reply: string[], resetAfterMs: number]> = [
  // 900 ms is past the short grace and inside the usage grace.
  ["openai-chat-completions", CHAT_REPLY, 900],
  ["openai-responses", RESPONSES_REPLY, 100],
  ["anthropic-messages", MESSAGES_REPLY, 100],
]

describe("005: a complete reply (opencode-zen)", () => {
  for (const [surfaceId, reply, resetAfterMs] of SURFACES) {
    it(`${surfaceId}: a held socket ends the turn with one request`, async () => {
      const r = await turn(surfaceId, [reply])
      expect(r.error).toBeUndefined()
      expect(r.requests).toBe(1)
      expect(r.tailMs).toBeLessThan(3000)
      expect(r.response).toMatchObject({ text: "hi", stopReason: "end_turn" })
    }, 15_000)

    it(`${surfaceId}: a reset after the end event keeps the reply`, async () => {
      const r = await turn(surfaceId, [[...reply, resetAfterMs, "RST"]])
      expect(r.error).toBeUndefined()
      expect(r.requests).toBe(1)
      expect(r.response).toMatchObject({ text: "hi", stopReason: "end_turn" })
    }, 15_000)

    it(`${surfaceId}: a reset before the end event is retried`, async () => {
      const r = await turn(surfaceId, [[...reply.slice(0, -1), 50, "RST"], reply])
      expect(r.error).toBeUndefined()
      expect(r.requests).toBe(2)
      expect(r.response?.text).toBe("hi")
    }, 15_000)
  }

  it("chat: usage before finish_reason does not hide the final usage", async () => {
    const usage = (n: number) => ({ prompt_tokens: 10, completion_tokens: n })
    const r = await turn("openai-chat-completions", [
      [
        frame({ id: "c", choices: [{ index: 0, delta: { content: "hi" } }], usage: usage(1) }),
        CHAT_REPLY[1] ?? "",
        400,
        frame({ id: "c", choices: [], usage: usage(99) }),
      ],
    ])
    expect(r.requests).toBe(1)
    expect(r.response?.usage).toMatchObject({ input_tokens: 10, output_tokens: 99 })
  }, 15_000)

  for (const [name, reason] of [
    ["no reason", undefined],
    ["a custom reason", new Error("user stop")],
  ] as const) {
    it(`chat: a user abort in the grace with ${name} stays an abort`, async () => {
      const r = await turn("openai-chat-completions", [CHAT_REPLY], { ms: 500, reason })
      expect(r.response).toBeUndefined()
      expect((r.error as Error).name).toBe("AbortError")
      expect(r.requests).toBe(1)
    }, 15_000)
  }
})
