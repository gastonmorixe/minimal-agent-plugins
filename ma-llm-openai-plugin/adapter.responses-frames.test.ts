/** Responses frame loss and cancellation, from SSE bytes through assembly. */

import { describe, expect, it } from "bun:test"

import { userText } from "@minimal-agent/core/plugin-api/llm/canonical-messages"
import type { NetworkClient } from "@minimal-agent/core/plugin-api/net/types"

import { assembleStreamedResponse } from "../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"
import { withRetry } from "../node_modules/@minimal-agent/core/src/llm/transport/retry.ts"
import { frame, RESPONSES_REPLY } from "../tests/support/open-reply.ts"

import { openaiAdapter } from "./adapter.ts"
import { resolveModel, sseStream } from "./openai.test-helpers.ts"

const created = RESPONSES_REPLY.slice(0, 1).join("")
const completed = RESPONSES_REPLY.slice(-1).join("")
const malformed = 'data: {"type":"response.function_call_arguments.delta","delta":\n\n'
const done = "data: [DONE]\n\n"
const inputSchema = {
  type: "object",
  properties: { n: { type: "number" }, note: { type: "string" } },
  required: ["n"],
  additionalProperties: false,
}

function call(n: number, middle = "") {
  const item = { type: "function_call", id: `item_${n}`, call_id: `call_${n}`, name: "Demo" }
  const args = JSON.stringify({ n, note: null })
  return [
    frame({
      type: "response.output_item.added",
      output_index: n,
      item: { ...item, arguments: "" },
    }),
    middle,
    frame({
      type: "response.output_item.done",
      output_index: n,
      item: { ...item, status: "completed", arguments: args },
    }),
  ].join("")
}

function attempt(raw: string, strict = false, abortOnCancel?: AbortController) {
  const model = resolveModel("gpt-6-astra")
  const body = abortOnCancel
    ? new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(raw))
        },
        cancel() {
          abortOnCancel.abort()
        },
      })
    : sseStream(raw)
  const networkClient: NetworkClient = {
    async request() {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        body,
        transport: { id: "test" },
        text: async () => raw,
        json: async <T>() => ({}) as T,
      }
    },
  }
  const events = openaiAdapter.run(
    {
      modelId: model.id,
      messages: [userText("hello")],
      tools: [{ name: "Demo", description: "Test", inputSchema, strict }],
      signal: abortOnCancel?.signal,
    },
    model,
    { auth: { kind: "api-key", key: "test" }, sessionId: "test", networkClient },
  )
  return assembleStreamedResponse(events)
}

async function drain(response: ReturnType<typeof attempt>) {
  let step = await response.next()
  while (!step.done) step = await response.next()
  return step.value
}

function assemble(...args: Parameters<typeof attempt>) {
  return drain(attempt(...args))
}

function retry(raw: string, strict: boolean) {
  let now = 0
  let requests = 0
  const user = new AbortController()
  const waits: number[] = []
  const response = withRetry(
    () => {
      // Bound the mock even if the retry loop ignores cancellation.
      if (++requests > 5) throw Object.assign(new Error("retry limit"), { errorClass: "permanent" })
      return attempt(raw, strict)
    },
    {
      signal: user.signal,
      random: () => 0.5,
      clock: {
        now: () => now,
        async sleep(ms, signal) {
          waits.push(ms)
          if (requests === 5) user.abort()
          signal?.throwIfAborted()
          now += ms
        },
      },
    },
  )
  return { result: drain(response), attempts: () => requests, waits }
}

const item = { type: "function_call", id: "fc_0", call_id: "call_0", name: "Demo" }
const open = frame({ type: "response.output_item.added", output_index: 0, item })
const target = { output_index: 0, item_id: item.id }
const delta = (text: string) =>
  frame({ type: "response.function_call_arguments.delta", ...target, delta: text })
const args = '{"n":1}'
const finalArgs = frame({
  type: "response.function_call_arguments.done",
  ...target,
  arguments: args,
})
const close = frame({ type: "response.output_item.done", output_index: 0, item })
const final = frame({
  type: "response.output_item.done",
  output_index: 0,
  item: { ...item, arguments: args },
})
const bad = 'data: {"type":"x","delta":"0\n\n'

