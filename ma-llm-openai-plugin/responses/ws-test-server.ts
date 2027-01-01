/**
 * A local server for the WebSocket tests of the adapter. It acts like OpenAI with
 * `store: false`: each socket keeps only its latest response.
 *
 * @module llm-openai/responses/ws-test-server
 */

/** A JSON object. */
export type Json = Record<string, unknown>

// ---------------------------------------------------------------------------
// Local server
// ---------------------------------------------------------------------------

/** What the server does with one model request. The default is a normal answer. */
export type Action =
  | { output: Json[] }
  | { error: Json }
  | { closeBefore: true }
  | { closeAfter: Json[]; code?: 1000 | 1006 | 1011 }
  | { hang: Json[] }
  /** Raw frames for a reply "ok". The arguments are the new and the old response id. */
  | { frames: (id: string, previous: unknown) => Array<Json | string> }

interface SocketData {
  id: number
  held?: { id: string; context: Json[] }
}

/** An assistant message with one text. */
export const sayItem = (text: string): Json => ({
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }],
})
/** The arguments have whitespace and a null, as the real model can send them. */
export const callItem = (id: string, path: string): Json => ({
  type: "function_call",
  status: "completed",
  call_id: id,
  name: "Read",
  arguments: `{ "path": ${JSON.stringify(path)},  "limit": null }`,
})
/** A citation marker, as the model writes it. */
export const MARKER = " \uE200cite\uE202turn0search0\uE201"
/** A reasoning item, which our history never has. */
export const REASONING: Json = { type: "reasoning", id: "rs", summary: [] }

/** The SSE events of a reply. */
export function replyEvents(id: string, output: Json[]): Json[] {
  return [
    { type: "response.created", response: { id, model: "m" } },
    ...output.flatMap((item, output_index) => {
      const ref = { output_index, item_id: `i${output_index}`, content_index: 0 }
      const [part] = (item.content ?? []) as Json[]
      return [
        { type: "response.output_item.added", output_index, item: { ...item, arguments: "" } },
        ...(part
          ? [
              {
                type: "response.content_part.added",
                ...ref,
                part: { type: "output_text", text: "" },
              },
              { type: "response.output_text.delta", ...ref, delta: part.text },
              { type: "response.output_text.done", ...ref, text: part.text },
            ]
          : []),
        { type: "response.output_item.done", output_index, item },
      ]
    }),
    { type: "response.completed", response: { id, status: "completed", output } },
  ]
}

/** Start the server. It records each request, and `actions` sets the next replies. */
export function startServer() {
  const actions: Action[] = []
  /** Status of the next handshakes that the server refuses. */
  const refusals: number[] = []
  const handshakes: Headers[] = []
  const messages: Array<{ socket: number; message: Json; context: Json[] }> = []
  const posts: Array<{ path: string; headers: Headers; body: Json }> = []
  let uploads = 0
  let closed = 0
  let ids = 0
  const next = (): Action => actions.shift() ?? { output: [REASONING, sayItem("ok")] }

  const server = Bun.serve<SocketData>({
    port: 0,
    maxRequestBodySize: 64 * 1024 * 1024,
    async fetch(request, self) {
      const path = new URL(request.url).pathname
      if (request.headers.get("upgrade") === "websocket") {
        handshakes.push(request.headers)
        const status = refusals.shift()
        if (status) {
          return new Response('{"error":{"message":"refused"}}', {
            status,
            headers: { "retry-after": "7" },
          })
        }
        const data = { id: handshakes.length }
        return self.upgrade(request, { data }) ? undefined : new Response("", { status: 500 })
      }
      if (path === "/v1/files") {
        await request.arrayBuffer()
        return Response.json({ object: "file", id: `file-up${++uploads}`, status: "processed" })
      }
      posts.push({ path, headers: request.headers, body: (await request.json()) as Json })
      const action = next()
      if ("error" in action) {
        return Response.json(action.error, { status: (action.error.status as number) ?? 500 })
      }
      const events =
        "closeAfter" in action
          ? action.closeAfter
          : replyEvents(`resp_h${++ids}`, "output" in action ? action.output : [])
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      })
    },
    websocket: {
      maxPayloadLength: 64 * 1024 * 1024,
      close: () => void closed++,
      message(socket, data) {
        const message = JSON.parse(String(data)) as Json
        const send = (event: Json) => socket.send(JSON.stringify(event))
        const { held } = socket.data
        const previous = message.previous_response_id
        socket.data.held = undefined
        if (previous !== undefined && previous !== held?.id) {
          const code = "previous_response_not_found"
          send({ type: "error", status: 400, error: { type: "invalid_request_error", code } })
          return
        }
        const context = [
          ...(previous === undefined ? [] : held!.context),
          ...(message.input as Json[]),
        ]
        messages.push({ socket: socket.data.id, message, context })
        const action = next()
        if ("error" in action) send({ type: "error", ...action.error })
        else if ("closeBefore" in action) socket.terminate()
        else if ("closeAfter" in action) {
          for (const event of action.closeAfter) send(event)
          // The client sees 1006 when the connection ends with no close frame.
          if (action.code === 1006) setTimeout(() => socket.terminate(), 20)
          else socket.close(action.code ?? 1011)
        } else if ("hang" in action) for (const event of action.hang) send(event)
        else if ("frames" in action) {
          const id = `resp_w${++ids}`
          socket.data.held = { id, context: [...context, sayItem("ok")] }
          for (const frame of action.frames(id, previous)) {
            socket.send(typeof frame === "string" ? frame : JSON.stringify(frame))
          }
        } else {
          const id = `resp_w${++ids}`
          socket.data.held = { id, context: [...context, ...action.output] }
          for (const event of replyEvents(id, action.output)) send(event)
        }
      },
    },
  })
  return {
    server,
    origin: `http://127.0.0.1:${server.port}`,
    actions,
    refusals,
    handshakes,
    messages,
    posts,
    uploads: () => uploads,
    closed: () => closed,
  }
}

/** The items as the user sees them: no reasoning, no nulls and no server fields. */
export function visible(items: Json[]): unknown[] {
  return items
    .filter((item) => item.type !== "reasoning")
    .map((item) => {
      if (item.type === "function_call") {
        const args = Object.entries(JSON.parse(item.arguments as string) as Json)
        return [item.call_id, item.name, args.filter(([, value]) => value !== null)]
      }
      if (item.role !== "assistant") return item
      // The server keeps its own marker. Our history does not have it.
      const text = (item.content as Json[]).map((part) => part.text).join("")
      return text.replace(MARKER, "")
    })
}

/** The error of a run that must fail. */
export async function failure(run: Promise<unknown>): Promise<Error & Json> {
  const error: unknown = await run.then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  if (!(error instanceof Error)) throw new Error("the run did not fail")
  return error as Error & Json
}
