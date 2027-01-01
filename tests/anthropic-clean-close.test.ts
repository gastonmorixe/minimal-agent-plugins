/**
 * An Anthropic reply whose body closes cleanly with no `message_stop`. The
 * bytes go through the SSE parser, the translator, the stream watchdog, the
 * assembler and the agent loop. The clock is fake, so no retry waits. The last
 * part is for each provider wire: an abort of the user is never a cut.
 *
 * @module tests/anthropic-clean-close.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import {
  type AnthropicStreamEvent,
  translateAnthropicStream,
} from "@minimal-agent/core/plugin-api/llm/anthropic-stream"
import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import {
  type OpenAIChatChunk,
  translateOpenAIChatStream,
} from "@minimal-agent/core/plugin-api/llm/openai-chat"
import {
  anthropicReplyComplete,
  chatReplyComplete,
  parseSse,
  responsesReplyComplete,
} from "@minimal-agent/core/plugin-api/utils/sse-parser"
import { AgentCore } from "@minimal-agent/core/sdk/agent-core"

import {
  type OpenAIResponsesEvent,
  translateOpenAIResponsesStream,
} from "../ma-llm-openai-plugin/responses/response-stream.ts"
import { assembleStreamedResponse } from "../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"
import { resetStreamDeltaAccumulator } from "../node_modules/@minimal-agent/core/src/llm/transport/stream-delta.ts"
import { withStreamWatchdog } from "../node_modules/@minimal-agent/core/src/llm/transport/watchdog.ts"
import type { AgentEvent } from "../node_modules/@minimal-agent/core/src/sdk/events.ts"
import { deriveStopCause } from "../node_modules/@minimal-agent/core/src/sdk/wire-events.ts"
import {
  WRAP_UP_MAX_ATTEMPTS,
  WRAP_UP_REASON,
} from "../node_modules/@minimal-agent/core/src/sdk/wrap-up.ts"

import { CHAT_REPLY, frame, MESSAGES_REPLY, RESPONSES_REPLY } from "./support/open-reply.ts"

afterEach(() => resetStreamDeltaAccumulator())

type SendFn = NonNullable<ConstructorParameters<typeof AgentCore>[0]["sendFn"]>

const START = frame({ type: "message_start", message: { id: "m", model: "m" } })
const text = (value: string): string =>
  frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
  frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: value } })
const THINKING =
  frame({ type: "content_block_start", index: 0, content_block: { type: "thinking" } }) +
  frame({
    type: "content_block_delta",
    index: 0,
    delta: { type: "thinking_delta", thinking: "plan" },
  })
const call = (id: string): string =>
  frame({
    type: "content_block_start",
    index: 1,
    content_block: { type: "tool_use", id, name: "Probe", input: {} },
  }) +
  frame({
    type: "content_block_delta",
    index: 1,
    delta: { type: "input_json_delta", partial_json: '{"n":1}' },
  }) +
  frame({ type: "content_block_stop", index: 1 })
const end = (reason: string): string =>
  frame({ type: "message_delta", delta: { stop_reason: reason } }) + frame({ type: "message_stop" })

const EMPTY_CUT = START
const textCut = (value: string): string => START + text(value)
const good = (value: string): string =>
  START + text(value) + frame({ type: "content_block_stop", index: 0 }) + end("end_turn")
const toolRound = (id: string): string => START + call(id) + end("tool_use")

/** How a body ends. */
type End = "close" | "reset"

/** `sse`, then a clean close. With `onAbort`, the body ends so when `signal` aborts. */
function body(
  sse: string,
  onAbort: End | undefined,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sse))
      if (onAbort === undefined) return controller.close()
      const finish = () =>
        onAbort === "close"
          ? controller.close()
          : controller.error(
              Object.assign(new Error("reset"), { streamErrorType: "network_error" }),
            )
      signal.addEventListener("abort", finish, { once: true })
    },
  })
}

type Translate = (
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
) => AsyncIterable<CanonicalEvent>

const anthropic: Translate = (bytes, signal) =>
  translateAnthropicStream(
    parseSse<AnthropicStreamEvent>(bytes, { signal, stopAfter: anthropicReplyComplete }),
  )

