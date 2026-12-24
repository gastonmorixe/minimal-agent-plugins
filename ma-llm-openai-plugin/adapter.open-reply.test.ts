/**
 * Todo 005: after a complete reply on each surface, a socket reset does not
 * send the request again, and a user abort in the grace stays an abort.
 *
 * @module llm/providers/openai/adapter.open-reply.test
 */

import { describe, expect, it } from "bun:test"

import {
  CHAT_REPLY,
  frame,
  RESPONSES_REPLY,
  runTurn,
  type Step,
} from "../tests/support/open-reply.ts"

import { bootstrapOpenAI, openaiAdapter } from "./adapter.ts"
import type { ModelEntry } from "./lib/host-types.ts"
import { makeTestRegistry } from "./lib/test-registry.ts"

const reg = makeTestRegistry()
const specs: Array<Pick<ModelEntry, "id" | "surfaceId">> = []
bootstrapOpenAI({
  models: { ...reg.models, register: (spec) => void specs.push(spec) },
  providers: reg.providers,
})

/** The first registered model of a surface. */
function modelOf(surfaceId: string) {
  const model = specs.find((m) => m.surfaceId === surfaceId)
  if (!model) throw new Error(`no model for ${surfaceId}`)
  return model
}

const SURFACES: Array<[surfaceId: string, reply: string[], resetMs: number, abortMs: number]> = [
  ["openai-chat-completions", CHAT_REPLY, 100, 100],
  ["openai-responses", RESPONSES_REPLY, 100, 100],
]

describe("005: a complete reply (openai)", () => {
  // The watchdog limits are on until the grace ends, so it must be short.
  it("chat: with no usage on a held socket, the turn ends after about 250 ms", async () => {
    const chat = (...script: Step[]) =>
      runTurn({
        adapter: openaiAdapter,
        model: modelOf("openai-chat-completions"),
        scripts: [script],
      })
    const held = await chat(...CHAT_REPLY)
    expect(held.requests).toBe(1)
    expect(held.response?.text).toBe("hi")
    expect(held.tailMs).toBeLessThan(1000)

    const usage = frame({
      id: "c",
      choices: [],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    })
    const late = await chat(...CHAT_REPLY, 100, usage)
    expect(late.response?.usage).toMatchObject({ input_tokens: 10, output_tokens: 5 })
  }, 15_000)

  for (const [surfaceId, reply, resetMs, abortMs] of SURFACES) {
    it(`${surfaceId}: a reset in the grace keeps the reply`, async () => {
      const r = await runTurn({
        adapter: openaiAdapter,
        model: modelOf(surfaceId),
        scripts: [[...reply, resetMs, "RST"]],
      })
      expect(r.error).toBeUndefined()
      expect(r.requests).toBe(1)
      expect(r.response).toMatchObject({ text: "hi", stopReason: "end_turn" })
    }, 15_000)

    for (const abortAsEnd of [false, true]) {
      const shape = abortAsEnd ? "a clean end" : "a read error"
      it(`${surfaceId}: a user abort in the grace, seen as ${shape}, is an abort`, async () => {
        const r = await runTurn({
          adapter: openaiAdapter,
          model: modelOf(surfaceId),
          scripts: [reply],
          abortAfterTextMs: abortMs,
          abortAsEnd,
        })
        expect(r.response).toBeUndefined()
        expect((r.error as Error).name).toBe("AbortError")
        expect(r.requests).toBe(1)
      }, 15_000)
    }
  }
})
