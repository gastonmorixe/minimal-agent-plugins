/**
 * Anthropic tool arguments, from the wire bytes through the SSE parser, the
 * translator, the assembler and the agent loop. A call with broken arguments
 * does not run. After a malformed frame no call of the reply runs, because
 * nobody knows which call lost data.
 *
 * @module tests/anthropic-tool-input.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import {
  type AnthropicStreamEvent,
  translateAnthropicStream,
} from "@minimal-agent/core/plugin-api/llm/anthropic-stream"
import type { ProviderSetupContext } from "@minimal-agent/core/plugin-api/llm/provider-plugin"
import { anthropicReplyComplete, parseSse } from "@minimal-agent/core/plugin-api/utils/sse-parser"
import { AgentCore } from "@minimal-agent/core/sdk/agent-core"

import { anthropicAdapter, bootstrapAnthropic } from "../ma-llm-anthropic-plugin/adapter.ts"
import { makeTestRegistry as anthropicRegistry } from "../ma-llm-anthropic-plugin/lib/test-registry.ts"
import {
  asEventStream,
  messageToStreamEvents,
} from "../ma-llm-anthropic-plugin/response-message.ts"
import { useTempAgentHome } from "../ma-llm-anthropic-plugin/test-home.ts"
import { bootstrapOpencode, opencodeAdapter } from "../ma-llm-opencode-go-plugin/adapter.ts"
import { bootstrapOpencodeZen, opencodeZenAdapter } from "../ma-llm-opencode-zen-plugin/adapter.ts"
import { assembleStreamedResponse } from "../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"
import { resetStreamDeltaAccumulator } from "../node_modules/@minimal-agent/core/src/llm/transport/stream-delta.ts"

import { frame, MESSAGES_REPLY, runTurn } from "./support/open-reply.ts"

useTempAgentHome()
afterEach(() => resetStreamDeltaAccumulator())

type SendFn = NonNullable<ConstructorParameters<typeof AgentCore>[0]["sendFn"]>

const START = frame({ type: "message_start", message: { id: "m", model: "m" } })
const open = (index: number, start: object = { input: {} }) =>
  frame({
    type: "content_block_start",
    index,
    content_block: { type: "tool_use", id: `call_${index}`, name: "Probe", ...start },
  })
const args = (index: number, partial_json: string) =>
  frame({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } })
const close = (index: number) => frame({ type: "content_block_stop", index })
/** One complete call. The first fragment is empty, as on the real wire. */
const call = (index: number, ...parts: string[]) =>
  open(index) + ["", ...parts].map((part) => args(index, part)).join("") + close(index)
const end = (stop_reason: string) =>
  frame({ type: "message_delta", delta: { stop_reason } }) + frame({ type: "message_stop" })
/** An argument fragment that was damaged on the wire. */
const LOST = 'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_js\n\n'

/** The wire bytes as the adapters read them. */
function events(sse: string) {
  let lost = false
  return translateAnthropicStream(
    parseSse<AnthropicStreamEvent>(new Response(sse).body as ReadableStream<Uint8Array>, {
      stopAfter: anthropicReplyComplete,
      onMalformed: (frame) => {
        if (!frame.afterStop) lost = true
      },
    }),
    { frameLost: () => lost },
  )
}

async function assemble(stream: ReturnType<typeof events>) {
  const gen = assembleStreamedResponse(stream)
  let next = await gen.next()
  while (!next.done) next = await gen.next()
  return next.value
}

const read = async (stream: ReturnType<typeof events>) => {
  const response = await assemble(stream)
  return {
    inputs: response.blocks.flatMap((b) => (b.type === "tool_use" ? [b.input] : [])),
    faults: response.toolInputFaults?.map((f) => f.got) ?? [],
    cut: response.truncatedToolBatch === true,
  }
}

/** Run one turn. The last reply repeats. */
async function agent(...replies: string[]) {
  const inputs: unknown[] = []
  const requests: string[] = []
  let now = 1_000_000
  const sendFn: SendFn = async function* (opts) {
    const reply = replies[Math.min(requests.length, replies.length - 1)] ?? ""
    requests.push(JSON.stringify(opts.messages))
    if (requests.length > 20) throw new Error("no limit")
    return yield* assembleStreamedResponse(events(reply))
  }
  const core = new AgentCore({
    auth: { type: "api-key", token: "test-token" },
    model: "test-model",
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: {
      execute: async ({ input }) => {
        inputs.push(input)
        return { content: "ok", isError: false }
      },
    },
    eventSink: { emit: () => {} },
    sendFn,
    retry: {
      clock: { now: () => now, sleep: async (ms: number) => void (now += ms) },
      random: () => 0,
    },
  })
  const gen = core.run("go")
  let step = await gen.next()
  while (!step.done) step = await gen.next()
  return { outcome: step.value.outcome, inputs, requests }
}

