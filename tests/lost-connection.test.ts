/**
 * A reply with no end mark over a real HTTP/2 connection. A clean END_STREAM is
 * the end that the server sent, so the retries have a limit. A lost connection
 * has none. The mark of the transport selects only this limit: it never makes a
 * complete reply a cut one, or a cut reply a complete one.
 *
 * The server writes raw frames. The adapters, the transport and the agent loop
 * are real. Only the clock is fake.
 *
 * @module tests/lost-connection.test
 */

import { type AddressInfo, createServer, type Server, type Socket } from "node:net"

import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test"

import { AgentCore } from "@minimal-agent/core/sdk/agent-core"

import {
  _resetGzipRejectedForTest,
  anthropicAdapter,
  bootstrapAnthropic,
} from "../ma-llm-anthropic-plugin/adapter.ts"
import { antigravityAdapter } from "../ma-llm-antigravity-plugin/adapter.ts"
import { findAntigravityModel } from "../ma-llm-antigravity-plugin/models.ts"
import {
  endStream as cursorEnd,
  endStreamError as cursorEndError,
  text as cursorText,
  thinking as cursorThinking,
  turnEnded,
} from "../ma-llm-cursor-plugin/__fixtures__/bidi-server.ts"
import { useOfflineFetch } from "../ma-llm-cursor-plugin/__fixtures__/offline-fetch.ts"
import { cursorAdapter } from "../ma-llm-cursor-plugin/adapter.ts"
import { cursorCaps } from "../ma-llm-cursor-plugin/capabilities.ts"
import { connectFrame } from "../ma-llm-cursor-plugin/connect/stream.ts"
import { resetCursorBidiSessionsForTests } from "../ma-llm-cursor-plugin/cursor-bidi-session.ts"
import { CURSOR_SURFACE_AGENT_RUN } from "../ma-llm-cursor-plugin/wire-constants.ts"
import {
  bootstrapGenericEndpoint,
  genericEndpointAdapter,
} from "../ma-llm-generic-endpoint-plugin/adapter.ts"
import {
  clearDeltaSessions,
  DELTA_SURFACE_ID,
  openAIChatDeltaCodec,
} from "../ma-llm-generic-endpoint-plugin/delta-codec.ts"
import { ollamaAdapter } from "../ma-llm-ollama-plugin/adapter.ts"
import { ollamaCaps } from "../ma-llm-ollama-plugin/capabilities.ts"
import { bootstrapOpenAI, openaiAdapter } from "../ma-llm-openai-plugin/adapter.ts"
import { makeTestRegistry } from "../ma-llm-openai-plugin/lib/test-registry.ts"
import { openAIChatCompletionsCodec } from "../ma-llm-openai-plugin/surface-codecs.ts"
import {
  registerModel,
  registerProvider,
} from "../node_modules/@minimal-agent/core/src/llm/model-registry.ts"
import {
  canonicalAttemptFn,
  canonicalSendFn,
} from "../node_modules/@minimal-agent/core/src/llm/transport/canonical-send.ts"
import { SYSTEM_CLOCK } from "../node_modules/@minimal-agent/core/src/llm/transport/retry-policy.ts"
import { resetStreamDeltaAccumulator } from "../node_modules/@minimal-agent/core/src/llm/transport/stream-delta.ts"
import { NetworkClient } from "../node_modules/@minimal-agent/core/src/network/client.ts"
import { Http2Transport } from "../node_modules/@minimal-agent/core/src/network/http2-transport.ts"
import { NetworkResponse } from "../node_modules/@minimal-agent/core/src/network/index.ts"

import { frame as sse } from "./support/open-reply.ts"

const CHAT = "openai-chat-completions"
const PROXY = { "x-delta-proxy": "1" }
const GZIP = { "content-encoding": "gzip" }

// The raw HTTP/2 server.

/** `same write`: END_STREAM on the body frame. `open`: the server sends no end. */
type End = "END_STREAM" | "same write" | "open" | "FIN" | "destroy" | "RST 8" | "RST 0" | "GOAWAY"
interface Wire {
  /** Default 200. */
  status?: number
  body: string | Uint8Array
  end: End
  headers?: Record<string, string>
  /** Send each byte of the body in a frame of its own. */
  split?: true
}
/** The ends that look like a normal end of the body. */
const QUIET: readonly End[] = ["FIN", "destroy", "RST 8", "RST 0"]
/** After a GOAWAY, the transport already gave a network error. */
const LOST: readonly End[] = [...QUIET, "GOAWAY"]