for (const strict of [false, true]) {
  describe(`OpenAI Responses frame retries, strict=${strict}`, () => {
    for (const [name, body] of [
      ["lost delta, valid JSON left", [open, delta('{"n":1'), bad, delta("}"), close, completed]],
      ["lost delta, broken JSON left", [open, delta('{"n"'), bad, close, completed]],
      ["only delta lost", [open, bad, close, completed]],
      ["complete final", [open, bad, final, completed]],
      ["before the call", [bad, open, final, completed]],
      ["after the call", [open, final, bad, completed]],
      ["opening lost, final item", [bad, final, completed]],
      ["opening lost, delta and final", [bad, delta(args), final, completed]],
      ["final item lost", [open, delta(args), bad, completed]],
      ["only a delta", [bad, delta(args), completed]],
      ["only arguments.done", [bad, finalArgs, completed]],
      // The local guard stops the read before the terminal. This is not transport EOF.
      ["too many orphan events", [bad, delta("").repeat(1025), completed]],
    ] as const) {
      it(`${name}: stops after three retries`, async () => {
        const run = retry(created + body.join(""), strict)
        await expect(run.result).rejects.toMatchObject({ code: "unfinished_tool_call" })
        expect(run.attempts()).toBe(4)
      })
    }

    for (const [name, body] of [
      ["no end event", [open, final, bad]],
      ["end event cut", [open, final, completed.slice(0, 40)]],
      ["only a delta at EOF", [bad, delta(args)]],
      ["only arguments.done at EOF", [bad, finalArgs]],
      ["only a final item at EOF", [bad, final]],
      ["only an opening item at EOF", [open, bad]],
    ] as const) {
      it(`${name}: backs off past four attempts until abort`, async () => {
        const run = retry(created + body.join(""), strict)
        await expect(run.result).rejects.toMatchObject({ name: "AbortError" })
        expect(run.attempts()).toBe(5)
        expect(run.waits).toHaveLength(5)
        expect(run.waits[4]!).toBeGreaterThan(run.waits[3]!)
      })
    }

    it("after the end: keeps the call without a retry", async () => {
      const run = retry(created + open + final + completed + bad, strict)
      expect((await run.result).blocks).toMatchObject([{ type: "tool_use", input: { n: 1 } }])
      expect(run.attempts()).toBe(1)
    })

    it("text only: keeps the reply without a retry", async () => {
      const raw = [...RESPONSES_REPLY.slice(0, 3), bad, ...RESPONSES_REPLY.slice(3)].join("")
      const run = retry(raw, strict)
      expect((await run.result).text).toBe("hi")
      expect(run.attempts()).toBe(1)
    })
  })
}

describe("OpenAI Responses frame loss", () => {
  for (const strict of [false, true]) {
    it(`strict=${strict}: a lost frame blocks even a complete sibling`, async () => {
      const raw = created + call(0) + call(1, malformed) + completed + done
      await expect(assemble(raw, strict)).rejects.toThrow("No call was run")
    })

    it(`strict=${strict}: a lost frame cannot permit tool recovery at EOF`, async () => {
      const raw = created + call(0) + call(1) + malformed + done
      await expect(assemble(raw, strict)).rejects.toMatchObject({
        streamErrorType: "stream_closed_without_terminal",
        attemptProgress: { completedToolCalls: 0 },
      })
    })

    it(`strict=${strict}: malformed data after completion cannot spoil the calls`, async () => {
      const raw = created + call(0) + call(1) + completed + malformed + done
      const reply = await assemble(raw, strict)
      expect(reply.stopReason).toBe("tool_use")
      expect(reply.blocks).toEqual(
        [0, 1].map((n) => ({
          type: "tool_use",
          id: `call_${n}`,
          name: "Demo",
          input: strict ? { n } : { n, note: null },
        })),
      )
    })
  }

  it("a lost frame does not change a text-only reply", async () => {
    const raw = RESPONSES_REPLY.slice(0, -1).join("") + malformed + completed
    expect(await assemble(raw)).toMatchObject({
      text: "hi",
      stopReason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 5 },
    })
  })

  it("[DONE] alone is not a terminal Responses event", async () => {
    await expect(assemble(created + done)).rejects.toThrow("without a terminal event")
  })

  it("an abort as the parser cancels on buffered [DONE] wins over completion", async () => {
    const user = new AbortController()
    await expect(assemble(created + completed + done, false, user)).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(user.signal.aborted).toBe(true)
  })
})
