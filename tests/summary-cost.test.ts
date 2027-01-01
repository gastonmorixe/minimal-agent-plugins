/**
 * The paid requests of the memory summary for an unchanged `memory.md`. Each
 * row sends the bytes of one provider form through its adapter, the core side
 * call (or the live fork) and the summary job. The clock and the network are
 * fake.
 *
 * A reply that was cut after its text is saved one time, and no later job
 * pays. Without this, the job pays again after each wait, with no end. The
 * Anthropic wire is the exception: its cut text is never saved.
 *
 * @module tests/summary-cost.test
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "bun:test"

import { AgentCore } from "@minimal-agent/core/sdk/agent-core"

import { anthropicAdapter, bootstrapAnthropic } from "../ma-llm-anthropic-plugin/adapter.ts"
import { antigravityAdapter } from "../ma-llm-antigravity-plugin/adapter.ts"
import { findAntigravityModel } from "../ma-llm-antigravity-plugin/models.ts"
import {
  text as cursorText,
  endStreamError,
  FakeCursorServer,
  turnEnded,
} from "../ma-llm-cursor-plugin/__fixtures__/bidi-server.ts"
import { useOfflineFetch } from "../ma-llm-cursor-plugin/__fixtures__/offline-fetch.ts"
import { cursorAdapter } from "../ma-llm-cursor-plugin/adapter.ts"
import { cursorCaps } from "../ma-llm-cursor-plugin/capabilities.ts"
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
import type { LlmForkRequest, PluginHost } from "../ma-memory-plugin/lib/host-types.ts"
import { DEFAULT_MEMORY_CONFIG } from "../ma-memory-plugin/lib/memory-config.ts"
import { formatBullet } from "../ma-memory-plugin/lib/parse.ts"
import { projectMemoryPath } from "../ma-memory-plugin/lib/store.ts"
import { resetSummaryJobState, runSummaryJob } from "../ma-memory-plugin/lib/summary-job.ts"
import { renderSummaryFromDisk, summaryPathFor } from "../ma-memory-plugin/lib/summary-refresh.ts"
import {
  registerModel,
  registerProvider,
} from "../node_modules/@minimal-agent/core/src/llm/model-registry.ts"
import { canonicalAttemptFn } from "../node_modules/@minimal-agent/core/src/llm/transport/canonical-send.ts"
import { resetStreamDeltaAccumulator } from "../node_modules/@minimal-agent/core/src/llm/transport/stream-delta.ts"
import { NetworkClient } from "../node_modules/@minimal-agent/core/src/network/client.ts"
import { NetworkResponse } from "../node_modules/@minimal-agent/core/src/network/index.ts"
import { createLlmSideRequest } from "../node_modules/@minimal-agent/core/src/plugins/host/providers/llm-side.ts"

const MIN = 60_000
/** Job times on each day: one in the 30 minute wait, and one after each wait. */
const TICKS = [0, 10 * MIN, 30 * MIN, 60 * MIN, 600 * MIN]
/** A job that pays after each wait, and the day cap of `cold-fork`. */
const EACH_WAIT = { "side-call": 4, "cold-fork": 3 }

const SUMMARY = "summary line with facts. ".repeat(60)
const KEY = { kind: "api-key", key: "t" }
const BEARER = { kind: "custom", headers: { authorization: "Bearer x" } }