const h2 = (type: number, flags: number, id: number, body: Uint8Array = Buffer.alloc(0)) => {
  const head = Buffer.alloc(9)
  head.writeUIntBE(body.length, 0, 3)
  head[3] = type
  head[4] = flags
  head.writeUInt32BE(id, 5)
  return Buffer.concat([head, body])
}
const u32 = (n: number) => Buffer.from([0, 0, 0, n])
/** HPACK: `:status`, then each header as a literal with no index. */
const hpack = (headers: Record<string, string>, status = 200) =>
  Buffer.concat([
    Buffer.from([0x08, 3]),
    Buffer.from(String(status)),
    ...Object.entries(headers).flatMap(([name, value]) => [
      Buffer.from([0, name.length]),
      Buffer.from(name),
      Buffer.from([value.length]),
      Buffer.from(value),
    ]),
  ])

/** The replies of this test. The request body is the index of its reply. */
const wires: Wire[] = []

/** The headers and the body, and then a PING: its answer shows that the client read them. */
function sendBody(socket: Socket, id: number, { status, body, end, headers, split }: Wire) {
  const bytes = typeof body === "string" ? Buffer.from(body) : body
  const fields = { "content-type": "text/event-stream", ...headers }
  const ping = h2(6, 0, 0, Buffer.alloc(8))
  const flags = end === "same write" ? 1 : 0
  const data = split
    ? Array.from(bytes, (byte, i) =>
        h2(0, i === bytes.length - 1 ? flags : 0, id, Buffer.from([byte])),
      )
    : [h2(0, flags, id, bytes)]
  socket.write(Buffer.concat([h2(1, 4, id, hpack(fields, status)), ...data, ping]))
}

function sendEnd(socket: Socket, id: number, { end }: Wire) {
  if (end === "END_STREAM") socket.write(h2(0, 1, id))
  if (end === "RST 8") socket.write(h2(3, 0, id, u32(8)))
  if (end === "RST 0") socket.write(h2(3, 0, id, u32(0)))
  if (end === "GOAWAY") socket.write(h2(7, 0, 0, Buffer.concat([u32(id), u32(0)])))
  if (end === "destroy") socket.destroy()
  if (end === "FIN" || end === "GOAWAY") socket.end()
}

/** One connection has one request, so a fault can hit only its own request. */
function serve(socket: Socket) {
  let reply: Wire | undefined
  let input = Buffer.alloc(0)
  let open = false
  socket.on("error", () => {})
  socket.on("data", (data: Buffer) => {
    input = Buffer.concat([input, data])
    if (!open) {
      if (input.length < 24) return
      input = input.subarray(24)
      open = true
      socket.write(h2(4, 0, 0))
    }
    while (input.length >= 9 && input.length >= 9 + input.readUIntBE(0, 3)) {
      const size = 9 + input.readUIntBE(0, 3)
      const type = input[3]
      const flags = input[4] ?? 0
      const id = input.readUInt32BE(5)
      const payload = input.subarray(9, size)
      input = input.subarray(size)
      if (type === 4 && !(flags & 1)) socket.write(h2(4, 1, 0))
      if (type === 0 && !reply) {
        reply = wires[Number(payload)] as Wire
        sendBody(socket, id, reply)
      }
      // The client cancelled the stream: it has all that it needs.
      if (type === 3) return void socket.destroy()
      if (type === 6 && flags & 1 && reply) sendEnd(socket, 1, reply)
    }
  })
}

// The providers.

const specs: Array<{ surfaceId: string }> = []
const registry = makeTestRegistry()
const bootstrap = {
  models: { ...registry.models, register: (spec: { surfaceId: string }) => void specs.push(spec) },
  providers: registry.providers,
} as never
bootstrapOpenAI(bootstrap)
bootstrapAnthropic(bootstrap)
const modelOf = (surfaceId: string) => specs.find((s) => s.surfaceId === surfaceId) as object

const event = (data: { type: string } & Record<string, unknown>) =>
  `event: ${data.type}\n${sse(data)}`
const chat = (delta: object, finish_reason: string | null = null) =>
  sse({ id: "c", model: "m", choices: [{ index: 0, delta, finish_reason }] })
const call = { name: "Probe", arguments: '{"n":' }
const CHAT_REPLIES = {
  good: `${chat({ content: "hi" })}${chat({}, "stop")}data: [DONE]\n\n`,
  text: chat({ content: "hi" }),
  cuts: {
    "in thinking": chat({ reasoning_content: "plan" }),
    "in a tool call": chat({
      tool_calls: [{ index: 0, id: "call_1", type: "function", function: call }],
    }),
  },
}
const START = event({
  type: "message_start",
  message: { id: "m", model: "m", usage: { input_tokens: 3, output_tokens: 1 } },
})
const block = (content_block: object, delta: object) =>
  event({ type: "content_block_start", index: 0, content_block }) +
  event({ type: "content_block_delta", index: 0, delta })