/** The same, and the translator knows about a lost frame, as in the adapters. */
const anthropicWithLoss: Translate = (bytes, signal) => {
  let lost = false
  return translateAnthropicStream(
    parseSse<AnthropicStreamEvent>(bytes, {
      signal,
      stopAfter: anthropicReplyComplete,
      onMalformed: (malformed) => {
        if (!malformed.afterStop) lost = true
      },
    }),
    { frameLost: () => lost },
  )
}

interface RunOptions {
  /** The wire of the provider. Default: Anthropic. */
  translate?: Translate
  /** Abort the turn with this reason when a tool runs. */
  abortInTool?: unknown
  /** Hold the first reply open, abort the turn, then end the body like this. */
  abortInStream?: End
  /** Abort the turn in the first retry wait. */
  abortInWait?: boolean
  /** Abort the turn at the first notice. */
  abortAtNotice?: boolean
  /** After the turn, do what the CLI does after an abort, then run this prompt. */
  next?: string
}

/** Run one turn. The last reply repeats, up to a limit that no test may reach. */
async function run(replies: string[], opts: RunOptions = {}) {
  const requests: string[] = []
  const events: AgentEvent[] = []
  const sleeps: number[] = []
  const user = new AbortController()
  let toolRuns = 0
  let now = 1_000_000
  const sendFn: SendFn = async function* (send) {
    const reply = replies[Math.min(requests.length, replies.length - 1)] ?? ""
    requests.push(JSON.stringify(send.messages))
    if (requests.length > 20) throw new Error("no limit")
    const onAbort = requests.length === 1 ? opts.abortInStream : undefined
    if (onAbort) setTimeout(() => user.abort(), 20)
    const stream = withStreamWatchdog(
      (signal) => (opts.translate ?? anthropic)(body(reply, onAbort, signal), signal),
      send.signal ? { signal: send.signal } : {},
    )
    return yield* assembleStreamedResponse(stream)
  }
  const core = new AgentCore({
    auth: { type: "api-key", token: "test-token" },
    model: "test-model",
    systemPrompt: "",
    maxTokens: 4096,
    syntheticTextResolver: { resolve: (kind) => `text of ${kind}` },
    toolRegistry: { list: () => [] },
    toolExecutor: {
      execute: async () => {
        toolRuns++
        if (opts.abortInTool !== undefined) user.abort(opts.abortInTool)
        return { content: "ok", isError: false }
      },
    },
    eventSink: {
      emit: (event) => {
        events.push(event)
        if (opts.abortAtNotice && event.type === "notice") user.abort()
      },
    },
    sendFn,
    retry: {
      clock: {
        now: () => now,
        sleep: async (ms: number) => {
          sleeps.push(ms)
          now += ms
          if (!opts.abortInWait || user.signal.aborted) return
          user.abort()
          throw user.signal.reason
        },
      },
      random: () => 0,
    },
  })
  const shown: string[] = []
  let outcome: string | undefined
  let error: unknown
  try {
    const gen = core.run("go", { signal: user.signal, emitDeltas: true })
    let step = await gen.next()
    while (!step.done) {
      shown.push(step.value)
      step = await gen.next()
    }
    outcome = step.value.outcome
  } catch (err) {
    error = err
  }
  if (opts.next !== undefined) {
    core.notePreviousTurnAborted()
    core.rollbackPendingTurn()
    const gen = core.run(opts.next)
    let step = await gen.next()
    while (!step.done) step = await gen.next()
    outcome = step.value.outcome
  }
  const notices = events.flatMap((e) => (e.type === "notice" ? [e.notice] : []))
  const finished = events.filter((e) => e.type === "run_finished")
  const history = core
    .history()
    .flatMap((m) => (typeof m.content === "string" ? [] : m.content))
    .flatMap((b) => (b.type === "text" ? [b.text] : []))
  const messages = core.history()
  return {
    outcome,
    error,
    requests,
    events,
    notices,
    finished,
    sleeps,
    toolRuns,
    shown,
    history,
    messages,
  }
}