const BROKEN = [
  ["{", "invalid JSON"],
  ['{"x":', "invalid JSON"],
  ['{"x":1}}', "invalid JSON"],
  ["null", "null"],
  ["[1]", "array"],
  ['"a"', "string"],
  ["3", "number"],
] as const

describe("Anthropic arguments that are not a JSON object", () => {
  for (const [raw, got] of BROKEN) {
    it(`${raw}: only that call is a fault`, async () => {
      const reply = START + call(0, raw) + call(1, '{"n":', "1}") + end("tool_use")
      expect(await read(events(reply))).toEqual({
        inputs: [{}, { n: 1 }],
        faults: [got],
        cut: false,
      })
    })

    it(`${raw} at max_tokens: the batch is cut, with and with no stop of the block`, async () => {
      const complete = START + call(0, raw) + end("max_tokens")
      const noStop = START + open(0) + args(0, raw) + end("max_tokens")
      expect((await read(events(complete))).cut).toBe(true)
      expect((await read(events(noStop))).cut).toBe(true)
    })
  }

  it("empty arguments are {}, and a complete call at max_tokens still runs", async () => {
    const empty = { inputs: [{}], faults: [], cut: false }
    expect(await read(events(START + call(0) + end("tool_use")))).toEqual(empty)
    expect(await read(events(START + open(0) + close(0) + end("tool_use")))).toEqual(empty)
    expect(await read(events(START + call(0, " ") + end("tool_use")))).toEqual(empty)
    expect((await read(events(START + call(0, '{"n":1}') + end("max_tokens")))).cut).toBe(false)
  })

  it("the next request has the error result, and each call has one result", async () => {
    const r = await agent(
      START + call(0, "{") + call(1, '{"n":1}') + end("tool_use"),
      MESSAGES_REPLY.join(""),
    )
    expect(r.outcome).toBe("completed")
    expect(r.inputs).toEqual([{ n: 1 }])
    expect(JSON.parse(r.requests[1] ?? "").slice(1)).toMatchObject([
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "call_0", input: {} },
          { type: "tool_use", id: "call_1", input: { n: 1 } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_0", is_error: true },
          { type: "tool_result", tool_use_id: "call_1", is_error: false },
        ],
      },
    ])
  })

  it("a stream that is cut inside a call runs no call of that block", async () => {
    const cut = START + open(0) + args(0, '{"n":1}')
    await expect(assemble(events(cut))).rejects.toThrow("before a tool call was complete")
  })
})

describe("Anthropic input on content_block_start", () => {
  const reply = (input: unknown, ...parts: string[]) =>
    START +
    open(0, { input }) +
    parts.map((part) => args(0, part)).join("") +
    close(0) +
    end("tool_use")

  it("is used only when no argument bytes arrive", async () => {
    const inputs = async (sse: string) => (await read(events(sse))).inputs
    expect(await inputs(reply({ n: 1 }))).toEqual([{ n: 1 }])
    expect(await inputs(reply({ n: 1 }, "", ""))).toEqual([{ n: 1 }])
    expect(await inputs(reply({ n: 1 }, '{"n":2}'))).toEqual([{ n: 2 }])
    expect(await inputs(reply({ n: 1 }, "{}"))).toEqual([{}])
  })

  it("does not repair broken fragments", async () => {
    expect(await read(events(reply({ n: 1 }, "{")))).toMatchObject({
      inputs: [{}],
      faults: ["invalid JSON"],
    })
  })

  it("goes to the call of its own block index", async () => {
    const sse =
      START + open(0, { input: { n: 0 } }) + open(1, { input: { n: 1 } }) + close(1) + close(0)
    expect((await read(events(sse + end("tool_use")))).inputs).toEqual([{ n: 0 }, { n: 1 }])
  })

  it("a value that is not an object is a fault", async () => {
    expect((await read(events(reply(null)))).faults).toEqual(["null"])
    expect((await read(events(reply([1])))).faults).toEqual(["array"])
  })
})

