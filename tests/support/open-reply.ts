/**
 * Test helper for todo 005: run a real adapter against a raw TCP server that
 * holds, resets or closes the socket at a chosen time. The turn goes through
 * the real core chain (`withRetry`, `withStreamWatchdog`, the assembler, the
 * network client), so the request count shows whether a reply was sent again.
 * Tests only.
 *
 * @module tests/support/open-reply
 */

import http from "node:http"
import net from "node:net"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"

import { assembleStreamedResponse } from "../../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"
import { withRetry } from "../../node_modules/@minimal-agent/core/src/llm/transport/retry.ts"
import type { StreamedResponse } from "../../node_modules/@minimal-agent/core/src/llm/transport/types.ts"
import { withStreamWatchdog } from "../../node_modules/@minimal-agent/core/src/llm/transport/watchdog.ts"
import { NetworkClient } from "../../node_modules/@minimal-agent/core/src/network/client.ts"
import { FetchTransport } from "../../node_modules/@minimal-agent/core/src/network/fetch-transport.ts"

/**
 * One step of a reply: a body frame, a wait in ms, `RST` (reset the socket) or
 * `END` (close it cleanly). With no `RST` or `END` the socket stays open.
 */
export type Step = string | number

/** One SSE `data:` frame. */
export const frame = (data: unknown): string => `data: ${JSON.stringify(data)}\n\n`

export interface ReplyServer {
  port: number
  count: () => number
  stop: () => void
}

/** Serve `scripts[n]` to request `n`. The last script serves each later request. */
async function serve(scripts: Step[][]): Promise<ReplyServer> {
  let requests = 0
  const sockets = new Set<net.Socket>()
  const play = async (socket: net.Socket, steps: Step[]): Promise<void> => {
    socket.write(
      "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n",
    )
    for (const step of steps) {
      if (typeof step === "number") await Bun.sleep(step)
      else if (step === "RST") return void socket.resetAndDestroy()
      else if (step === "END") return void socket.end("0\r\n\r\n")
      else socket.write(`${Buffer.byteLength(step).toString(16)}\r\n${step}\r\n`)
    }
  }
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on("error", () => {})
    socket.once("data", () => {
      const steps = scripts[Math.min(requests, scripts.length - 1)] ?? []
      requests++
      void play(socket, steps)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    port: (server.address() as net.AddressInfo).port,
    count: () => requests,
    stop: () => {
      for (const socket of sockets) socket.destroy()
      server.close()
    },
  }
}

/**
 * A keep-alive server: each reply ends cleanly 5 ms after its last frame. The
 * caller stops it. `connections` counts the TCP connections.
 */
export async function serveKeepAlive(
  reply: string[],
): Promise<ReplyServer & { connections: () => number }> {
  let requests = 0
  let connections = 0
  const server = http.createServer((req, res) => {
    requests++
    req.resume()
    req.on("end", async () => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      for (const step of reply) res.write(step)
      await Bun.sleep(5)
      res.end()
    })
  })
  server.on("connection", () => void connections++)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    port: (server.address() as net.AddressInfo).port,
    count: () => requests,
    connections: () => connections,
    stop: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

/** The part of a provider adapter that the helper calls. */
interface RunnableAdapter {
  run(req: CanonicalRequest, model: never, ctx: never): AsyncIterable<CanonicalEvent>
}

export interface TurnOptions {
  adapter: RunnableAdapter
  model: { id: string }
  /** The reply of each request, see {@link Step}. */
  scripts: Step[][]
  /** Use this server and not `scripts`. The caller stops it. */
  server?: ReplyServer
  auth?: unknown
  /** The JSON answer of a side request whose URL has this key (not counted). */
  side?: Record<string, unknown>
  /** Abort the turn this many ms after the first text, with `abortReason`. */
  abortAfterTextMs?: number
  abortReason?: unknown
  /** Show an abort to the adapter as a clean end of the body, as HTTP/2 can. */
  abortAsEnd?: boolean
}

export interface TurnResult {
  requests: number
  response?: StreamedResponse
  error?: unknown
  /** From the last text delta to the end of the turn. */
  tailMs: number
}

/** A copy of `body` that closes cleanly when a read fails after an abort. */
function endOnAbort(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) controller.close()
        else controller.enqueue(value)
      } catch (err) {
        if (signal?.aborted) controller.close()
        else controller.error(err)
      }
    },
    cancel: (reason) => reader.cancel(reason),
  })
}

