/**
 * An offline Cursor server and a small host loop for tests of the bidi path.
 *
 * The server sends step 0 when the Run opens. It sends the next step each time
 * the client ends an exec (`stream_close`), as the live server does.
 */

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalMessage } from "@minimal-agent/core/plugin-api/llm/canonical-messages"
import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"

import { runCursorBidi } from "../bidi-run.ts"
import { cursorCaps } from "../capabilities.ts"
import { connectFrameProto, parseConnectFrames } from "../connect/stream.ts"
import type { NetworkClient, NetworkResponse } from "../lib/net-types.ts"
import {
  concat,
  encBytes,
  encMsg,
  encString,
  encVarintField,
  getFirstMsg,
  getFirstString,
  getFirstVarint,
} from "../proto/wire.ts"
import { buildCursorAgentRunBody } from "../request-body.ts"
import { CURSOR_SURFACE_AGENT_RUN } from "../wire-constants.ts"

const EMPTY = new Uint8Array(0)
export type ToolInput = Record<string, string>

function mcpArgs(id: string, tool: string, input: ToolInput): Uint8Array {
  return concat(
    encString(3, id),
    encString(4, "minimal-agent"),
    encString(5, tool),
    ...Object.entries(input).map(([key, text]) =>
      encMsg(2, concat(encString(1, key), encMsg(2, encString(3, text)))),
    ),
  )
}

/** An InteractionUpdate with one oneof field. */
export function update(field: number, body: Uint8Array = EMPTY): Uint8Array {
  return connectFrameProto(encMsg(1, encMsg(field, body)))
}

export const text = (value: string) => update(1, encString(1, value))
export const thinking = (value: string) => update(4, encString(1, value))
export const turnEnded = () => update(14)

/** An empty Connect end-stream frame: no error, and no `turn_ended`. */
export const endStream = () => new Uint8Array([2, 0, 0, 0, 0])

/** A Connect end-stream frame with an error code. */
export function endStreamError(code: string): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify({ error: { code, message: code } }))
  const head = new Uint8Array(5)
  head[0] = 2
  new DataView(head.buffer).setUint32(1, json.length)
  return concat(head, json)
}

/** A numbered exec request that is not a tool call. 36 is `mcp_state_exec_args`. */
export const otherExec = (number: number, field = 36, body = "minimal-agent") =>
  connectFrameProto(encMsg(2, concat(encVarintField(1, number), encMsg(field, encString(1, body)))))

const toolUpdate = (field: 2 | 3) => (id: string, tool: string, input: ToolInput) =>
  update(
    field,
    concat(encString(1, id), encMsg(2, encMsg(15, encMsg(1, mcpArgs(id, tool, input))))),
  )
export const started = toolUpdate(2)
export const completed = toolUpdate(3)

/** An exec request for an MCP tool. */
export function exec(number: number, id: string, tool: string, input: ToolInput): Uint8Array {
  return connectFrameProto(
    encMsg(2, concat(encVarintField(1, number), encMsg(11, mcpArgs(id, tool, input)))),
  )
}

/** An exec request with these bytes as its body. */
export const rawExec = (...body: Uint8Array[]) => connectFrameProto(encMsg(2, concat(...body)))

/** An exec request for an MCP tool with an argument that cannot be decoded. */
export const damagedExec = (number: number, id: string, tool: string) =>
  connectFrameProto(
    encMsg(
      2,
      concat(
        encVarintField(1, number),
        encMsg(11, concat(encMsg(2, new Uint8Array([0xff])), mcpArgs(id, tool, {}))),
      ),
    ),
  )

/** A shell exec whose command is not UTF-8. The plugin answers it in the translator. */
export const damagedShell = (number: number, id: string) =>
  connectFrameProto(
    encMsg(
      2,
      concat(
        encVarintField(1, number),
        encMsg(2, concat(encBytes(1, new Uint8Array([0xff])), encString(4, id))),
      ),
    ),
  )

type LiveEvent = {
  event: string
  id?: string | number
  tool?: string | null
  input?: ToolInput | null
  text?: string
  chars?: number
  execNumericId?: number
}