describe("an Anthropic stream that closes with no message_stop", () => {
  it("(b) the same cut text two times: 2 requests, then truncated", async () => {
    const r = await run([textCut("Blocked")])
    expect(r.error).toBeUndefined()
    expect(r.requests).toHaveLength(2)
    expect(r.outcome).toBe("truncated")
    expect(r.finished).toEqual([{ type: "run_finished", outcome: "truncated" }])
    expect(r.notices).toEqual([
      { kind: "stream_interrupted_continuing", severity: "warn", attempt: 1, cap: 1 },
      { kind: "stream_interrupted_capped", severity: "warn", cap: 1 },
    ])
    expect(r.events.some((e) => e.type === "turn_completed" || e.type === "error")).toBe(false)
    expect(deriveStopCause({ outcome: "truncated", lastNotice: r.notices.at(-1) })).toEqual({
      kind: "truncated",
      reason: "interrupted_text",
    })
  })

  for (const [name, cut] of [
    ["(c) an empty cut", EMPTY_CUT],
    ["a cut in thinking", START + THINKING],
  ] as const) {
    it(`${name}: the same request goes again, with a wait, then completed`, async () => {
      const r = await run([cut, cut, good("done")])
      expect(r.outcome).toBe("completed")
      expect(r.requests).toHaveLength(3)
      expect(new Set(r.requests).size).toBe(1)
      expect(r.sleeps).toHaveLength(2)
      const waits = r.events.filter((e) => e.type === "status")
      const retrying = { phase: "retrying", cause: "stream_closed_without_terminal" }
      expect(waits).toMatchObject([
        { ...retrying, attempt: 2 },
        { ...retrying, attempt: 3 },
      ])
      expect(r.history.filter((t) => t === "done")).toHaveLength(1)
    })
  }

  it("(d) a complete call, then a cut: the tool runs one time", async () => {
    const r = await run([START + call("call_1"), good("done")])
    expect(r.outcome).toBe("completed")
    expect(r.toolRuns).toBe(1)
    expect(r.requests).toHaveLength(2)
    expect(r.requests[1]?.match(/"type":"tool_use"/g)).toHaveLength(1)
    expect(r.requests[1]?.match(/"type":"tool_result"/g)).toHaveLength(1)
    expect(r.notices).toEqual([
      { kind: "stream_interrupted_salvaged", severity: "warn", completedToolCalls: 1 },
    ])
  })

  it("(e, h) text, a cut, then the rest: each part is one time in history and on screen", async () => {
    const r = await run([textCut("part one"), good("part two")])
    expect(r.outcome).toBe("completed")
    expect(r.history).toEqual(["go", "part one", "text of continue.stream_interrupted", "part two"])
    expect(r.shown).toEqual(["part one", "part two"])
    // The text stays, so there is no `retry-boundary` that drops it.
    expect(r.events.some((e) => e.type === "retry-boundary" || e.type === "error")).toBe(false)
    expect(r.notices).toEqual([
      { kind: "stream_interrupted_continuing", severity: "warn", attempt: 1, cap: 1 },
    ])
  })

  it("(f) a tool round between two cuts sets the count to 0", async () => {
    const r = await run([textCut("one"), toolRound("call_1"), textCut("two"), good("done")])
    expect(r.outcome).toBe("completed")
    expect(r.requests).toHaveLength(4)
    expect(r.toolRuns).toBe(1)
  })

  it("the final request of a wrap-up has a limit when each reply is an empty cut", async () => {
    const r = await run([toolRound("call_1"), EMPTY_CUT], { abortInTool: WRAP_UP_REASON })
    expect(r.outcome).toBe("truncated")
    expect(r.requests).toHaveLength(1 + WRAP_UP_MAX_ATTEMPTS)
  })
})

