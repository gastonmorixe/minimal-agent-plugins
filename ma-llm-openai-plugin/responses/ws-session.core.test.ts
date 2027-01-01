/**
 * `sendResponses` with the real WebSocket transport of core and a local server.
 *
 * @module llm-openai/responses/ws-session.core.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { createDefaultNetworkClient } from "@minimal-agent/core/host/network"
import { parseSse } from "@minimal-agent/core/plugin-api/utils/sse-parser"

import type { OpenAIResponsesInputItem as Item } from "./request-body.ts"
import type { OpenAIResponsesEvent } from "./response-stream.ts"
import { bodyOf, completed, isDelta, said, user } from "./ws-fake-client.ts"
import { OPENAI_WEBSOCKET_ENV, sendResponses } from "./ws-session.ts"

let savedEnv: string | undefined
beforeEach(() => {
  savedEnv = process.env[OPENAI_WEBSOCKET_ENV]
  process.env[OPENAI_WEBSOCKET_ENV] = "1"
})
afterEach(() => {
  if (savedEnv === undefined) delete process.env[OPENAI_WEBSOCKET_ENV]
  else process.env[OPENAI_WEBSOCKET_ENV] = savedEnv
})

// The real transport of core. An older core has no pool, for example the pinned one.
const core = createDefaultNetworkClient()
describe.skipIf(!("webSockets" in core && core.webSockets))("sendResponses with core", () => {
  it("runs a tool loop where the server rebuilds the full context", async () => {
    const contexts: Item[][] = []
    const held = new Map<string, Item[]>()
    const messages: Array<Record<string, unknown>> = []
    const server = Bun.serve({
      port: 0,
      fetch: (request, self) => (self.upgrade(request) ? undefined : new Response("no")),
      websocket: {
        message(socket, data) {
          const message = JSON.parse(String(data)) as {
            input: Item[]
            previous_response_id?: string
          }
          messages.push(message)
          const context = [
            ...(held.get(message.previous_response_id ?? "") ?? []),
            ...message.input,
          ]
          contexts.push(context)
          const n = contexts.length
          const output: Item[] =
            n < 3
              ? [
                  {
                    type: "function_call",
                    call_id: `call_${n}`,
                    name: "Read",
                    arguments: `{"n":${n}}`,
                  },
                ]
              : [said("done")]
          held.set(`resp_${n}`, [...context, ...output])
          for (const event of completed(`resp_${n}`, output)) socket.send(JSON.stringify(event))
        },
      },
    })
    try {
      const history: Item[] = [user("one")]
      for (let n = 1; n <= 3; n++) {
        const sent = await sendResponses({
          body: bodyOf(history),
          headers: { authorization: "Bearer k1" },
          url: `http://127.0.0.1:${server.port}/v1/responses`,
          ctx: { auth: { kind: "api-key", key: "k1" }, sessionId: "s1" },
          req: {},
          networkClient: core,
        })
        const parsed = parseSse<OpenAIResponsesEvent>(sent.response.body)
        for await (const _event of sent.tap(parsed, () => false)) void _event
        expect(contexts.at(-1)).toEqual(history)
        history.push(
          { type: "function_call", call_id: `call_${n}`, name: "Read", arguments: `{"n":${n}}` },
          { type: "function_call_output", call_id: `call_${n}`, output: "ok" },
        )
      }
      expect(messages.map(isDelta)).toEqual([false, true, true])
      expect(messages.map((message) => (message.input as Item[]).length)).toEqual([1, 1, 1])
    } finally {
      await core.close()
      await server.stop(true)
    }
  })
})