const ANTHROPIC_TEXT = START + block({ type: "text", text: "" }, { type: "text_delta", text: "hi" })
const ollama = (message: object, done = false) =>
  `${JSON.stringify({ model: "m", message: { role: "assistant", ...message }, done, ...(done ? { done_reason: "stop" } : {}) })}\n`
const gemini = (parts: object[], finishReason?: string) =>
  sse({ response: { responseId: "r", candidates: [{ content: { parts }, finishReason }] } })
const item = { item_id: "msg_1", output_index: 0, content_index: 0 }
const RESPONSES_TEXT =
  event({ type: "response.created", response: { id: "r", model: "m", status: "in_progress" } }) +
  event({
    type: "response.output_item.added",
    output_index: 0,
    item: { id: "msg_1", type: "message", role: "assistant", content: [] },
  }) +
  event({
    type: "response.content_part.added",
    ...item,
    part: { type: "output_text", text: "", annotations: [] },
  }) +
  event({ type: "response.output_text.delta", ...item, delta: "hi" })

interface Row {
  adapter: object
  model: object
  auth?: object
  env?: Record<string, string>
  /** A complete reply, a reply that is cut after text, and cuts with no answer. */
  good: string | Uint8Array
  text: string | Uint8Array
  cuts: Record<string, string | Uint8Array>
}
const GENERIC = {
  adapter: genericEndpointAdapter,
  model: {
    surfaceId: CHAT,
    displayName: "g",
    capabilities: openAIChatCompletionsCodec.defaultCapabilities,
  },
  ...CHAT_REPLIES,
}
const CURSOR = {
  adapter: cursorAdapter,
  model: {
    surfaceId: CURSOR_SURFACE_AGENT_RUN,
    displayName: "c",
    capabilities: cursorCaps({ thinking: true }),
    vendorIds: { cursor: "default" },
  },
  auth: { kind: "custom", headers: { authorization: "Bearer test" } },
  good: Buffer.concat([cursorText("hi"), turnEnded()]),
  text: cursorText("hi"),
  cuts: { "in thinking": cursorThinking("plan") },
}
const ROWS: Record<string, Row> = {
  anthropic: {
    adapter: anthropicAdapter,
    model: modelOf("anthropic-messages"),
    good:
      ANTHROPIC_TEXT +
      event({ type: "content_block_stop", index: 0 }) +
      event({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 7 },
      }) +
      event({ type: "message_stop" }),
    text: ANTHROPIC_TEXT,
    cuts: {
      "after message_start": START,
      "in thinking":
        START +
        block({ type: "thinking", thinking: "" }, { type: "thinking_delta", thinking: "plan" }),
    },
  },
  "openai chat": { adapter: openaiAdapter, model: modelOf(CHAT), ...CHAT_REPLIES },
  "generic chat": { ...GENERIC, env: { MINIMAL_AGENT_FORMAT: CHAT } },
  "generic chat-delta": { ...GENERIC, env: { MINIMAL_AGENT_FORMAT: DELTA_SURFACE_ID } },
  ollama: {
    adapter: ollamaAdapter,
    model: {
      surfaceId: "custom",
      displayName: "m",
      capabilities: ollamaCaps({ contextWindow: 128_000 }),
    },
    good: ollama({ content: "hi" }) + ollama({ content: "" }, true),
    text: ollama({ content: "hi" }),
    cuts: { "in thinking": ollama({ content: "", thinking: "plan" }) },
  },
  antigravity: {
    adapter: antigravityAdapter,
    model: findAntigravityModel("gemini-4-neon-high") as object,
    auth: { kind: "oauth", token: "t" },
    good: gemini([{ text: "hi" }]) + gemini([], "STOP"),
    text: gemini([{ text: "hi" }]),
    cuts: {
      "in thinking": gemini([{ text: "plan", thought: true }]),
      "with no candidate": sse({ response: { responseId: "r" } }),
    },
  },
  "cursor bidi": CURSOR,
  "cursor legacy": { ...CURSOR, env: { MA_CURSOR_BIDI: "0" } },
  // A cut with no answer has no limit here, with or without the mark.
  "openai responses": {
    adapter: openaiAdapter,
    model: modelOf("openai-responses"),
    good:
      RESPONSES_TEXT +
      event({
        type: "response.completed",
        response: {
          id: "r",
          status: "completed",
          usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
        },
      }),
    text: RESPONSES_TEXT,
    cuts: {},
  },
}

