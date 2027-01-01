/**
 * LIVE e2e for the Responses WebSocket path against the real API, through the
 * adapter and the real core transport.
 *
 * NOT RUN BY DEFAULT. The `.e2e.ts` suffix keeps it out of a plain `bun test`.
 * To run it, from minimal-agent-plugins and with `OPENAI_API_KEY` set:
 *
 * ```sh
 * MA_E2E_LIVE=1 bun test ./ma-llm-openai-plugin/e2e/websocket.e2e.ts --timeout 240000
 * ```
 *
 * The `./` prefix is required: without it bun treats the name as a filter.
 *
 * 1. A tool loop on the WebSocket: 6 requests by default (`MA_E2E_PAGES` + 1).
 * 2. The socket closes, then one more turn.
 * 3. HTTP requests with the same visible input as the requests of case 1.
 *    Thus the difference of the input tokens is what only the server holds.
 *
 * SAFETY
 * - The key comes from the environment and is never printed.
 * - Cost: 13 model requests. The client refuses a request after number 16.
 *   `MA_E2E_PAGES` and `MA_E2E_MAX_REQUESTS` make a smaller run.
 * - When case 1 fails, the other cases send nothing.
 *
 * @module llm-openai/e2e/websocket.e2e
 */

import { afterAll, describe, expect, it } from "bun:test"

import { createDefaultNetworkClient } from "@minimal-agent/core/host/network"
import type { CanonicalUsage } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalBlock } from "@minimal-agent/core/plugin-api/llm/canonical-messages"
import type { NetworkClient } from "@minimal-agent/core/plugin-api/net/types"

import { openaiAdapter } from "../adapter.ts"
import type { CanonicalRequest } from "../lib/canonical-request.ts"
import { resolveModel } from "../openai.test-helpers.ts"
import { OPENAI_WEBSOCKET_ENV } from "../responses/ws-session.ts"

const KEY = process.env.OPENAI_API_KEY ?? ""
const LIVE = process.env.MA_E2E_LIVE === "1" && KEY !== ""
const MODEL_ID = process.env.MA_E2E_MODEL ?? "gpt-5.4-nano"
/** The env can only make the limit lower. An incorrect value gives 16. */
const MAX_MODEL_REQUESTS = Math.min(16, Number(process.env.MA_E2E_MAX_REQUESTS) || 16)
/** The loop has one request more than pages. A full run has 2 * PAGES + 3 requests. */
const PAGES = Number(process.env.MA_E2E_PAGES ?? 5)
if (!LIVE) console.log("[websocket.e2e] skip: set MA_E2E_LIVE=1 and OPENAI_API_KEY")

type Messages = CanonicalRequest["messages"]

/** One request, as printed in the table. */
interface Turn {
  turn: string
  plan: string
  /** The id of the socket, and if it was open already. For HTTP: the transport. */
  socket: string
  /** The socket is still open after {@link LATE_MS}, thus no late message came. */
  open: boolean
  /** Type of the first event of the reply. */
  firstEvent: string
  bytes: number
  firstEventMs: number
  totalMs: number
  input: number
  cached: number | "absent"
  output: number
  reasoning: number | "absent"
}

/** Wait after each reply. The transport closes a socket that gets a late message. */
const LATE_MS = 1000

const core = createDefaultNetworkClient()
let modelRequests = 0
let sentBytes = 0
let lastKey: string | undefined
/** The raw reply of the last request. */
let raw = ""
let lastSocket = ""
const decoder = new TextDecoder()
const handshakeHeaders = new Set<string>()
/** For each reply: items in `response.completed`, and `output_item.done` events. */
const listed: string[] = []

core.addObserver({
  onRequest: () => {
    raw = ""
  },
  onResponse: (_req, { transport }) => {
    lastSocket = transport.connectionId
      ? `${transport.connectionId.slice(0, 8)} ${transport.reused ? "reused" : "new"}`
      : transport.id
  },
})
core.addObserver({
  onResponse: (_req, res) => {
    if (res.transport.id === "ws" && !res.transport.reused) {
      for (const name of res.headers.keys()) handshakeHeaders.add(name)
    }
  },
  onChunk: (_req, chunk) => {
    raw += decoder.decode(chunk, { stream: true })
  },
})

const client: NetworkClient = {
  webSockets: core.webSockets,
  request: (input) => {
    if (++modelRequests > MAX_MODEL_REQUESTS) throw new Error("model request limit reached")
    sentBytes += Buffer.byteLength(input.body as string)
    lastKey = input.webSocket?.connectionKey ?? lastKey
    return core.request(input)
  },
}

/** Note the items of the reply, and give the type of its first event. */
function noteCompleted(): string {
  const events = raw
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)) as { type: string; response?: { output?: unknown[] } })
  const done = events.filter((event) => event.type === "response.output_item.done").length
  const last = events.find((event) => event.type === "response.completed")
  listed.push(`${last?.response?.output?.length ?? "none"}/${done}`)
  return events[0]?.type ?? "none"
}