/** The wire frame of one event of `live-bidi.json`. */
export function liveFrame(ev: LiveEvent): Uint8Array {
  const id = String(ev.id)
  const other = /^interaction_(\d+)$/.exec(ev.event)
  if (other) return update(Number(other[1]))
  switch (ev.event) {
    case "exec_request":
      return exec(ev.execNumericId!, id, ev.tool!, ev.input!)
    case "tool_call_started":
    case "tool_call_completed": {
      const field = ev.event === "tool_call_started" ? 2 : 3
      if (ev.tool) return toolUpdate(field)(id, ev.tool, ev.input!)
      // A Cursor tool that the plugin does not know.
      return update(field, concat(encString(1, id), encMsg(2, encMsg(44, EMPTY))))
    }
    case "exec_server_message": // mcp_state_exec_args
      return connectFrameProto(encMsg(2, encMsg(36, encString(1, "minimal-agent"))))
    case "kv_set": {
      const blob = concat(encBytes(1, new Uint8Array([Number(ev.id)])), encBytes(2, EMPTY))
      return connectFrameProto(encMsg(4, concat(encVarintField(1, Number(ev.id)), encMsg(3, blob))))
    }
    case "text_delta":
      return text(ev.text!)
    case "thinking_delta":
      return thinking("x".repeat(ev.chars!))
    case "token_delta":
      return update(8, encVarintField(1, 1))
    case "heartbeat":
      return update(13)
    case "turn_ended":
      return turnEnded()
    case "conversation_checkpoint_update":
      return connectFrameProto(encMsg(3, encString(1, "state")))
    case "server_field_8":
      return connectFrameProto(encMsg(8, EMPTY))
    default:
      throw new Error(`no frame for ${ev.event}`)
  }
}

/**
 * The frames of one step. `close` ends the connection after them. `status` in
 * the first step of a Run is the HTTP status of an answer with no stream.
 */
export type Step = { frames: Uint8Array[]; oneChunk?: boolean; close?: boolean; status?: number }
export type Reply = { exec: number; text: string; isError: boolean }

/** Plays the scripted steps and saves what the client sends. */
export class FakeCursorServer {
  readonly replies: Reply[] = []
  /** The exec numbers that got a throw: the client cannot run them. */
  readonly throws: number[] = []
  /** Each message that the client sent after the request body. */
  readonly writes: Uint8Array[] = []
  /** The request body of each Run. */
  readonly runs: string[] = []

  /** `script[n]` has the steps of Run `n`. A function gives the steps of each Run. */
  constructor(private readonly script: Step[][] | ((run: number) => Step[])) {}

  readonly client: NetworkClient = {
    request: async (input) => {
      const run = this.runs.length
      const steps = [
        ...(typeof this.script === "function" ? this.script(run) : (this.script[run] ?? [])),
      ]
      this.runs.push(new TextDecoder().decode(input.body as Uint8Array))
      let ctrl!: ReadableStreamDefaultController<Uint8Array>
      let open = true
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          ctrl = controller
        },
        cancel() {
          open = false
        },
      })
      const next = () => {
        const step = steps.shift()
        if (!step || !open) return
        for (const chunk of step.oneChunk ? [concat(...step.frames)] : step.frames) {
          ctrl.enqueue(chunk)
        }
        if (step.close) {
          open = false
          ctrl.close()
        }
      }
      const status = steps[0]?.status ?? 200
      next()
      const response: NetworkResponse = {
        status,
        headers: new Headers({ "content-type": "application/connect+proto" }),
        body,
        transport: { id: "test", protocol: "h2" },
        ok: status === 200,
        text: async () => "",
        json: async <T>() => ({}) as T,
        writeRequestBody: (chunk) => {
          for (const frame of parseConnectFrames(chunk)) if (this.read(frame.payload)) next()
        },
        endRequestBody() {},
      }
      return response
    },
  }

  /** Save an exec result. True for the `stream_close` of an MCP exec. */
  private read(payload: Uint8Array): boolean {
    this.writes.push(payload)
    const reply = getFirstMsg(payload, 2)
    const result = reply && getFirstMsg(reply, 11)
    if (reply && result) {
      const error = getFirstMsg(result, 2)
      const item = getFirstMsg(getFirstMsg(result, 1) ?? EMPTY, 1)
      const body = error ?? getFirstMsg(item ?? EMPTY, 1) ?? EMPTY
      this.replies.push({
        exec: getFirstVarint(reply, 1) ?? 0,
        text: getFirstString(body, 1) ?? "",
        isError: error !== undefined,
      })
    }
    const control = getFirstMsg(payload, 5)
    const thrown = control && getFirstMsg(control, 2)
    if (thrown) this.throws.push(getFirstVarint(thrown, 1) ?? 0)
    const close = control && getFirstMsg(control, 1)
    return close !== undefined && (getFirstVarint(close, 1) ?? 0) > 0
  }
}