describe("an Anthropic stream that closes in the middle of a frame", () => {
  const translate = anthropicWithLoss
  const OPEN_CALL = frame({
    type: "content_block_start",
    index: 2,
    content_block: { type: "tool_use", id: "call_cut", name: "Probe", input: {} },
  })
  const HALF = 'data: {"type":"content_block_delta","index":2,"delta":{"type":"input_js'

  it("in a tool call: the request goes again, and the cut call never runs", async () => {
    const r = await run([START + OPEN_CALL + HALF, good("done")], { translate })
    expect(r.error).toBeUndefined()
    expect(r.outcome).toBe("completed")
    expect(r.requests).toHaveLength(2)
    expect(r.toolRuns).toBe(0)
  })

  it("after text: the text stays, the turn continues, and the cut call never runs", async () => {
    const r = await run([textCut("part one") + OPEN_CALL + HALF, good("part two")], { translate })
    expect(r.outcome).toBe("completed")
    expect(r.requests).toHaveLength(2)
    expect(r.toolRuns).toBe(0)
    expect(r.requests[1]).not.toContain("tool_use")
    expect(r.history).toEqual(["go", "part one", "text of continue.stream_interrupted", "part two"])
  })

  it("after a complete call: that call runs one time, in the new reply", async () => {
    const cut = START + call("call_1") + OPEN_CALL + HALF
    const r = await run([cut, toolRound("call_1"), good("done")], { translate })
    expect(r.outcome).toBe("completed")
    expect(r.requests).toHaveLength(3)
    expect(r.requests[1]).toBe(r.requests[0])
    expect(r.toolRuns).toBe(1)
  })

  it("each time: 3 retries, then waiting", async () => {
    const r = await run([START + OPEN_CALL + HALF], { translate })
    expect(r.outcome).toBe("waiting")
    expect(r.requests).toHaveLength(4)
    expect(r.toolRuns).toBe(0)
  })
})

describe("an Anthropic stream that closes after the stop reason, with no message_stop", () => {
  const translate = anthropicWithLoss
  const stopReason = (reason: string): string =>
    frame({ type: "message_delta", delta: { stop_reason: reason } })
  const ANSWER =
    textCut("answer") + frame({ type: "content_block_stop", index: 0 }) + stopReason("end_turn")
  const TOOL = START + call("call_1") + stopReason("tool_use")
  const HALF = 'data: {"type":"message_st'

  it("a full answer is complete after one request", async () => {
    const r = await run([ANSWER], { translate })
    expect(r.error).toBeUndefined()
    expect(r.outcome).toBe("completed")
    expect(r.requests).toHaveLength(1)
    expect(r.history).toEqual(["go", "answer"])
    expect(r.notices).toEqual([])
  })

  it("a complete tool call runs one time", async () => {
    const r = await run([TOOL, good("done")], { translate })
    expect(r.outcome).toBe("completed")
    expect(r.requests).toHaveLength(2)
    expect(r.toolRuns).toBe(1)
    expect(r.notices).toEqual([])
  })

  it("a message_delta with no stop_reason field is a cut: the text stays, the turn continues", async () => {
    const closed = textCut("part one") + frame({ type: "content_block_stop", index: 0 })
    const cut = closed + frame({ type: "message_delta", delta: {} })
    const r = await run([cut, good("part two")], { translate })
    expect(r.outcome).toBe("completed")
    expect(r.requests).toHaveLength(2)
    expect(r.history).toEqual(["go", "part one", "text of continue.stream_interrupted", "part two"])
  })

  it("a half frame after an answer is a cut: the text stays and the turn continues", async () => {
    const r = await run([ANSWER + HALF, good("more")], { translate })
    expect(r.outcome).toBe("completed")
    expect(r.requests).toHaveLength(2)
    expect(r.history).toEqual(["go", "answer", "text of continue.stream_interrupted", "more"])
  })

  it("a half frame after a tool call is a cut: only the call of the new reply runs", async () => {
    const r = await run([TOOL + HALF, toolRound("call_1"), good("done")], { translate })
    expect(r.outcome).toBe("completed")
    expect(r.requests).toHaveLength(3)
    expect(r.toolRuns).toBe(1)
  })

  for (const [name, sse] of [
    ["an answer", ANSWER],
    ["a tool call", TOOL],
  ] as const) {
    for (const abortInStream of ["close", "reset"] as const) {
      it(`an abort of the user after ${name}, ${abortInStream}: the turn is aborted`, async () => {
        const r = await run([sse, good("done")], { translate, abortInStream })
        expect(r.error).toMatchObject({ name: "AbortError" })
        expect(r.finished).toEqual([{ type: "run_finished", outcome: "aborted" }])
        expect(r.requests).toHaveLength(1)
        expect(r.toolRuns).toBe(0)
        expect(r.history).not.toContain("answer")
        // Only the prompt: no message of the aborted reply, also no tool call.
        expect(r.messages).toMatchObject([
          { role: "user", content: [{ type: "text", text: "go" }] },
        ])
      })
    }
  }
})

/** One wire: the frames of a part of a reply, and a complete reply with the text "hi". */
interface Wire {
  translate: Translate
  start: string
  text: string
  call: string
  complete: string
}