describe("Anthropic reply with a malformed frame", () => {
  const TOOLS = {
    "in the call": START + open(0) + args(0, '{"n":') + LOST + close(0) + end("tool_use"),
    "the only fragment": START + open(0) + LOST + close(0) + end("tool_use"),
    "with a complete call before it":
      START + call(0, '{"n":0}') + open(1) + LOST + close(1) + end("tool_use"),
    "with a complete call after it": START + LOST + call(0, '{"n":0}') + end("tool_use"),
    "the start of the only call": START + LOST + close(0) + end("tool_use"),
    "the message_stop":
      START + call(0, '{"n":0}') + end("tool_use").split("\n\n")[0] + "\n\n" + LOST,
    "then the end of the stream": START + call(0, '{"n":0}') + LOST,
    "in a call that the stream cuts": START + call(0, '{"n":0}') + open(1) + LOST,
    "the message_delta": START + call(0, '{"n":0}') + LOST + frame({ type: "message_stop" }),
    "a last line with no newline":
      START + call(0, '{"n":0}') + 'data: {"type":"content_block_delta"',
    "a cut data line with no value": `${START + call(0, '{"n":0}')}data:`,
    "a cut data line with one space": `${START + call(0, '{"n":0}')}data: `,
    "a cut data line with two spaces": `${START + call(0, '{"n":0}')}data:  `,
    "a cut data line with a tab": `${START + call(0, '{"n":0}')}data:\t`,
    "a cut field name at the end": `${START + call(0, '{"n":0}')}dat`,
  }
  for (const [name, sse] of Object.entries(TOOLS)) {
    it(`${name}: no call runs, 3 retries, then waiting`, async () => {
      const r = await agent(sse)
      expect(r.inputs).toEqual([])
      expect(r.requests).toHaveLength(4)
      expect(r.outcome).toBe("waiting")
      expect(r.requests.join()).not.toContain("tool_use")
    })
  }

  it("a lost frame after message_stop is not a part of the reply", async () => {
    const complete = START + call(0, '{"n":0}') + end("tool_use")
    const cut = ["dat", "data:", "data: ", "data:  ", "data:\t"]
    for (const after of [LOST, LOST.trimEnd(), ...cut, "data:\n\n", "\n", ": keep\n"]) {
      const r = await agent(complete + after, MESSAGES_REPLY.join(""))
      expect(r.inputs).toEqual([{ n: 0 }])
      expect(r.outcome).toBe("completed")
    }
  })

  it("at max_tokens the batch is cut", async () => {
    const sse = START + call(0, '{"n":0}') + LOST + end("max_tokens")
    expect((await read(events(sse))).cut).toBe(true)
  })

  it("a reply with no call keeps its text", async () => {
    const sse = [...MESSAGES_REPLY.slice(0, 3), LOST, ...MESSAGES_REPLY.slice(3)].join("")
    expect(await assemble(events(sse))).toMatchObject({ text: "hi", stopReason: "end_turn" })
  })
})

describe("the adapters tell the translator about a malformed frame", () => {
  type Registry = Parameters<typeof runTurn>[0]["model"]
  const specs: Record<string, Registry> = {}
  const collect = (name: string) =>
    ({
      models: {
        register: (spec: Registry & { surfaceId: string }) => {
          if (spec.surfaceId === "anthropic-messages") specs[name] ??= spec
        },
      },
      providers: { register: () => {} },
    }) as unknown as ProviderSetupContext

  beforeEach(() => {
    const reg = anthropicRegistry()
    bootstrapAnthropic(reg.ctx)
    specs.anthropic = reg.resolveModel("claude-opus-4-8")
    bootstrapOpencode(collect("opencode-go"))
    bootstrapOpencodeZen(collect("opencode-zen"))
  })

  for (const [name, adapter] of [
    ["anthropic", anthropicAdapter],
    ["opencode-go", opencodeAdapter],
    ["opencode-zen", opencodeZenAdapter],
  ] as const) {
    it(`${name}: a lost frame after message_stop does not send the reply again`, async () => {
      const r = await runTurn({
        adapter: adapter as Parameters<typeof runTurn>[0]["adapter"],
        model: specs[name] as Registry,
        scripts: [[START + call(0, '{"n":0}') + end("tool_use") + LOST], MESSAGES_REPLY],
        ...(name === "anthropic" ? { auth: { kind: "oauth", token: "sk-ant-oat01-test" } } : {}),
      })
      expect(r.requests).toBe(1)
    }, 15_000)

    it(`${name}: the reply is sent again`, async () => {
      const lost = START + call(0, '{"n":0}') + open(1) + LOST + close(1) + end("tool_use")
      const r = await runTurn({
        adapter: adapter as Parameters<typeof runTurn>[0]["adapter"],
        model: specs[name] as Registry,
        scripts: [[lost], MESSAGES_REPLY],
        ...(name === "anthropic" ? { auth: { kind: "oauth", token: "sk-ant-oat01-test" } } : {}),
      })
      expect(r.error).toBeUndefined()
      expect(r.requests).toBe(2)
      expect(r.response?.text).toBe("hi")
    }, 15_000)
  }
})

describe("a reply that is not a stream", () => {
  const json = (block: object) =>
    translateAnthropicStream(
      asEventStream(
        messageToStreamEvents({
          id: "m",
          model: "m",
          content: [{ type: "tool_use", id: "call_0", name: "Probe", ...block }],
          stop_reason: "tool_use",
        }),
      ),
    )

  it("an explicit null input is a fault, an absent input is {}", async () => {
    expect((await read(json({ input: null }))).faults).toEqual(["null"])
    expect(await read(json({}))).toEqual({ inputs: [{}], faults: [], cut: false })
    expect((await read(json({ input: { n: 1 } }))).inputs).toEqual([{ n: 1 }])
  })
})
