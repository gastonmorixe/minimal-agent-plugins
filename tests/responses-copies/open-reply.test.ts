/**
 * The end of a Responses reply on a connection that stays open, through each
 * of the four adapters and the real core chain: a user abort in the grace time
 * after the end event is an abort, and a late event does not change the reply.
 *
 * @module tests/responses-copies/open-reply.test
 */

import { describe, expect, it } from "bun:test"

import {
  frame,
  RESPONSES_REPLY,
  runTurn,
  type Step,
  serveKeepAlive,
  type TurnOptions,
} from "../support/open-reply.ts"

import { ADAPTERS } from "./adapters.ts"

for (const [provider, adapter, model] of ADAPTERS) {
  const turn = (script: Step[], options: Partial<TurnOptions> = {}) =>
    runTurn({ adapter, model, scripts: [script], ...options })

  describe(`${provider}: a Responses reply on an open connection`, () => {
    for (const abortAsEnd of [false, true]) {
      const shape = abortAsEnd ? "a clean end" : "a read error"
      it(`a user abort in the grace time, seen as ${shape}, is an abort`, async () => {
        const r = await turn(RESPONSES_REPLY, { abortAfterTextMs: 100, abortAsEnd })
        expect(r.response).toBeUndefined()
        expect((r.error as Error).name).toBe("AbortError")
        expect(r.requests).toBe(1)
      }, 15_000)
    }

    it("a user abort before the end event is an abort", async () => {
      const r = await turn(RESPONSES_REPLY.slice(0, -1), { abortAfterTextMs: 100 })
      expect(r.response).toBeUndefined()
      expect((r.error as Error).name).toBe("AbortError")
      expect(r.requests).toBe(1)
    }, 15_000)

    it("with no abort, the reply ends after the grace time", async () => {
      const r = await turn(RESPONSES_REPLY)
      expect(r.error).toBeUndefined()
      expect(r.requests).toBe(1)
      expect(r.tailMs).toBeLessThan(3000)
      expect(r.response).toMatchObject({ text: "hi", stopReason: "end_turn" })
    }, 15_000)

    it("a reset in the grace time keeps the reply", async () => {
      const r = await turn([...RESPONSES_REPLY, 100, "RST"])
      expect(r.error).toBeUndefined()
      expect(r.requests).toBe(1)
      expect(r.response).toMatchObject({ text: "hi", stopReason: "end_turn" })
    }, 15_000)

    for (const [name, late] of [
      ["an error event", { type: "error", code: "server_error", message: "late" }],
      [
        "arguments of an unknown call",
        { type: "response.function_call_arguments.delta", item_id: "x", delta: "{}" },
      ],
    ] as const) {
      it(`${name} in the grace time does not change the reply`, async () => {
        const r = await turn([...RESPONSES_REPLY, 50, frame(late)])
        expect(r.error).toBeUndefined()
        expect(r.requests).toBe(1)
        expect(r.response).toMatchObject({ text: "hi", stopReason: "end_turn" })
      }, 15_000)
    }

    it("broken and endless late frames do not hold or change the reply", async () => {
      const stray = frame({ type: "response.output_text.delta", item_id: "i", delta: "late" })
      const late = Array.from({ length: 300 }, (_, n) => [
        n % 3 === 0 ? "data: {broken\n\n" : n % 3 === 1 ? "data: null\n\n" : stray,
        10,
      ]).flat()
      const r = await turn([...RESPONSES_REPLY, ...late])
      expect(r.error).toBeUndefined()
      expect(r.requests).toBe(1)
      expect(r.tailMs).toBeLessThan(2000)
      expect(r.response).toMatchObject({ text: "hi", stopReason: "end_turn" })
    }, 15_000)

    it("a user abort between late frames is an abort", async () => {
      const late = Array.from({ length: 100 }, () => [frame({ type: "keepalive" }), 10]).flat()
      const r = await turn([...RESPONSES_REPLY, ...late], { abortAfterTextMs: 100 })
      expect(r.response).toBeUndefined()
      expect((r.error as Error).name).toBe("AbortError")
      expect(r.requests).toBe(1)
    }, 15_000)

    for (const [name, abortAt] of [
      ["is in the buffer", "text"],
      ["comes together with the abort", "last read"],
    ] as const) {
      it(`a user abort is an abort when a [DONE] ${name}`, async () => {
        const user = new AbortController()
        const reason = new DOMException("user stop", "AbortError")
        const encoder = new TextEncoder()
        const done = "data: [DONE]\n\n"
        const text = RESPONSES_REPLY.join("")
        const chunks = abortAt === "text" ? [text + done] : [text, done]
        // The stream reads nothing before the parser asks for it.
        const body = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              const chunk = chunks.shift()
              if (chunk === done) user.abort(reason)
              if (chunk === undefined) controller.close()
              else controller.enqueue(encoder.encode(chunk))
            },
          },
          { highWaterMark: 0 },
        )
        const events = adapter.run(
          {
            modelId: model.id,
            messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
            signal: user.signal,
          },
          model as never,
          {
            auth: { kind: "api-key", key: "test" },
            sessionId: "open-reply",
            networkClient: { request: async () => new Response(body) },
          } as never,
        )
        const seen: string[] = []
        let error: unknown
        try {
          for await (const event of events) {
            seen.push(event.type)
            if (abortAt === "text" && event.type === "text_delta") user.abort(reason)
          }
        } catch (err) {
          error = err
        }
        expect(seen).toContain("text_delta")
        expect(seen).not.toContain("message_stop")
        expect(error).toBe(reason)
      })
    }

    for (const [name, late] of [
      ["stray events", frame({ type: "response.output_text.delta", item_id: "i", delta: "x" })],
      ["comments", ": keepalive\n\n"],
    ] as const) {
      it(`${name} each 5 ms do not extend the grace time`, async () => {
        const script = [...RESPONSES_REPLY, ...Array.from({ length: 300 }, () => [late, 5]).flat()]
        // A busy computer can make one turn slow, so the best of three counts.
        let best = Number.POSITIVE_INFINITY
        for (let n = 0; n < 3 && best >= 450; n++) {
          const r = await turn(script)
          expect(r.error).toBeUndefined()
          expect(r.response).toMatchObject({ text: "hi", stopReason: "end_turn" })
          best = Math.min(best, r.tailMs)
        }
        // The grace is 250 ms. With a longer wait for each frame it was 550 ms.
        expect(best).toBeLessThan(450)
      }, 15_000)
    }

    it("a clean end lets the next turn use the connection again", async () => {
      const server = await serveKeepAlive(RESPONSES_REPLY)
      try {
        for (const requests of [1, 2]) {
          const r = await turn([], { server })
          expect(r.response?.text).toBe("hi")
          expect(r.requests).toBe(requests)
        }
        expect(server.connections()).toBe(1)
      } finally {
        server.stop()
      }
    }, 15_000)
  })
}