/** Each mode has its own marker at the start, so the prompt caches stay apart. */
const nonce = { ws: crypto.randomUUID(), http: crypto.randomUUID() }
const WORD = `ZEPHYR-${1000 + (crypto.getRandomValues(new Uint16Array(1))[0]! % 9000)}`
const numbers = Array.from({ length: PAGES }, (_, i) => 11 * (i + 2) + i * i)

/** About 6 KB of text with one number in it. */
function page(n: number): string {
  const filler = Array.from(
    { length: 60 },
    (_, i) => `Line ${i} of page ${n}: nothing important, only text for the size of the page.`,
  )
  filler.splice(30, 0, `THE NUMBER OF PAGE ${n} IS ${numbers[n - 1]}.`)
  filler.push(
    n < PAGES
      ? `Page ${n} ends here. You are not done: call read_page with page ${n + 1} now.`
      : "This is the last page. Now submit the answer: the code word and the sum of all numbers.",
  )
  return filler.join("\n")
}

/** Send one request through the adapter. */
async function send(label: string, mode: "ws" | "http", messages: Messages) {
  process.env[OPENAI_WEBSOCKET_ENV] = mode === "ws" ? "1" : "0"
  const req: CanonicalRequest = {
    modelId: MODEL_ID,
    system: [
      {
        type: "text",
        text: `Run ${nonce[mode]}. You are a careful assistant. Call read_page for one page at a time, never two calls in one reply.`,
      },
    ],
    tools: [
      {
        name: "read_page",
        description: "Read one page of the text",
        inputSchema: {
          type: "object",
          properties: { page: { type: "integer" }, note: { type: "string" } },
          required: ["page"],
          additionalProperties: false,
        },
      },
      {
        name: "submit_answer",
        description: "Give the result to the user. Use it only when the work is complete.",
        inputSchema: {
          type: "object",
          properties: { answer: { type: "string" } },
          required: ["answer"],
          additionalProperties: false,
        },
      },
    ],
    // A small model can stop early with a text. One forced call in each reply
    // keeps the number of turns constant.
    toolChoice: { type: "any" },
    vendor: { openai: { parallelToolCalls: false } },
    messages: structuredClone(messages),
    effort: "medium",
    generation: { maxOutputTokens: 3000 },
  }
  const plans: string[] = []
  const debug = {
    header: () => {},
    headers: () => {},
    body: () => {},
    kv: (key: string, value: string) => {
      if (key === "transport") plans.push(value)
    },
  }
  const ctx = {
    auth: { kind: "api-key" as const, key: KEY },
    sessionId: `e2e-${nonce[mode]}`,
    networkClient: client,
    debug,
  }
  sentBytes = 0
  const start = performance.now()
  let first = 0
  let id: string | undefined
  let usage: CanonicalUsage = { inputTokens: 0, outputTokens: 0 }
  let text = ""
  const blocks: CanonicalBlock[] = []
  const calls = new Map<number, { input: Record<string, unknown> }>()
  try {
    for await (const event of openaiAdapter.run(req, resolveModel(MODEL_ID), ctx)) {
      first ||= performance.now() - start
      if (event.type === "message_start") id = event.messageId
      else if (event.type === "text_delta") text += event.text
      else if (event.type === "tool_use_start") {
        const block = { type: "tool_use" as const, id: event.id, name: event.name, input: {} }
        calls.set(event.index, block)
        blocks.push(block)
      } else if (event.type === "tool_use_stop") {
        calls.get(event.index)!.input = event.input as Record<string, unknown>
      } else if (event.type === "message_delta" && event.usage) usage = event.usage
      else if (event.type === "stream_error") throw event.cause
    }
  } catch (error) {
    // The original error can hold a part of the key, so it is not the cause here.
    // oxlint-disable-next-line eslint/preserve-caught-error
    throw new Error(
      String(error)
        .replace(/\bsk-[\w*.-]+/g, "[redacted]")
        .slice(0, 400),
    )
  }
  const totalMs = Math.round(performance.now() - start)
  const firstEvent = noteCompleted()
  const connectionId = lastKey && core.webSockets!.status(lastKey)?.connectionId
  await Bun.sleep(LATE_MS)
  const open =
    connectionId !== undefined && core.webSockets!.status(lastKey!)?.connectionId === connectionId
  if (text.trim()) blocks.unshift({ type: "text", text })
  const turn: Turn = {
    turn: label,
    plan: plans.join(", then ") || "http",
    socket: lastSocket,
    open,
    firstEvent,
    bytes: sentBytes,
    firstEventMs: Math.round(first),
    totalMs,
    input: usage.inputTokens + (usage.cacheReadTokens ?? 0),
    cached: usage.cacheReadTokens ?? "absent",
    output: usage.outputTokens,
    reasoning: usage.reasoningTokens ?? "absent",
  }
  const submitted = blocks.find(
    (block) => block.type === "tool_use" && block.name === "submit_answer",
  )
  const answer =
    submitted?.type === "tool_use" ? String((submitted.input as { answer: unknown }).answer) : ""
  const reply = { role: "assistant", content: blocks, providerMessageId: id } as Messages[number]
  return { turn, answer, blocks, reply }
}