const RESPONSES_CALL = { type: "function_call", id: "fc_1", call_id: "call_1", name: "Probe" }
const chat = (delta: object): string =>
  frame({ id: "c", choices: [{ index: 0, delta, finish_reason: null }] })

const WIRES: Record<string, Wire> = {
  Anthropic: {
    translate: anthropic,
    start: START,
    text: text("part") + frame({ type: "content_block_stop", index: 0 }),
    call: call("call_1"),
    complete: MESSAGES_REPLY.join(""),
  },
  "OpenAI Responses": {
    translate: (bytes, signal) =>
      translateOpenAIResponsesStream(
        parseSse<OpenAIResponsesEvent>(bytes, { signal, stopAfter: responsesReplyComplete }),
      ),
    start: RESPONSES_REPLY.slice(0, 1).join(""),
    text: RESPONSES_REPLY.slice(1, 5).join(""),
    call:
      frame({ type: "response.output_item.added", output_index: 1, item: RESPONSES_CALL }) +
      frame({
        type: "response.function_call_arguments.done",
        item_id: "fc_1",
        output_index: 1,
        arguments: '{"n":1}',
      }) +
      frame({
        type: "response.output_item.done",
        output_index: 1,
        item: { ...RESPONSES_CALL, arguments: '{"n":1}' },
      }),
    complete: RESPONSES_REPLY.join(""),
  },
  "OpenAI Chat": {
    translate: (bytes, signal) =>
      translateOpenAIChatStream(
        parseSse<OpenAIChatChunk>(bytes, { signal, stopAfter: chatReplyComplete }),
      ),
    start: chat({ role: "assistant" }),
    text: chat({ content: "part" }),
    call: chat({
      tool_calls: [
        { index: 0, id: "call_1", type: "function", function: { name: "Probe", arguments: "{}" } },
      ],
    }),
    complete: CHAT_REPLY.join(""),
  },
}

describe("a user abort is an abort, never a cut", () => {
  /** The request when the user sends the same prompt again: nothing of the aborted turn. */
  const SENT_AGAIN = [
    {
      role: "user",
      content: [
        { type: "text", text: "text of runtime.turn_aborted" },
        { type: "text", text: "go" },
      ],
    },
  ]

  for (const [provider, wire] of Object.entries(WIRES)) {
    for (const [name, sse] of [
      ["before the first text", wire.start],
      ["after partial text", wire.start + wire.text],
      ["after a complete tool call", wire.start + wire.text + wire.call],
    ] as const) {
      for (const abortInStream of ["close", "reset"] as const) {
        it(`${provider}, ${name}, ${abortInStream}: the next request has the prompt one time`, async () => {
          const { translate } = wire
          const r = await run([sse, wire.complete], { translate, abortInStream, next: "go" })
          expect(r.error).toMatchObject({ name: "AbortError" })
          expect(r.finished[0]).toEqual({ type: "run_finished", outcome: "aborted" })
          expect(r.outcome).toBe("completed")
          expect([r.toolRuns, r.sleeps, r.notices]).toEqual([0, [], []])
          expect(r.requests).toHaveLength(2)
          expect(JSON.parse(r.requests[1] ?? "")).toMatchObject(SENT_AGAIN)
        })
      }
    }
  }

  it("an empty cut, then an abort in the retry wait: no new request", async () => {
    const r = await run([EMPTY_CUT, good("done")], { abortInWait: true, next: "go" })
    expect(r.error).toMatchObject({ name: "AbortError" })
    expect(r.finished[0]).toEqual({ type: "run_finished", outcome: "aborted" })
    expect(r.sleeps).toHaveLength(1)
    // The second request is the prompt that the user sent again.
    expect(r.requests).toHaveLength(2)
    expect(JSON.parse(r.requests[1] ?? "")).toMatchObject(SENT_AGAIN)
  })

  it("a cut after text, then an abort before the continue request: no new request", async () => {
    const r = await run([textCut("part"), good("done")], { abortAtNotice: true })
    expect(r.error).toMatchObject({ name: "AbortError" })
    expect(r.finished).toEqual([{ type: "run_finished", outcome: "aborted" }])
    expect(r.requests).toHaveLength(1)
  })
})
