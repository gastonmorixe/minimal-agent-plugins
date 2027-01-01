/**
 * The Cursor adapter in a real core session, with the fake server behind the
 * core network client.
 */

import { getEventListeners } from "node:events"

import { createRuntime } from "@minimal-agent/core"

import {
  registerModel,
  registerProvider,
} from "../../node_modules/@minimal-agent/core/src/llm/model-registry.ts"
import { NetworkClient } from "../../node_modules/@minimal-agent/core/src/network/client.ts"
import { NetworkResponse } from "../../node_modules/@minimal-agent/core/src/network/types.ts"
import { cursorAdapter } from "../adapter.ts"
import { cursorTurnKeysForTests } from "../bidi-turn.ts"
import { cursorCaps } from "../capabilities.ts"
import { CURSOR_SURFACE_AGENT_RUN } from "../wire-constants.ts"

import type { FakeCursorServer } from "./bidi-server.ts"

/** The fake server behind the core network client. Only the Run goes to it. */
function networkOf(server: FakeCursorServer): NetworkClient {
  return new NetworkClient({
    primary: {
      id: "fake",
      request: async (req) => {
        if (req.label !== "cursor-agent-run") {
          // The usage probe after a turn. With no answer, core keeps its tracker.
          return new NetworkResponse({
            status: 200,
            headers: { "content-type": "application/json" },
            body: new Response("{}").body,
            transport: { id: "fake", protocol: "h2" },
          })
        }
        const res = await server.client.request(req as never)
        const { writeRequestBody, endRequestBody } = res
        const out = new NetworkResponse({
          status: res.status,
          headers: res.headers as Headers,
          body: res.body,
          transport: { id: "fake", protocol: "h2", endIsSure: true },
        })
        return Object.assign(out, { writeRequestBody, endRequestBody })
      },
    },
  })
}

/** Runs a tool. A thrown error is a failed call. */
type Tool = (id: string, signal: AbortSignal | undefined) => Promise<string>
type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>

/** A core session on the Cursor adapter. */
export function openSession(
  server: FakeCursorServer,
  tool: Tool = async () => "content",
  sleep: Sleep = async () => {},
  random: () => number = () => 0,
) {
  /** The type of each event that the adapter gave to core. */
  const events: string[] = []
  /** The turn signal of each request. Weak, so a test can see what stays in memory. */
  const signals: WeakRef<AbortSignal>[] = []
  registerProvider({
    ...cursorAdapter,
    async *run(...args: Parameters<typeof cursorAdapter.run>) {
      const { turnSignal } = args[2] as { turnSignal?: AbortSignal }
      if (turnSignal && signals.at(-1)?.deref() !== turnSignal) {
        signals.push(new WeakRef(turnSignal))
      }
      for await (const event of cursorAdapter.run(...args)) {
        events.push(event.type)
        yield event
      }
    },
  } as never)
  registerModel({
    id: "cursor-loop-test",
    providerId: "cursor",
    surfaceId: CURSOR_SURFACE_AGENT_RUN,
    displayName: "Loop test",
    capabilities: cursorCaps({ thinking: true }),
    pricing: {
      inputUSD: 0,
      outputUSD: 0,
      cacheWriteUSD: 0,
      cacheReadUSD: 0,
      webSearchPerCallUSD: 0,
    },
    vendorIds: { cursor: "default" },
  } as never)
  const tools: string[] = []
  const session = createRuntime().openSession({
    auth: {
      type: "provider",
      auth: { kind: "custom", headers: { authorization: "Bearer test-redacted" } },
    },
    model: "cursor-loop-test",
    providerId: "cursor",
    networkClient: networkOf(server) as never,
    // Core continues after partial text only when a plugin gives this text.
    syntheticTextProviders: [
      { kinds: ["continue.stream_interrupted"], text: (kind: string) => `<${kind}>` },
    ],
    retry: { random, clock: { now: () => Date.now(), sleep } },
    toolRegistry: {
      list: () =>
        ["Read", "Write"].map((name) => ({
          name,
          description: name,
          input_schema: { type: "object" as const, properties: {} },
        })),
    },
    toolExecutor: {
      execute: async (call, signal) => {
        tools.push(call.id)
        // A close that the server sent with the call arrives before the tool ends.
        await new Promise((resolve) => setImmediate(resolve))
        try {
          return { content: await tool(call.id, signal), isError: false }
        } catch (error) {
          return { content: String(error), isError: true }
        }
      },
    },
  })
  /** The turns that the plugin keeps for the signals of this session. */
  const turnsKept = () => signals.flatMap((ref) => cursorTurnKeysForTests(ref.deref()))
  /** The listeners on the signals of this session. */
  const listenersKept = () =>
    signals.flatMap((ref) => {
      const signal = ref.deref()
      return signal ? getEventListeners(signal, "abort") : []
    })
  const run = async (prompt: string) => {
    const entries = session.run(prompt)
    try {
      for await (const _ of entries) {
        // wait for the end
      }
    } catch (error) {
      // Core marks an abort with this name. Each other error is a real failure.
      if (!(error instanceof Error) || error.name !== "AbortError") throw error
      return { outcome: "aborted" as const }
    }
    return await entries.result
  }
  return { session, tools, run, events, signals, turnsKept, listenersKept }
}

/** The message of the error that stopped a run, or `undefined`. */
export const messageOf = (result: object) =>
  "error" in result && result.error instanceof Error ? result.error.message : undefined