describe.skipIf(!LIVE)("OpenAI Responses WebSocket live e2e", () => {
  const T = { timeout: 240_000 }
  const turns: Turn[] = []
  const history: Messages = []
  /** The history at each request of case 1. */
  const inputs: Messages[] = []
  let loopPassed = false

  afterAll(() => {
    console.log(`[websocket.e2e] model ${MODEL_ID}, model requests ${modelRequests}`)
    console.table(turns)
    for (const turn of turns) console.log(`[websocket.e2e] turn ${JSON.stringify(turn)}`)
    for (const mode of ["ws ", "http "]) {
      const loop = turns.filter((turn) => turn.turn.startsWith(mode))
      const sum = (key: "bytes" | "firstEventMs" | "input" | "cached" | "output" | "reasoning") =>
        loop.reduce((total, turn) => total + (Number(turn[key]) || 0), 0)
      console.log(
        `[websocket.e2e] ${mode}loop: requests=${loop.length} bytes=${sum("bytes")} firstEventMs=${sum("firstEventMs")} input=${sum("input")} cached=${sum("cached")} output=${sum("output")} reasoning=${sum("reasoning")}`,
      )
    }
    console.log(`[websocket.e2e] items in completed/done events: ${listed.join(" ")}`)
    console.log(`[websocket.e2e] handshake headers: ${[...handshakeHeaders].sort().join(" ")}`)
    return core.close()
  })

  it("1. a tool loop sends only the new items", T, async () => {
    history.push({
      role: "user",
      content: [
        {
          type: "text",
          text: `The code word is ${WORD}. Read pages 1 to ${PAGES} of the text in sequence. Each page has one number. Then submit the code word and the sum of all numbers.`,
        },
      ],
    })
    let last = ""
    for (let n = 1; n <= PAGES + 1; n++) {
      inputs.push(structuredClone(history))
      const { turn, answer, blocks, reply } = await send(`ws ${n}`, "ws", history)
      turns.push(turn)
      history.push(reply)
      last = answer
      const calls = blocks.filter((block) => block.type === "tool_use")
      if (answer || calls.length === 0) break
      history.push({
        role: "user",
        content: calls.map((call) => ({
          type: "tool_result",
          toolUseId: call.id,
          content: [{ type: "text", text: page((call.input as { page: number }).page) }],
        })) as CanonicalBlock[],
      })
    }
    console.log(`[websocket.e2e] ws answer: ${JSON.stringify(last)}`)
    expect(last).toContain(WORD)
    expect(last.replace(/[,\s]/g, "")).toContain(String(numbers.reduce((a, b) => a + b, 0)))
    expect(turns[0]!.plan).toBe("ws full (no record)")
    for (const turn of turns.slice(1)) expect(turn.plan).toStartWith("ws delta (")
    expect(turns).toHaveLength(PAGES + 1)
    // One socket for the loop, with no message after the end of a reply.
    expect(new Set(turns.map(({ socket }) => socket.split(" ")[0])).size).toBe(1)
    for (const { open, firstEvent } of turns) {
      expect(open).toBe(true)
      expect(firstEvent).toBe("response.created")
    }
    loopPassed = true
  })

  it("2. after the loss of the socket, the next turn is full and correct", T, async () => {
    expect(loopPassed).toBe(true)
    core.webSockets!.close(lastKey!)
    const call = history.at(-1)!.content.find((block) => block.type === "tool_use")!
    history.push({
      role: "user",
      content: [
        {
          type: "tool_result",
          toolUseId: call.id,
          content: [{ type: "text", text: "The user got the answer." }],
        },
        {
          type: "text",
          text: "Do not read a page again. Submit the code word again, and the number of page 2.",
        },
      ] as CanonicalBlock[],
    })
    const { turn, answer } = await send("lost socket", "ws", history)
    turns.push(turn)
    console.log(`[websocket.e2e] answer after the loss: ${JSON.stringify(answer)}`)
    expect(turn.plan).toBe("ws full (no record)")
    expect(answer).toContain(WORD)
    expect(answer).toContain(String(numbers[1]))
  })

  it("3. HTTP with the same visible input", T, async () => {
    expect(loopPassed).toBe(true)
    let last = ""
    for (const [i, messages] of inputs.entries()) {
      const { turn, answer } = await send(`http ${i + 1}`, "http", messages)
      turns.push(turn)
      last = answer
    }
    console.log(`[websocket.e2e] http answer: ${JSON.stringify(last)}`)
    expect(last).toContain(WORD)
    for (const turn of turns.filter(({ turn: name }) => name.startsWith("http "))) {
      expect(turn.plan).toBe("http")
    }
  })
})