// The Cursor adapter also uses the global fetch: no test may reach the real server.
useOfflineFetch()

const savedEnv = { ...process.env }
let server: Server
const transports: Http2Transport[] = []

beforeAll(async () => {
  for (const [name, row] of Object.entries(ROWS)) {
    registerProvider({ ...row.adapter, id: `lost-${name}` } as never)
    registerModel({ ...row.model, id: `lost-m-${name}`, providerId: `lost-${name}` } as never)
  }
  bootstrapGenericEndpoint({
    models: registry.models,
    providers: registry.providers,
    surfaceCodecs: {
      register() {},
      find: (id: string) =>
        id === DELTA_SURFACE_ID ? openAIChatDeltaCodec : openAIChatCompletionsCodec,
      list: () => [openAIChatCompletionsCodec, openAIChatDeltaCodec],
    },
  } as never)
  server = createServer(serve)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
})

afterAll(() => void server.close())

afterEach(async () => {
  await Promise.all(transports.splice(0).map((transport) => transport.close()))
  wires.length = 0
  process.env = { ...savedEnv }
  resetCursorBidiSessionsForTests()
  clearDeltaSessions()
  resetStreamDeltaAccumulator()
})

/** The model requests go to the raw server. Request `n` gets `replies[n]`, and the last repeats. */
function network(name: string, replies: Wire[]) {
  const count = { requests: 0 }
  process.env.MINIMAL_AGENT_ENDPOINT = "http://generic.invalid/v1/chat/completions"
  process.env.MA_CURSOR_BIDI_HEARTBEAT_MS = "0"
  process.env.MA_CURSOR_CARRY_DIR = ""
  Object.assign(process.env, ROWS[name]?.env)
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  const side = (body: string) =>
    new NetworkResponse({
      status: 200,
      headers: { "content-type": "application/json" },
      transport: { id: "side" },
      body: new Blob([body]).stream(),
    })
  const request = async (req: { id: string; method?: string; label?: string; url?: string }) => {
    if (req.url?.includes("loadCodeAssist")) return side('{"cloudaicompanionProject":"p"}')
    const isSide = name.startsWith("cursor")
      ? req.label !== "cursor-agent-run"
      : req.method !== "POST" || req.url?.includes(":fetch")
    if (isSide) return side("{}")
    const body = String(
      wires.push(replies[Math.min(count.requests++, replies.length - 1)] as Wire) - 1,
    )
    const transport = new Http2Transport()
    transports.push(transport)
    const res = await transport.request({ id: req.id, label: "t", method: "POST", url, body })
    return Object.assign(res, { writeRequestBody() {}, endRequestBody() {} })
  }
  return { count, client: new NetworkClient({ primary: { id: "raw", request } as never }) }
}

const list = (n: number, body: Wire["body"], end: End, headers?: Wire["headers"]): Wire[] =>
  Array.from({ length: n }, () => ({ body, end, ...(headers ? { headers } : {}) }))
const authOf = (name: string) =>
  ({ type: "provider", auth: ROWS[name]?.auth ?? { kind: "api-key", key: "t" } }) as never

/** One turn of the agent loop. */
async function turn(name: string, replies: Wire[], config: object = {}) {
  const { count, client } = network(name, replies)
  const waits: number[] = []
  let now = 1_000_000
  const core = new AgentCore({
    auth: authOf(name),
    model: `lost-m-${name}`,
    providerId: `lost-${name}`,
    networkClient: client as never,
    systemPrompt: "",
    maxTokens: 4096,
    syntheticTextResolver: { resolve: (kind) => `text of ${kind}` },
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
    eventSink: {
      emit: (e) => {
        if (e.type === "status" && e.phase === "retrying" && !e.heartbeat)
          waits.push(e.nextDelayMs ?? 0)
      },
    },
    sendFn: canonicalAttemptFn as never,
    retry: {
      clock: {
        now: () => now,
        sleep: async (ms: number) => {
          now += ms
        },
      },
      random: () => 0,
    },
    ...config,
  })
  const gen = core.run("go")
  let step = await gen.next()
  while (!step.done) step = await gen.next()
  return { outcome: step.value.outcome, requests: count.requests, waits }
}

const GROWING = [2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000]

