/**
 * The deadline and an abort close the connection of the unary path, also while
 * a read is pending, and leave no timer.
 *
 * @module ma-llm-cursor-plugin/response-stream.close.test
 */

import { createServer, type ServerHttp2Stream } from "node:http2"

import { describe, expect, test } from "bun:test"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"

import { NetworkClient as CoreNetworkClient } from "../node_modules/@minimal-agent/core/src/network/client.ts"
import { Http2Transport } from "../node_modules/@minimal-agent/core/src/network/http2-transport.ts"

import { useNoCarryFiles } from "./__fixtures__/no-carry-files.ts"
import { useOfflineFetch } from "./__fixtures__/offline-fetch.ts"
import { frame, started } from "./__fixtures__/overlap-frames.ts"
import { cursorAdapter } from "./adapter.ts"
import { cursorCaps } from "./capabilities.ts"
import { connectFrameProto, connectStreamPost } from "./connect/stream.ts"
import type { NetworkClient } from "./lib/net-types.ts"
import {
  CURSOR_TOOL_CALL_TIMEOUT_MS as LIMIT,
  type StreamClock,
  translateCursorStream,
} from "./response-stream.ts"
import { CURSOR_SURFACE_AGENT_RUN } from "./wire-constants.ts"

useNoCarryFiles()

describe("the connection closes", () => {
  useOfflineFetch()

  /** A body that sends one start and then stays open. */
  function openBody(signal?: AbortSignal) {
    const state = { canceled: 0 }
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(connectFrameProto(frame(started("A"))))
        signal?.addEventListener("abort", () => controller.error(signal.reason))
      },
      cancel() {
        state.canceled++
      },
    })
    const client = {
      request: async () => ({
        status: 200,
        headers: new Headers(),
        body,
        transport: { id: "fake", protocol: "h2" },
        ok: true,
        text: async () => "",
        json: async <T>() => ({}) as T,
      }),
    } as unknown as NetworkClient
    return { state, client }
  }

  /** Run the adapter on the unary path. Count the deadline timers, and fire them at once if asked. */
  async function runAdapter(client: NetworkClient, signal: AbortSignal, fire: boolean) {
    const previous = process.env.MA_CURSOR_BIDI
    const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout }
    const open = new Set<unknown>()
    process.env.MA_CURSOR_BIDI = "0"
    globalThis.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) => {
      const mine = ms !== undefined && ms > LIMIT - 1000 && ms <= LIMIT
      const id = real.set(run, mine && fire ? 1 : ms, ...rest)
      if (mine) open.add(id)
      return id
    }) as typeof setTimeout
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      open.delete(id)
      real.clear(id)
    }) as typeof clearTimeout
    try {
      const stream = cursorAdapter.run(
        {
          modelId: "cursor-auto",
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          signal,
        },
        {
          id: "cursor-auto",
          providerId: "cursor",
          surfaceId: CURSOR_SURFACE_AGENT_RUN,
          displayName: "Auto",
          capabilities: cursorCaps({}),
          tags: [],
          vendorIds: {},
        } as never,
        {
          auth: { kind: "custom", headers: { authorization: "Bearer test" } },
          sessionId: "s",
          networkClient: client,
        } as never,
      )
      const events: CanonicalEvent[] = []
      let error: unknown
      let armed = 0
      try {
        for await (const ev of stream) {
          events.push(ev)
          if (ev.type === "tool_use_start") {
            real.set(() => {
              armed = open.size
              if (!fire) (signal as AbortSignal & { stop: () => void }).stop()
            }, 5)
          }
        }
      } catch (err) {
        error = err
      }
      return { events, error, armed, left: open.size }
    } finally {
      globalThis.setTimeout = real.set
      globalThis.clearTimeout = real.clear
      if (previous === undefined) delete process.env.MA_CURSOR_BIDI
      else process.env.MA_CURSOR_BIDI = previous
    }
  }

  test("adapter: the deadline cancels the pending read and the body", async () => {
    const { state, client } = openBody()
    const run = await runAdapter(client, new AbortController().signal, true)
    expect(run.events.at(-1)).toMatchObject({
      type: "stream_error",
      upstreamType: "cursor_tool_call_timeout",
    })
    expect(state.canceled).toBe(1)
    expect(run.left).toBe(0)
  })

  test("adapter: an abort by the user during the wait keeps its reason and leaves no timer", async () => {
    const user = new AbortController()
    const reason = new Error("user abort")
    const { client } = openBody(user.signal)
    const signal = Object.assign(user.signal, { stop: () => user.abort(reason) })
    const run = await runAdapter(client, signal, false)
    expect(run.armed).toBe(1)
    expect(run.error).toBe(reason)
    expect(run.events.some((e) => e.type === "stream_error")).toBe(false)
    expect(run.left).toBe(0)
  })

  for (const transportName of ["network", "http2"] as const) {
    test(`real HTTP/2 server, ${transportName} transport: the server sees the close`, async () => {
      const previous = process.env.MA_CURSOR_STREAM_TRANSPORT
      const streamClosed = Promise.withResolvers<void>()
      const sessionClosed = Promise.withResolvers<void>()
      const server = createServer()
      server.on("session", (session) => session.on("close", () => sessionClosed.resolve()))
      server.on("stream", (stream: ServerHttp2Stream) => {
        stream.on("error", () => {})
        stream.on("close", () => streamClosed.resolve())
        stream.respond({ ":status": 200 })
        stream.write(connectFrameProto(frame(started("A"))))
      })
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
      const address = server.address() as { port: number }
      const transport = new Http2Transport()
      // 30 s of the deadline are 30 ms here.
      const clock: StreamClock = {
        now: () => performance.now() * 1000,
        setTimeout: (run, ms) => setTimeout(run, ms / 1000),
        clearTimeout: (id) => clearTimeout(id as Timer),
      }
      try {
        process.env.MA_CURSOR_STREAM_TRANSPORT = transportName
        const stop = new AbortController()
        const chunks = connectStreamPost({
          url: `http://127.0.0.1:${address.port}/run`,
          headers: {},
          body: new Uint8Array(5),
          stop: stop.signal,
          networkClient: new CoreNetworkClient({ primary: transport }) as unknown as NetworkClient,
        })
        const events = await Array.fromAsync(
          translateCursorStream(chunks, { modelId: "m", clock, cancel: () => stop.abort() }),
        )
        expect(events.at(-1)).toMatchObject({ upstreamType: "cursor_tool_call_timeout" })
        await streamClosed.promise
        // The host transport keeps its session in a pool. The private one must close.
        if (transportName === "http2") await sessionClosed.promise
      } finally {
        if (previous === undefined) delete process.env.MA_CURSOR_STREAM_TRANSPORT
        else process.env.MA_CURSOR_STREAM_TRANSPORT = previous
        await transport.close()
        server.close()
      }
    })
  }
})