const sse = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`
const event = (data: { type: string } & Record<string, unknown>) =>
  `event: ${data.type}\n${sse(data)}`

const chat = (delta: object, finish: string | null = null) =>
  sse({ id: "c", model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })
const CHAT_CUT = chat({ content: SUMMARY })
const CHAT = { cut: CHAT_CUT, good: `${CHAT_CUT}${chat({}, "stop")}data: [DONE]\n\n` }

const ANTHROPIC_CUT =
  event({
    type: "message_start",
    message: { id: "m", model: "m", usage: { input_tokens: 3, output_tokens: 1 } },
  }) +
  event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
  event({
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: SUMMARY },
  })
const ANTHROPIC_NO_STOP =
  ANTHROPIC_CUT +
  event({ type: "content_block_stop", index: 0 }) +
  event({
    type: "message_delta",
    delta: { stop_reason: "end_turn" },
    usage: { output_tokens: 7 },
  })
const ANTHROPIC_GOOD = ANTHROPIC_NO_STOP + event({ type: "message_stop" })

const responsesItem = { item_id: "msg_1", output_index: 0, content_index: 0 }
const RESPONSES_CUT =
  event({ type: "response.created", response: { id: "r", model: "m", status: "in_progress" } }) +
  event({
    type: "response.output_item.added",
    output_index: 0,
    item: { id: "msg_1", type: "message", role: "assistant", content: [] },
  }) +
  event({
    type: "response.content_part.added",
    ...responsesItem,
    part: { type: "output_text", text: "", annotations: [] },
  }) +
  event({ type: "response.output_text.delta", ...responsesItem, delta: SUMMARY })
const RESPONSES_GOOD =
  RESPONSES_CUT +
  event({
    type: "response.completed",
    response: {
      id: "r",
      status: "completed",
      usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
    },
  })

const ollama = (content: string, done: boolean) =>
  `${JSON.stringify({
    model: "m",
    message: { role: "assistant", content },
    done,
    ...(done ? { done_reason: "stop" } : {}),
  })}\n`
const gemini = (text: string, finishReason?: string) =>
  sse({
    response: {
      responseId: "r",
      candidates: [{ content: { parts: text ? [{ text }] : [] }, finishReason }],
    },
  })

const specs: Array<{ surfaceId: string }> = []
const registry = makeTestRegistry()
const bootstrap = {
  models: { ...registry.models, register: (spec: { surfaceId: string }) => void specs.push(spec) },
  providers: registry.providers,
} as never
bootstrapOpenAI(bootstrap)
bootstrapAnthropic(bootstrap)
const modelOf = (surfaceId: string): object => {
  const spec = specs.find((s) => s.surfaceId === surfaceId)
  if (!spec) throw new Error(`no model for ${surfaceId}`)
  return spec
}
const GENERIC = {
  surfaceId: "openai-chat-completions",
  displayName: "g",
  capabilities: openAIChatCompletionsCodec.defaultCapabilities,
}
const CURSOR = {
  surfaceId: CURSOR_SURFACE_AGENT_RUN,
  displayName: "c",
  capabilities: cursorCaps({ thinking: true }),
  vendorIds: { cursor: "default" },
}

type Reply = string | Uint8Array[]
interface Row {
  adapter: object
  model: object
  auth: object
  /** A complete reply, and a reply that was cut after its text. */
  good: Reply
  cut: Reply
  env?: Record<string, string>
  /** The cut text is never saved, so the job pays after each wait. */
  cutNotSaved?: true
  /** The provider permits no live fork: nothing is sent. */
  noFork?: true
}

const cursorRow = {
  adapter: cursorAdapter,
  model: CURSOR,
  auth: BEARER,
  good: [cursorText(SUMMARY), turnEnded()],
  cut: [cursorText(SUMMARY)],
  noFork: true as const,
}
const anthropicRow = {
  adapter: anthropicAdapter,
  model: modelOf("anthropic-messages"),
  auth: KEY,
  good: ANTHROPIC_GOOD,
}
const ROWS: Record<string, Row> = {
  "openai-responses": {
    adapter: openaiAdapter,
    model: modelOf("openai-responses"),
    auth: KEY,
    good: RESPONSES_GOOD,
    cut: RESPONSES_CUT,
  },
  antigravity: {
    adapter: antigravityAdapter,
    model: findAntigravityModel("gemini-4-neon-high") as object,
    auth: { kind: "oauth", token: "t" },
    good: gemini(SUMMARY) + gemini("", "STOP"),
    cut: gemini(SUMMARY),
  },
  "generic chat-delta": {
    adapter: genericEndpointAdapter,
    model: GENERIC,
    auth: KEY,
    ...CHAT,
    env: { MINIMAL_AGENT_FORMAT: DELTA_SURFACE_ID },
  },
  "openai chat": {
    adapter: openaiAdapter,
    model: modelOf("openai-chat-completions"),
    auth: KEY,
    ...CHAT,
  },
  "generic chat": {
    adapter: genericEndpointAdapter,
    model: GENERIC,
    auth: KEY,
    ...CHAT,
    env: { MINIMAL_AGENT_FORMAT: "openai-chat-completions" },
  },
  ollama: {
    adapter: ollamaAdapter,
    model: {
      surfaceId: "custom",
      displayName: "m",
      capabilities: ollamaCaps({ contextWindow: 128_000 }),
    },
    auth: KEY,
    good: ollama(SUMMARY, false) + ollama("", true),
    cut: ollama(SUMMARY, false),
  },
  "cursor bidi": cursorRow,
  "cursor legacy": { ...cursorRow, env: { MA_CURSOR_BIDI: "0" } },
  anthropic: { ...anthropicRow, cut: ANTHROPIC_CUT, cutNotSaved: true },
  // All but `message_stop`: the reply is complete.
  "anthropic, no message_stop": { ...anthropicRow, cut: ANTHROPIC_NO_STOP },
}

/** The end of a reply whose connection breaks after the text before it. */
const RESET = "<reset>"
/** The end of a reply whose server keeps the socket open and sends nothing more. */
const SILENCE = "<silence>"
function silenceAfter(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(text)) })
}
function resetAfter(text: string): ReadableStream<Uint8Array> {
  let sent = false
  return new ReadableStream({
    pull(controller) {
      if (sent) controller.error(Object.assign(new Error("reset"), { code: "ECONNRESET" }))
      else controller.enqueue(new TextEncoder().encode(text))
      sent = true
    },
  })
}

/** A network that gives `reply()` to each model request, and counts them. */
function fakeNetwork(name: string, reply: () => Reply) {
  const count = { paid: 0 }
  const body = (text: string, type: string) =>
    new NetworkResponse({
      status: 200,
      headers: { "content-type": type },
      transport: { id: "fake" },
      body: text.endsWith(SILENCE)
        ? silenceAfter(text.slice(0, -SILENCE.length))
        : text.endsWith(RESET)
          ? resetAfter(text.slice(0, -RESET.length))
          : new Blob([text]).stream(),
    })
  const cursor = new FakeCursorServer(() => [{ frames: reply() as Uint8Array[], close: true }])
  const request = async (req: { method?: string; label?: string; url?: string }) => {
    if (name.startsWith("cursor")) {
      if (req.label !== "cursor-agent-run") return body("{}", "application/json")
      count.paid++
      const res = await cursor.client.request(req as never)
      return Object.assign(
        new NetworkResponse({
          status: res.status,
          headers: res.headers,
          body: res.body,
          transport: { id: "fake", protocol: "h2" },
        } as never),
        { writeRequestBody: res.writeRequestBody, endRequestBody: res.endRequestBody },
      )
    }
    if (req.url?.includes("loadCodeAssist")) {
      return body('{"cloudaicompanionProject":"p"}', "application/json")
    }
    if (req.method !== "POST" || req.url?.includes(":fetch")) return body("{}", "application/json")
    count.paid++
    return body(reply() as string, name === "ollama" ? "application/x-ndjson" : "text/event-stream")
  }
  return { count, client: new NetworkClient({ primary: { id: "fake", request } as never }) }
}

type Strategy = keyof typeof EACH_WAIT

/** Two days of summary jobs with one reply: the paid requests of each day. */
async function twoDays(
  name: string,
  strategy: Strategy,
  kind: "good" | "cut",
  other?: Reply,
  ticks = TICKS,
) {
  const row = ROWS[name]!
  const ids = { modelId: `m-${name}`, providerId: `cost-${name}` }
  delete process.env.MA_CURSOR_BIDI
  Object.assign(process.env, row.env)
  resetSummaryJobState()

  const cwd = mkdtempSync(join(home, "proj-"))
  const memoryPath = projectMemoryPath(cwd)
  const summaryPath = summaryPathFor(memoryPath)
  mkdirSync(dirname(memoryPath), { recursive: true })
  const bullets = Array.from({ length: 100 }, (_, i) =>
    formatBullet({ id: `a${i}-0001`, ts: null, sid: null, body: `${"word ".repeat(40)}${i}` }),
  )
  writeFileSync(memoryPath, `${bullets.join("\n")}\n`)
  writeFileSync(summaryPath, "old summary")

  let reply = row.good
  const { count, client } = fakeNetwork(name, () => reply)
  const auth = { type: "provider", auth: row.auth } as never
  const core = new AgentCore({
    auth,
    model: ids.modelId,
    providerId: ids.providerId,
    networkClient: client as never,
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
    eventSink: { emit: () => {} },
  })
  if (strategy === "cold-fork") {
    // One complete live turn gives the request that the fork sends again.
    const live = core.run("hello")
    while (!(await live.next()).done);
  }
  const fork = core.liveForkPort()
  reply = other ?? row[kind]
  count.paid = 0

  const side = createLlmSideRequest({
    attemptFn: (opts) => canonicalAttemptFn({ ...opts, networkClient: client }),
    resolveAuth: async () => auth,
    sessionProviderId: () => ids.providerId,
  })
  const host = {
    llm: { request: side },
    llmFork: {
      available: () => fork.available(),
      // A reply with no usage counts as a prefix of 0 tokens, which the core refuses.
      forkLive: (req: LlmForkRequest) => fork.forkLive({ ...req, minPrefixTokens: 0 }),
    },
    models: { utilityFor: () => ids, findForProvider: () => ({ id: ids.modelId, ...ids }) },
  } as unknown as PluginHost
  const cfg = structuredClone(DEFAULT_MEMORY_CONFIG.summary)
  cfg.strategy = strategy

  const perDay: number[] = []
  for (const day of [28, 29]) {
    count.paid = 0
    for (const tick of ticks) {
      if (!renderSummaryFromDisk({ memoryPath, summaryPath, cfg }).dirty) continue
      clearDeltaSessions()
      resetStreamDeltaAccumulator()
      await runSummaryJob({
        scope: "project",
        memoryPath,
        cwd,
        sid: "s",
        cfg,
        env: {},
        host,
        providerId: ids.providerId,
        log: { warn: () => {} },
        render: (file) => file,
        now: () => new Date(2026, 11, day, 6).getTime() + tick,
      })
    }
    perDay.push(count.paid)
  }
  const saved = !readFileSync(summaryPath, "utf-8").startsWith("old summary")
  return { paid: perDay, saved }
}

// The Cursor adapter reads its config and its models with the global fetch.
useOfflineFetch()

const savedEnv = { ...process.env }
let home: string

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "summary-cost-"))
  Object.assign(process.env, {
    HOME: home,
    MINIMAL_AGENT_HOME: join(home, ".minimal-agent"),
    MINIMAL_AGENT_ENDPOINT: "http://generic.invalid/v1/chat/completions",
    MA_CURSOR_CARRY_DIR: "",
    MA_CURSOR_BIDI_HEARTBEAT_MS: "0",
  })
  const codecs = [openAIChatCompletionsCodec, openAIChatDeltaCodec]
  bootstrapGenericEndpoint({
    models: registry.models,
    providers: registry.providers,
    surfaceCodecs: {
      register() {},
      find: (id: string) => codecs[id === DELTA_SURFACE_ID ? 1 : 0],
      list: () => codecs,
    },
  } as never)
  const pricing = { inputUSD: 0.1, outputUSD: 0.1 }
  for (const [name, { adapter, model }] of Object.entries(ROWS)) {
    const providerId = `cost-${name}`
    registerProvider({ ...adapter, id: providerId } as never)
    registerModel({ ...model, id: `m-${name}`, providerId, pricing } as never)
  }
})

afterAll(() => {
  resetSummaryJobState()
  resetStreamDeltaAccumulator()
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key]
  Object.assign(process.env, savedEnv)
  rmSync(home, { recursive: true, force: true })
})

for (const strategy of ["side-call", "cold-fork"] as const) {
  describe(`${strategy}: paid requests on two days`, () => {
    for (const [name, row] of Object.entries(ROWS)) {
      const nothingSent = strategy === "cold-fork" && row.noFork
      const once = nothingSent ? { paid: [0, 0], saved: false } : { paid: [1, 0], saved: true }

      it(`${name}: a good end`, async () => {
        expect(await twoDays(name, strategy, "good")).toEqual(once)
      })

      it(`${name}: a cut after the text`, async () => {
        const again = EACH_WAIT[strategy]
        expect(await twoDays(name, strategy, "cut")).toEqual(
          row.cutNotSaved ? { paid: [again, again], saved: false } : once,
        )
      })
    }
  })
}

const chatError = (error: object) => sse({ error: { message: "boom", ...error } })
const chatFinish = (reason: string) => `${CHAT_CUT}${chat({}, reason)}data: [DONE]\n\n`
const chatCall = (args: string) =>
  chat({
    tool_calls: [{ index: 0, id: "t", type: "function", function: { name: "x", arguments: args } }],
  })
const SERVER_ERROR = CHAT_CUT + chatError({ type: "server_error" })
const responsesCall = { item_id: "fc", output_index: 1 }
const RESPONSES_HALF_CALL =
  RESPONSES_CUT +
  event({
    type: "response.output_item.added",
    output_index: 1,
    item: { id: "fc", type: "function_call", call_id: "t", name: "x", arguments: "" },
  }) +
  event({ type: "response.function_call_arguments.delta", ...responsesCall, delta: '{"a":1}' })
const RESPONSES_CALL =
  RESPONSES_HALF_CALL +
  event({ type: "response.function_call_arguments.done", ...responsesCall, arguments: '{"a":1}' }) +
  event({
    type: "response.output_item.done",
    output_index: 1,
    item: { id: "fc", type: "function_call", call_id: "t", name: "x", arguments: '{"a":1}' },
  })
const responsesEnd = (status: string, more: object) =>
  RESPONSES_CUT + event({ type: `response.${status}`, response: { id: "r", status, ...more } })
const ANTHROPIC_CALL =
  ANTHROPIC_CUT +
  event({ type: "content_block_stop", index: 0 }) +
  event({
    type: "content_block_start",
    index: 1,
    content_block: { type: "tool_use", id: "t", name: "x", input: {} },
  }) +
  event({ type: "content_block_stop", index: 1 })
const anthropicEnd = (reason: string) =>
  event({ type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: 7 } })
const ANTHROPIC_CLOSED = ANTHROPIC_CUT + event({ type: "content_block_stop", index: 0 })
const ANTHROPIC_STOP = event({ type: "message_stop" })
const OLLAMA_CALL = `${ollama(SUMMARY, false)}${JSON.stringify({
  model: "m",
  message: {
    role: "assistant",
    content: "",
    tool_calls: [{ function: { name: "x", arguments: {} } }],
  },
  done: false,
})}\n`

/** What is saved: with each strategy, only with `cold-fork`, only with `side-call`, or nothing. */
type Saved = "both" | "fork" | "side" | "none"
/**
 * The other ends of a reply after its text. The result is the one of release 0.1.4, but
 * not for a Chat error frame. Core stops at the frame and cannot see if the connection
 * then broke, so the old summary always stays, and the job pays after each wait.
 */
const ENDS: Record<string, Record<string, [Reply, Saved]>> = {
  "openai chat": {
    "error frame server_error": [SERVER_ERROR, "none"],
    "error frame, then [DONE]": [`${SERVER_ERROR}data: [DONE]\n\n`, "none"],
    "error frame, then a lost connection": [SERVER_ERROR + RESET, "none"],
    "error frame 429": [CHAT_CUT + chatError({ code: 429 }), "none"],
    "error frame, then finish content_filter": [SERVER_ERROR + chat({}, "content_filter"), "none"],
    "a call, error frame, finish tool_calls": [
      CHAT_CUT + chatCall('{"a":1}') + chatError({ type: "server_error" }) + chat({}, "tool_calls"),
      "none",
    ],
    "error frame billing": [CHAT_CUT + chatError({ code: "insufficient_quota" }), "none"],
    "error frame context_length_exceeded": [
      CHAT_CUT + chatError({ code: "context_length_exceeded" }),
      "none",
    ],
    "error frame of a new code": [CHAT_CUT + chatError({ code: "a_new_code" }), "none"],
    "error that is a string": [CHAT_CUT + sse({ error: "boom" }), "none"],
    "error frame, then text": [SERVER_ERROR + CHAT_CUT, "none"],
    "a call, error frame": [
      CHAT_CUT + chatCall('{"a":1}') + chatError({ type: "server_error" }),
      "none",
    ],
    "lost frame, finish tool_calls": [
      `${CHAT_CUT}data: {"id":"c","cho\n\n${chatFinish("tool_calls").slice(CHAT_CUT.length)}`,
      "both",
    ],
    "error frame auth": [CHAT_CUT + chatError({ code: 401 }), "none"],
    "error frame with no text": [chatError({ type: "server_error" }), "none"],
    "half a call, error frame": [
      CHAT_CUT + chatCall('{"a":') + chatError({ type: "server_error" }),
      "none",
    ],
    "finish error": [chatFinish("error"), "fork"],
    "finish network_error": [chatFinish("network_error"), "fork"],
    "finish error, error frame": [
      CHAT_CUT + chat({}, "error") + chatError({ type: "server_error" }),
      "fork",
    ],
    "finish error and error in one frame": [
      CHAT_CUT +
        sse({
          error: { message: "boom", code: 502 },
          choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }],
        }),
      "fork",
    ],
    "a call, then finish error": [CHAT_CUT + chatCall('{"a":1}') + chat({}, "error"), "none"],
    "finish of a new reason": [chatFinish("new_reason"), "fork"],
    "finish content_filter": [chatFinish("content_filter"), "fork"],
    "finish tool_calls, no call": [chatFinish("tool_calls"), "fork"],
    "finish length": [chatFinish("length"), "both"],
    "good end, error frame": [
      CHAT_CUT + chat({}, "stop") + chatError({ type: "server_error" }),
      "both",
    ],
    "only [DONE]": [`${CHAT_CUT}data: [DONE]\n\n`, "both"],
    "a call, then a cut": [CHAT_CUT + chatCall('{"a":1}'), "both"],
    "half a call, then a cut": [CHAT_CUT + chatCall('{"a":'), "both"],
    "a refusal, then a cut": [chat({ refusal: SUMMARY }), "both"],
    "only reasoning": [chat({ reasoning_content: SUMMARY }), "none"],
    "connection reset": [CHAT_CUT + RESET, "none"],
    "empty body": ["", "none"],
  },
  "generic chat": {
    "error frame server_error": [SERVER_ERROR, "none"],
    "error frame, then a lost connection": [SERVER_ERROR + RESET, "none"],
    "finish error": [chatFinish("error"), "fork"],
  },
  "generic chat-delta": {
    "error frame server_error": [SERVER_ERROR, "none"],
    "error frame 429": [CHAT_CUT + chatError({ code: 429 }), "none"],
    "finish error": [chatFinish("error"), "fork"],
    "finish network_error": [chatFinish("network_error"), "fork"],
    "finish tool_calls, no call": [chatFinish("tool_calls"), "fork"],
    "only [DONE]": [`${CHAT_CUT}data: [DONE]\n\n`, "both"],
  },
  "openai-responses": {
    "error event": [
      RESPONSES_CUT + event({ type: "error", code: "server_error", message: "boom" }),
      "none",
    ],
    failed: [responsesEnd("failed", { error: { code: "server_error", message: "boom" } }), "none"],
    incomplete: [responsesEnd("incomplete", { incomplete_details: { reason: "new" } }), "fork"],
    "a call, then a cut": [RESPONSES_CALL, "none"],
    "half a call, then a cut": [RESPONSES_HALF_CALL, "both"],
    "connection reset": [RESPONSES_CUT + RESET, "none"],
  },
  anthropic: {
    // With no message_stop: the same result as the complete reply with this stop reason.
    "max_tokens, complete": [
      ANTHROPIC_CLOSED + anthropicEnd("max_tokens") + ANTHROPIC_STOP,
      "both",
    ],
    "max_tokens, no message_stop": [ANTHROPIC_CLOSED + anthropicEnd("max_tokens"), "both"],
    "max_tokens, open block": [ANTHROPIC_CUT + anthropicEnd("max_tokens"), "both"],
    "refusal, complete": [ANTHROPIC_CLOSED + anthropicEnd("refusal") + ANTHROPIC_STOP, "fork"],
    "refusal, no message_stop": [ANTHROPIC_CLOSED + anthropicEnd("refusal"), "fork"],
    "refusal, open block": [ANTHROPIC_CUT + anthropicEnd("refusal"), "fork"],
    "new reason, complete": [
      ANTHROPIC_CLOSED + anthropicEnd("new_reason") + ANTHROPIC_STOP,
      "fork",
    ],
    "new reason, no message_stop": [ANTHROPIC_CLOSED + anthropicEnd("new_reason"), "fork"],
    // A cut: the last block has no end, and the stop reason does not explain it.
    "end_turn, open block": [ANTHROPIC_CUT + anthropicEnd("end_turn"), "none"],
    "error event": [
      ANTHROPIC_CUT +
        event({ type: "error", error: { type: "overloaded_error", message: "boom" } }),
      "none",
    ],
    "a call, then a cut": [ANTHROPIC_CALL, "none"],
    "connection reset": [ANTHROPIC_CUT + RESET, "none"],
  },
  antigravity: {
    "error frame": [gemini(SUMMARY) + sse({ error: { code: 503, message: "boom" } }), "none"],
    "a call, then a cut": [
      gemini(SUMMARY) +
        sse({
          response: {
            candidates: [{ content: { parts: [{ functionCall: { name: "x", args: {} } }] } }],
          },
        }),
      "none",
    ],
    "connection reset": [gemini(SUMMARY) + RESET, "none"],
  },
  ollama: {
    "a new done_reason": [
      ollama(SUMMARY, false) + ollama("", true).replace('"stop"', '"new_reason"'),
      "both",
    ],
    "a call, complete": [OLLAMA_CALL + ollama("", true), "none"],
    "error line": [`${ollama(SUMMARY, false)}{"error":"boom"}\n`, "none"],
    "a call, then a cut": [OLLAMA_CALL, "side"],
    "connection reset": [ollama(SUMMARY, false) + RESET, "none"],
  },
  "cursor bidi": {
    "error frame": [[cursorText(SUMMARY), endStreamError("unavailable")], "none"],
  },
}

for (const strategy of ["side-call", "cold-fork"] as const) {
  describe(`${strategy}: paid requests on two days, other ends`, () => {
    for (const [name, ends] of Object.entries(ENDS)) {
      if (strategy === "cold-fork" && ROWS[name]!.noFork) continue
      for (const [end, [reply, savedBy]] of Object.entries(ends)) {
        it(`${name}: ${end}`, async () => {
          const saved =
            savedBy === "both" || savedBy === (strategy === "side-call" ? "side" : "fork")
          const again = EACH_WAIT[strategy]
          expect(await twoDays(name, strategy, "cut", reply)).toEqual(
            saved ? { paid: [1, 0], saved } : { paid: [again, again], saved },
          )
        })
      }
    }
  })
}

describe("an error frame, and then the server keeps the socket open", () => {
  for (const strategy of ["side-call", "cold-fork"] as const) {
    it(`${strategy}: the old summary stays`, async () => {
      const r = await twoDays("openai chat", strategy, "cut", SERVER_ERROR + SILENCE, [0])
      expect(r).toEqual({ paid: [1, 1], saved: false })
    })
  }
})