describe("a reply with no answer and no end mark", () => {
  for (const [name, { cuts, good }] of Object.entries(ROWS)) {
    for (const [position, cut] of Object.entries(cuts)) {
      it(`${name}, ${position}: a clean end has 3 retries, a lost connection has no limit`, async () => {
        const clean = await turn(name, [
          ...list(6, cut, "END_STREAM"),
          ...list(1, good, "END_STREAM"),
        ])
        expect(clean).toMatchObject({ outcome: "waiting", requests: 4 })
        for (const end of ["FIN", "RST 0"] as const) {
          const lost = await turn(name, [...list(8, cut, end), ...list(1, good, "END_STREAM")])
          expect(lost).toMatchObject({ outcome: "completed", requests: 9 })
          if (position !== "with no candidate") expect(lost.waits).toEqual(GROWING)
        }
      })
    }
  }

  for (const end of LOST) {
    it(`${end}: no limit, and the wait grows from 2 s to 60 s`, async () => {
      const { good, cuts } = ROWS.anthropic as Row
      const cut = cuts["in thinking"] as string
      const r = await turn("anthropic", [...list(8, cut, end), ...list(1, good, "END_STREAM")])
      expect(r).toMatchObject({ outcome: "completed", requests: 9 })
      if (end !== "GOAWAY") expect(r.waits).toEqual(GROWING)
    })
  }

  it("a tool call that is not complete, in a reply with its end mark: the limit stays", async () => {
    const lostCall = `${chat({}, "tool_calls")}data: [DONE]\n\n`
    for (const end of ["END_STREAM", ...QUIET] as const) {
      const r = await turn("openai chat", list(1, lostCall, end))
      expect([end, r]).toMatchObject([end, { outcome: "waiting", requests: 4 }])
    }
  })

  it("a compressed body keeps the mark, and does not invent one", async () => {
    const { good, cuts } = ROWS.anthropic as Row
    const cut = Bun.gzipSync(Buffer.from(cuts["in thinking"] as string))
    const last = list(1, good, "END_STREAM")
    const clean = await turn("anthropic", [...list(8, cut, "END_STREAM", GZIP), ...last])
    expect(clean).toMatchObject({ outcome: "waiting", requests: 4 })
    const lost = await turn("anthropic", [...list(8, cut, "FIN", GZIP), ...last])
    expect(lost).toMatchObject({ outcome: "completed", requests: 9 })
  })

  it("a clean end of the delta proxy is not a sure end of the provider", async () => {
    const { good, cuts } = ROWS["generic chat-delta"] as Row
    const cut = cuts["in thinking"] as string
    const replies = [...list(8, cut, "END_STREAM", PROXY), ...list(1, good, "END_STREAM", PROXY)]
    const r = await turn("generic chat-delta", replies)
    expect(r).toEqual({ outcome: "completed", requests: 9, waits: GROWING })
  })
})

it("with `proxySpeedup`, a clean end is not sure, also when the reply does not name a proxy", async () => {
  const { good, cuts } = ROWS["openai chat"] as Row
  const replies = [
    ...list(8, cuts["in thinking"] as string, "END_STREAM"),
    ...list(1, good, "END_STREAM"),
  ]
  const proxySpeedup = { endpoint: "https://proxy.invalid" }
  const r = await turn("openai chat", replies, { proxySpeedup })
  expect(r).toEqual({ outcome: "completed", requests: 9, waits: GROWING })
})

