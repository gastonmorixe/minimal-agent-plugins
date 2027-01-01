/**
 * A fake network client for the tests of `ws-session.ts`.
 *
 * @module llm-openai/responses/ws-fake-client
 */

import type {
  NetworkClient,
  NetworkRequestInput,
  NetworkResponse,
  WebSocketPool,
} from "@minimal-agent/core/plugin-api/net/types"

import type {
  OpenAIResponsesInputItem as Item,
  OpenAIResponsesRequestBody,
} from "./request-body.ts"

// ---------------------------------------------------------------------------
// Fake client: it follows the transport rules of the design, section 1.3
// ---------------------------------------------------------------------------

/** What the client does with one WebSocket request. */
export type Step =
  | { events: unknown[]; hold?: boolean }
  | { refuse: number }
  | { fail: string }
  | { hang: true }

/** A network client with no network, and with a socket pool. */
export class FakeClient implements NetworkClient {
  readonly sent: NetworkRequestInput[] = []
  readonly closed: string[] = []
  readonly steps: Step[] = []
  readonly sockets = new Map<string, { connectionId: string; busy: boolean }>()
  httpStatus = 200
  private ids = 0
  readonly webSockets: WebSocketPool = {
    status: (key) => {
      const socket = this.sockets.get(key)
      return socket && { ...socket }
    },
    close: (key) => {
      this.closed.push(key)
      this.sockets.delete(key)
    },
  }

  get ws(): Array<Record<string, unknown>> {
    return this.sent
      .filter((request) => request.protocol === "ws")
      .map((request) => JSON.parse(request.body as string) as Record<string, unknown>)
  }
  get http(): NetworkRequestInput[] {
    return this.sent.filter((request) => request.protocol !== "ws")
  }

  async request(input: NetworkRequestInput): Promise<NetworkResponse> {
    this.sent.push(input)
    if (input.protocol !== "ws") {
      return reply(this.httpStatus, sse([{ type: "response.completed", response: {} }]), {})
    }
    const { connectionKey: key, expectConnectionId, classify } = input.webSocket!
    const socket = this.sockets.get(key)
    if (socket?.busy) throw wsError("ws_busy")
    if (expectConnectionId && socket?.connectionId !== expectConnectionId) {
      throw wsError("ws_connection_gone")
    }
    const step = this.steps.shift() ?? { events: completed(`resp_${this.sent.length}`, []) }
    if ("fail" in step) {
      this.sockets.delete(key)
      throw wsError(step.fail)
    }
    if ("refuse" in step) {
      return reply(step.refuse, "refused", { "retry-after": "7" }, { handshakeRefused: true })
    }
    if ("hang" in step) {
      const { signal } = input
      await new Promise((_, reject) =>
        signal!.addEventListener("abort", () => reject(signal!.reason as Error)),
      )
    }
    const { events, hold } = step as { events: unknown[]; hold?: boolean }
    const connectionId = socket?.connectionId ?? `c${++this.ids}`
    const texts = events.map((event) => JSON.stringify(event))
    const verdicts = texts.map(classify)
    const first = verdicts.findIndex((verdict) => verdict.kind !== "meta")
    const start = verdicts[first]
    if (start?.kind === "reject") {
      this.sockets.delete(key)
      return reply(start.status, texts[first]!, start.headers ?? {}, { connectionId })
    }
    const last = verdicts.at(-1)
    const keep = last?.kind === "last" && last.keep
    if (keep) this.sockets.set(key, { connectionId, busy: hold === true })
    else this.sockets.delete(key)
    return reply(200, sse(events), {}, { connectionId })
  }
}

const sse = (events: unknown[]) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")
const wsError = (code: string) => Object.assign(new Error(code), { code })

function reply(
  status: number,
  text: string,
  headers: Record<string, string>,
  transport: object = {},
): NetworkResponse {
  const response = new Response(text, { status, headers })
  return {
    status,
    headers: response.headers,
    body: response.body!,
    ok: response.ok,
    transport: { id: "fake", ...transport },
    text: () => response.text(),
    json: () => response.json() as Promise<never>,
  }
}

/** A user message. */
export const user = (text: string): Item => ({
  type: "message",
  role: "user",
  content: [{ type: "input_text", text }],
})
/** An assistant message. */
export const said = (text: string): Item => ({
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text }],
})
/** A user message with an uploaded image. */
export const photo = (id: string): Item => ({
  type: "message",
  role: "user",
  content: [{ type: "input_image", file_id: id }],
})

/** The events of a completed reply. */
export function completed(id: string, output: unknown[]): unknown[] {
  return [
    { type: "response.created", response: { id, model: "m" } },
    ...output.flatMap((item, output_index) => [
      { type: "response.output_item.added", output_index, item },
      { type: "response.output_item.done", output_index, item },
    ]),
    { type: "response.completed", response: { id, output } },
  ]
}
/** A step with an error event as the first event. */
export const rejected = (status: number, error: object = {}) => ({
  events: [{ type: "error", status, error: { type: "invalid_request_error", ...error } }],
})

/** A full request body. */
export const bodyOf = (input: Item[], more: Partial<OpenAIResponsesRequestBody> = {}) => ({
  model: "gpt-6-luna",
  input,
  store: false,
  stream: true,
  ...more,
})

/** True for a message that continues a response. */
export const isDelta = (message: Record<string, unknown> | undefined) =>
  message !== undefined && "previous_response_id" in message