const tool = (name: string) => ({
  name,
  description: name,
  inputSchema: { type: "object" as const, properties: {} },
})

const model = {
  id: "cursor-auto",
  providerId: "cursor",
  surfaceId: CURSOR_SURFACE_AGENT_RUN,
  displayName: "Auto",
  capabilities: cursorCaps({ thinking: true }),
  pricing: { inputUSD: 0, outputUSD: 0, cacheWriteUSD: 0, cacheReadUSD: 0, webSearchPerCallUSD: 0 },
  vendorIds: { cursor: "default" },
}

export type ToolRun = { id: string; name: string; input: unknown }
export type ToolAnswer = { text: string; isError?: boolean }

/** A host with one conversation. It runs each tool call and sends the result. */
export class FakeHost {
  readonly messages: CanonicalMessage[] = []
  readonly toolRuns: ToolRun[] = []
  /** The signal of the turn (`RunContext.turnSignal`). Absent: an older core. */
  turnSignal: AbortSignal | undefined

  constructor(
    private readonly server: FakeCursorServer,
    private readonly sessionId: string,
    private readonly runTool: (run: ToolRun) => ToolAnswer | Promise<ToolAnswer>,
  ) {}

  /** Add a user text, after the tool result when there is one (as core does). */
  prompt(value: string): void {
    this.add({ type: "text", text: value })
  }

  /** The next prompt after the user stopped a turn: core puts its mark first. */
  promptAfterAbort(value: string): void {
    this.add({ type: "text", text: "stopped", sideband: { kind: "turn-aborted" } })
    this.prompt(value)
  }

  private add(block: CanonicalMessage["content"][number]): void {
    const last = this.messages.at(-1)
    if (last?.role === "user") last.content.push(block)
    else this.messages.push({ role: "user", content: [block] })
  }

  /** One provider attempt with the messages of now. */
  async attempt(
    signal?: AbortSignal,
    onEvent?: (ev: CanonicalEvent) => void,
  ): Promise<CanonicalEvent[]> {
    const req: CanonicalRequest = {
      modelId: model.id,
      messages: [...this.messages],
      tools: [tool("Read"), tool("Write"), tool("ModelInfo")],
    }
    const events: CanonicalEvent[] = []
    for await (const ev of runCursorBidi(req, model as never, {
      url: "https://example.test/agent.v1.AgentService/Run",
      headers: {},
      initialRunBody: buildCursorAgentRunBody(req, model as never),
      sessionId: this.sessionId,
      modelId: model.id,
      networkClient: this.server.client,
      ...(signal ? { signal } : {}),
      ...(this.turnSignal ? { turnSignal: this.turnSignal } : {}),
    })) {
      events.push(ev)
      onEvent?.(ev)
    }
    return events
  }

  /** Run the tool call of `events` and save its result. False with no call. */
  async answer(events: CanonicalEvent[]): Promise<boolean> {
    const start = events.find((ev) => ev.type === "tool_use_start")
    const stop = events.find((ev) => ev.type === "tool_use_stop")
    if (start?.type !== "tool_use_start" || stop?.type !== "tool_use_stop") return false
    const run = { id: start.id, name: start.name, input: stop.input }
    this.toolRuns.push(run)
    const answer = await this.runTool(run)
    this.messages.push(
      { role: "assistant", content: [{ type: "tool_use", ...run }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolUseId: run.id,
            content: [{ type: "text", text: answer.text }],
            ...(answer.isError ? { isError: true } : {}),
          },
        ],
      },
    )
    return true
  }

  /** Attempts until one has no tool call. Returns the events of the last one. */
  async turn(): Promise<CanonicalEvent[]> {
    for (;;) {
      const events = await this.attempt()
      if (!(await this.answer(events))) return events
    }
  }
}

/** The text of a reply. */
export function textOf(events: CanonicalEvent[]): string {
  return events.map((ev) => (ev.type === "text_delta" ? ev.text : "")).join("")
}

/** The stream error of a reply, if it has one. */
export function errorOf(events: CanonicalEvent[]) {
  const error = events.find((ev) => ev.type === "stream_error")
  return error?.type === "stream_error" ? error : undefined
}