describe("a reply with its end mark and no usable answer keeps its 3 retries", () => {
  const DONE = "data: [DONE]\n\n"
  const STOP = event({ type: "message_stop" })
  const { "in thinking": think, "in a tool call": toolCut } = CHAT_REPLIES.cuts
  const anthropicCut =
    START +
    block(
      { type: "tool_use", id: "toolu_1", name: "Probe", input: {} },
      { type: "input_json_delta", partial_json: '{"n":' },
    )
  const proxySpeedup = { endpoint: "https://proxy.invalid" }
  const cases: Array<
    [name: string, row: string, cut: string, mark: string, Wire["headers"]?, object?]
  > = [
    ["a cut tool call", "openai chat", toolCut, DONE],
    ["a cut tool call", "generic chat", toolCut, DONE],
    ["a cut tool call", "generic chat-delta", toolCut, DONE],
    ["thinking", "generic chat-delta", think, DONE],
    ["thinking, behind a proxy", "generic chat-delta", think, DONE, PROXY],
    ["a cut tool call, proxySpeedup", "openai chat", toolCut, DONE, PROXY, { proxySpeedup }],
    ["a cut tool call", "anthropic", anthropicCut, STOP],
  ]
  for (const [name, row, cut, mark, headers, config] of cases) {
    it(`${row}: ${name}`, async () => {
      const { good } = ROWS[row] as Row
      // The reader behind a proxy waits for `delta.done`, so its rows have only two ends.
      const ends: End[] = ["open", "FIN", "RST 8", "RST 0", "END_STREAM", "same write"]
      for (const end of headers ? (["FIN", "same write"] as const) : ends) {
        const replies = [...list(8, cut + mark, end, headers), ...list(1, good, end, headers)]
        const r = await turn(row, replies, config)
        expect([end, r]).toMatchObject([end, { outcome: "waiting", requests: 4 }])
      }
      for (const end of ["FIN", "RST 0"] as const) {
        const replies = [...list(8, cut, end, headers), ...list(1, good, "END_STREAM", headers)]
        const lost = await turn(row, replies, config)
        expect([end, lost]).toMatchObject([end, { outcome: "completed", requests: 9 }])
      }
    })
  }

  it("a complete JSON body in place of a stream. A cut one has no limit after a lost connection", async () => {
    const headers = { "content-type": "application/json" }
    const json = '{"id":"x","object":"chat.completion","choices":[{"index":0}]}'
    for (const row of ["openai chat", "generic chat", "generic chat-delta"]) {
      const last = list(1, (ROWS[row] as Row).good, "END_STREAM")
      const full = await turn(row, [...list(8, json, "FIN", headers), ...last])
      expect([row, full]).toMatchObject([row, { outcome: "waiting", requests: 4 }])
      const cut = await turn(row, [...list(8, json.slice(0, -1), "FIN", headers), ...last])
      expect([row, cut]).toMatchObject([row, { outcome: "completed", requests: 9 }])
    }
  })

  it("anthropic: a stop reason, and a tool call that is still open", async () => {
    const stop = { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} }
    const last = list(1, (ROWS.anthropic as Row).good, "END_STREAM")
    const replies = [...list(8, anthropicCut + event(stop), "FIN"), ...last]
    expect(await turn("anthropic", replies)).toMatchObject({ outcome: "waiting", requests: 4 })
  })

  it("anthropic: message_stop in another form is the mark, and a nested one is not", async () => {
    const last = list(1, (ROWS.anthropic as Row).good, "END_STREAM")
    const stop = 'data: { "x": 1, "type" : "message_stop" }\r\n\r\n'
    const ended = await turn("anthropic", [...list(8, anthropicCut + stop, "FIN"), ...last])
    expect(ended).toMatchObject({ outcome: "waiting", requests: 4 })
    const nested = sse({ type: "ping", x: { type: "message_stop" } })
    const lost = await turn("anthropic", [...list(8, anthropicCut + nested, "FIN"), ...last])
    expect(lost).toMatchObject({ outcome: "completed", requests: 9 })
  })

  it("an error frame of the server keeps its limit after a lost connection", async () => {
    const error = sse({ error: { message: "The account is in review", code: "new_code" } })
    for (const row of ["openai chat", "generic chat", "generic chat-delta"]) {
      const last = list(1, (ROWS[row] as Row).good, "END_STREAM")
      const r = await turn(row, [...list(8, error, "FIN"), ...last])
      expect([row, r]).toMatchObject([row, { outcome: "waiting", requests: 4 }])
    }
  })

  it("the text of a mark in a binary body is not a mark", async () => {
    const headers = { "content-type": "application/connect+proto" }
    const cut = cursorThinking("plan\ndata: [DONE]\n")
    const good = (ROWS["cursor bidi"] as Row).good
    const replies = [...list(8, cut, "FIN", headers), ...list(1, good, "END_STREAM", headers)]
    const r = await turn("cursor bidi", replies)
    expect(r).toMatchObject({ outcome: "completed", requests: 9 })
  })
})