/** Run one turn through the real `withRetry`. It stops after 8 s. */
export async function runTurn(opts: TurnOptions): Promise<TurnResult> {
  const server = opts.server ?? (await serve(opts.scripts))
  const client = new NetworkClient({ primary: new FetchTransport() })
  const user = new AbortController()
  const limit = setTimeout(() => user.abort(new Error("test limit")), 8000)
  let lastText = Date.now()
  let abortArmed = false

  const networkClient = {
    request: async (input: Parameters<NetworkClient["request"]>[0]) => {
      const side = Object.entries(opts.side ?? {}).find(([key]) => input.url.includes(key))
      if (side) return Response.json(side[1])
      const response = await client.request({
        ...input,
        url: `http://127.0.0.1:${server.port}/x`,
      })
      if (!opts.abortAsEnd || !response.body) return response
      return new Response(endOnAbort(response.body, input.signal), {
        status: response.status,
        headers: response.headers,
      })
    },
  }
  const attempt = () => {
    const events = withStreamWatchdog(
      (signal) =>
        opts.adapter.run(
          {
            modelId: opts.model.id,
            messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
            signal,
          },
          opts.model as never,
          {
            auth: opts.auth ?? { kind: "api-key", key: "test" },
            sessionId: "open-reply",
            networkClient,
          } as never,
        ),
      { signal: user.signal },
    )
    return assembleStreamedResponse(
      (async function* () {
        for await (const event of events) {
          if (event.type === "text_delta") {
            lastText = Date.now()
            if (opts.abortAfterTextMs !== undefined && !abortArmed) {
              abortArmed = true
              setTimeout(() => user.abort(opts.abortReason), opts.abortAfterTextMs)
            }
          }
          yield event
        }
      })(),
    )
  }

  const result: Omit<TurnResult, "requests" | "tailMs"> = {}
  try {
    const turn = withRetry(attempt, { signal: user.signal })
    let step = await turn.next()
    while (!step.done) step = await turn.next()
    result.response = step.value
  } catch (err) {
    result.error = err
  } finally {
    clearTimeout(limit)
    if (!opts.server) server.stop()
  }
  return { ...result, requests: server.count(), tailMs: Date.now() - lastText }
}

/** Frames of a Chat Completions reply up to its `finish_reason`. */
export const CHAT_REPLY: string[] = [
  frame({ id: "c", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] }),
  frame({ id: "c", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
]

/** Frames of a Responses reply up to `response.completed`. */
export const RESPONSES_REPLY: string[] = [
  { type: "response.created", response: { id: "r", model: "m" } },
  { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "i" } },
  {
    type: "response.content_part.added",
    item_id: "i",
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: "" },
  },
  {
    type: "response.output_text.delta",
    item_id: "i",
    output_index: 0,
    content_index: 0,
    delta: "hi",
  },
  {
    type: "response.output_text.done",
    item_id: "i",
    output_index: 0,
    content_index: 0,
    text: "hi",
  },
  {
    type: "response.completed",
    response: {
      id: "r",
      status: "completed",
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    },
  },
].map(frame)

/** Frames of an Anthropic Messages reply up to `message_stop`. */
export const MESSAGES_REPLY: string[] = [
  {
    type: "message_start",
    message: { id: "msg_open_1", model: "m", usage: { input_tokens: 10, output_tokens: 1 } },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
  { type: "content_block_stop", index: 0 },
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn" },
    usage: { output_tokens: 5, cache_read_input_tokens: 7, cache_creation_input_tokens: 3 },
  },
  { type: "message_stop" },
].map(frame)