describe("cursor: the end frame of Connect is an end mark", () => {
  const PROTO = { "content-type": "application/connect+proto" }
  const think = cursorThinking("plan")
  const zipped = connectFrame(3, Bun.gzipSync(new Uint8Array()))
  const join = (...parts: Uint8Array[]) => Buffer.concat(parts)
  const good = list(1, join(cursorText("hi"), turnEnded()), "END_STREAM", PROTO)

  for (const row of ["cursor bidi", "cursor legacy"]) {
    for (const [name, end, split] of [
      ["an empty end frame", cursorEnd()],
      ["a compressed end frame", zipped],
      ["an end frame in many chunks", zipped, true],
    ] as Array<[string, Uint8Array, true?]>) {
      it(`${row}: ${name} keeps the 3 retries`, async () => {
        for (const how of ["open", "FIN", "RST 8", "RST 0", "END_STREAM", "same write"] as const) {
          const cut = list(8, join(think, end), how, PROTO).map((w) => ({
            ...w,
            ...(split ? { split } : {}),
          }))
          const r = await turn(row, [...cut, ...good])
          expect([how, r]).toMatchObject([how, { outcome: "waiting", requests: 4 }])
        }
      })
    }

    it(`${row}: no complete end frame and a lost connection: no limit`, async () => {
      for (const [name, body] of [
        ["no end frame", think],
        ["the bytes of an end frame in a text", cursorThinking("\u0002\0\0\0\0")],
        ["a cut header", join(think, cursorEnd().subarray(0, 4))],
        ["a cut payload", join(think, zipped.subarray(0, -1))],
        ["a length of 4 GB", join(think, Uint8Array.of(2, 255, 255, 255, 255, 1))],
      ] as const) {
        for (const how of ["FIN", "RST 0"] as const) {
          const r = await turn(row, [...list(8, body, how, PROTO), ...good])
          expect([name, how, r]).toMatchObject([name, how, { outcome: "completed", requests: 9 }])
        }
      }
    })

    it(`${row}: an end frame with an error keeps the path of its code`, async () => {
      for (const how of ["FIN", "END_STREAM"] as const) {
        const failed = list(8, join(think, cursorEndError("permission_denied")), how, PROTO)
        expect(await turn(row, [...failed, ...good])).toMatchObject({
          outcome: "waiting",
          requests: 1,
        })
        const busy = list(8, join(think, cursorEndError("unavailable")), how, PROTO)
        expect(await turn(row, [...busy, ...good])).toMatchObject({
          outcome: "completed",
          requests: 9,
        })
      }
    })
  }
})

describe("two responses in one attempt: only the last one decides", () => {
  const JSON_TYPE = { "content-type": "application/json" }
  const json = (status: number, error: object): Wire => ({
    status,
    body: JSON.stringify({ type: "error", error }),
    end: "END_STREAM",
    headers: JSON_TYPE,
  })
  const ENCODING = json(415, { type: "invalid_request_error", message: "Content-Encoding" })
  const EXPIRED = json(401, { type: "authentication_error", message: "expired" })
  const think = (row: string) => ROWS[row]?.cuts["in thinking"] as string
  const toolCut =
    START +
    event({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_1", name: "Probe", input: {} },
    })

  /** One attempt with no retry: its requests, and its error. */
  async function attempt(name: string, replies: Wire[], auth = authOf(name)) {
    const { count, client } = network(name, replies)
    const gen = canonicalAttemptFn({
      auth,
      model: `lost-m-${name}`,
      selectedProviderId: `lost-${name}`,
      messages: [{ role: "user", content: [{ type: "text", text: "go ".repeat(900) }] }],
      maxTokens: 100,
      networkClient: client,
    } as never)
    try {
      while (!(await gen.next()).done);
    } catch (error) {
      const { code, unknownProviderCode: limit } = error as Record<string, unknown>
      return { requests: count.requests, code, limit }
    }
    return { requests: count.requests }
  }

  it("a 415, then a lost stream: no limit. Then a stream with its end mark: the limit", async () => {
    // Only a compressed request gets the 415. Another test file can leave gzip off.
    delete process.env.MINIMAL_AGENT_NO_REQUEST_GZIP
    _resetGzipRejectedForTest()
    const lost = await attempt("anthropic", [ENCODING, ...list(1, think("anthropic"), "FIN")])
    expect(lost).toEqual({ requests: 2, code: "no_answer", limit: undefined })
    _resetGzipRejectedForTest()
    const cut = toolCut + event({ type: "message_stop" })
    const ended = await attempt("anthropic", [ENCODING, ...list(1, cut, "FIN")])
    _resetGzipRejectedForTest()
    const code = "unfinished_tool_call"
    expect(ended).toEqual({ requests: 2, code, limit: code })
  })

  it("a 401 and a refresh, then a lost stream: no limit", async () => {
    const auth = {
      type: "provider",
      auth: { kind: "oauth", token: "old", refresh: async () => ({ token: "new" }) },
    } as never
    const lost = await attempt("anthropic", [EXPIRED, ...list(1, think("anthropic"), "FIN")], auth)
    expect(lost).toEqual({ requests: 2, code: "no_answer", limit: undefined })
  })

  it("antigravity: the project request, then a lost stream: no limit", async () => {
    // A new token: the project is not in the cache.
    const auth = { type: "provider", auth: { kind: "oauth", token: crypto.randomUUID() } } as never
    const lost = await attempt("antigravity", list(1, think("antigravity"), "FIN"), auth)
    expect(lost).toEqual({ requests: 1, code: "no_answer", limit: undefined })
  })

  it("a delta proxy that answers 409 first, then a lost stream: no limit", async () => {
    const conflict = { ...json(409, {}), body: '{"error":{"code":"session_unknown"}}' }
    const { good, cuts } = ROWS["openai chat"] as Row
    const cut = list(1, cuts["in thinking"] as string, "FIN", PROXY)
    const replies = [
      ...Array.from({ length: 8 }, () => [conflict, ...cut]).flat(),
      ...list(1, good, "END_STREAM", PROXY),
    ]
    const proxySpeedup = { endpoint: "https://proxy.invalid" }
    const r = await turn("openai chat", replies, { proxySpeedup })
    expect(r).toEqual({ outcome: "completed", requests: 17, waits: GROWING })
  })

  it("a late chunk of the first response does not change the second one", async () => {
    const id = "lost-late"
    const replies = [
      { body: "{}", type: "application/json" },
      { body: START, type: "text/event-stream" },
    ]
    const request = async () => {
      const { body, type } = replies.shift() as (typeof replies)[number]
      const headers = { "content-type": type }
      return new NetworkResponse({
        status: 200,
        headers,
        transport: { id: "fake" },
        body: new Blob([body]).stream(),
      })
    }
    registerProvider({
      ...anthropicAdapter,
      id,
      async *run(_req: unknown, _model: unknown, ctx: { networkClient: NetworkClient }) {
        const ask = { label: "t", method: "POST", url: "https://late.invalid/" } as const
        const first = await ctx.networkClient.request(ask)
        const second = await ctx.networkClient.request(ask)
        await second.text()
        await first.text()
        const cause = Object.assign(new Error("cut"), { unknownProviderCode: "no_answer" })
        yield {
          type: "stream_error",
          retryable: true,
          upstreamType: "stream_closed_without_terminal",
          cause,
        }
      },
    } as never)
    registerModel({ ...(ROWS.anthropic as Row).model, id, providerId: id } as never)
    const gen = canonicalAttemptFn({
      auth: authOf("anthropic"),
      model: id,
      selectedProviderId: id,
      messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      maxTokens: 100,
      networkClient: new NetworkClient({ primary: { id: "fake", request } as never }),
    } as never)
    const error = await gen.next().then(
      () => undefined,
      (e: unknown) => e,
    )
    expect(error).toMatchObject({ message: "cut" })
    expect(error).not.toHaveProperty("unknownProviderCode")
  })
})

describe("the mark selects only the retry limit", () => {
  for (const [name, { good, text }] of Object.entries(ROWS)) {
    it(`${name}: a complete reply stays complete when the connection is lost`, async () => {
      for (const end of ["END_STREAM", ...LOST] as const) {
        const r = await turn(name, list(1, good, end))
        expect([end, r]).toEqual([end, { outcome: "completed", requests: 1, waits: [] }])
      }
    })

    it(`${name}: a cut after text has the same result with and without the mark`, async () => {
      const clean = await turn(name, [
        ...list(1, text, "END_STREAM"),
        ...list(1, good, "END_STREAM"),
      ])
      const lost = await turn(name, [...list(1, text, "FIN"), ...list(1, good, "END_STREAM")])
      expect(lost).toEqual(clean)
    })
  }
})

it("a side call keeps its 3 retries for a clean end and for a lost connection", async () => {
  const sleep = spyOn(SYSTEM_CLOCK, "sleep").mockImplementation(async () => {})
  try {
    for (const end of ["END_STREAM", ...QUIET] as const) {
      const cut = (ROWS.anthropic as Row).cuts["in thinking"] as string
      const { count, client } = network("anthropic", list(1, cut, end))
      const gen = canonicalSendFn({
        auth: authOf("anthropic"),
        model: "lost-m-anthropic",
        selectedProviderId: "lost-anthropic",
        messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
        maxTokens: 100,
        networkClient: client,
      } as never)
      const error = await gen.next().then(
        () => undefined,
        (e: unknown) => e,
      )
      expect(error).toMatchObject({ code: "no_answer" })
      expect([end, count.requests]).toEqual([end, 4])
    }
  } finally {
    sleep.mockRestore()
  }
})
