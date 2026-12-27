/**
 * Runaway strict tool arguments in the Responses translator.
 *
 * A strict call holds its argument deltas back until `output_item.done`.
 * Attempt 009 streams 4 KB of `U+200B U+FEFF` inside an ID and never sends
 * `done`. So the translator must guard the held-back text itself and end
 * the stream with a `tool_args_runaway` stream error. A `done` text that
 * differs from the deltas wins, so the translator guards it too.
 *
 * @module llm/providers/openai/responses/response-stream.runaway.test
 */

import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it, spyOn } from "bun:test"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import * as guardModule from "@minimal-agent/core/plugin-api/llm/tool-arg-guard"
import { parseSse } from "@minimal-agent/core/plugin-api/utils/sse-parser"

import { type OpenAIResponsesEvent, translateOpenAIResponsesStream } from "./response-stream.ts"

const FIXTURE = join(import.meta.dir, "../fixtures/astra-009-runaway-4k.sse")
const STRICT = new Map<string, unknown>([["Task", { type: "object" }]])
const CF = /\p{Cf}/u

function sse(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text)
  return new ReadableStream({
    start(c) {
      c.enqueue(bytes)
      c.close()
    },
  })
}

async function collect(
  events: AsyncIterable<OpenAIResponsesEvent>,
  strict: ReadonlyMap<string, unknown> = STRICT,
): Promise<CanonicalEvent[]> {
  const out: CanonicalEvent[] = []
  for await (const ev of translateOpenAIResponsesStream(events, strict)) out.push(ev)
  return out
}

async function* counted(text: string, box: { n: number }): AsyncIterable<OpenAIResponsesEvent> {
  for await (const ev of parseSse(sse(text))) {
    box.n++
    yield ev as OpenAIResponsesEvent
  }
}

async function* list(events: OpenAIResponsesEvent[]): AsyncIterable<OpenAIResponsesEvent> {
  for (const ev of events) yield ev
}

type StreamError = Extract<CanonicalEvent, { type: "stream_error" }>
type Tagged = Error & { streamErrorType?: string; errorClass?: string; codePoints?: string[] }

function lastError(events: CanonicalEvent[]): StreamError | undefined {
  const last = events.at(-1)
  return last?.type === "stream_error" ? last : undefined
}

const CREATED = {
  type: "response.created",
  response: { id: "resp_x", model: "gpt-test" },
}
const ADDED = {
  type: "response.output_item.added",
  output_index: 0,
  item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "Task", arguments: "" },
}

function delta(text: string): OpenAIResponsesEvent {
  return {
    type: "response.function_call_arguments.delta",
    output_index: 0,
    item_id: "fc_1",
    delta: text,
  } as OpenAIResponsesEvent
}

function doneArgs(args: string): OpenAIResponsesEvent {
  return {
    type: "response.function_call_arguments.done",
    output_index: 0,
    item_id: "fc_1",
    arguments: args,
  } as OpenAIResponsesEvent
}

const ITEM_DONE = { type: "response.output_item.done", output_index: 0, item: ADDED.item }
const COMPLETED = { type: "response.completed", response: { id: "resp_x", status: "completed" } }

describe("translateOpenAIResponsesStream runaway guard (strict calls)", () => {
  it("ends attempt 009 with a tool_args_runaway stream error before the fixture ends", async () => {
    const text = readFileSync(FIXTURE, "utf-8")
    const total = text.split("\n").filter((l) => l.startsWith("data:")).length
    const box = { n: 0 }
    const events = await collect(counted(text, box))
    const err = lastError(events)
    expect(err).toBeDefined()
    expect(err?.upstreamType).toBe("tool_args_runaway")
    expect(err?.retryable).toBe(true)
    const cause = err?.cause as Tagged
    expect(cause.streamErrorType).toBe("tool_args_runaway")
    expect(cause.errorClass).toBe("transient")
    expect(cause.codePoints).toEqual(["U+200B", "U+FEFF"])
    expect(CF.test(cause.message)).toBe(false)
    expect(box.n).toBeLessThan(total)
    // The held-back text never goes out as a delta.
    expect(events.some((e) => e.type === "tool_use_input_delta")).toBe(false)
  })

  it("guards a strict call whose only text is function_call_arguments.done", async () => {
    const noise = "\u200b\ufeff".repeat(100)
    const args = `{"action":"start","id":"1a${noise}"}`
    const events = await collect(
      list([
        CREATED,
        ADDED,
        {
          type: "response.function_call_arguments.done",
          output_index: 0,
          item_id: "fc_1",
          arguments: args,
        },
      ] as OpenAIResponsesEvent[]),
    )
    expect(lastError(events)?.upstreamType).toBe("tool_args_runaway")
  })

  it("guards a done text that differs from clean deltas", async () => {
    // 4 KB of the 009 pairs inside the ID, only in the done text.
    const noise = "\u200b\ufeff".repeat(2048)
    const events = await collect(
      list([
        CREATED,
        ADDED,
        delta('{"action":"start",'),
        delta('"id":"1a"}'),
        doneArgs(`{"action":"start","id":"1a${noise}"}`),
        ITEM_DONE,
        COMPLETED,
      ] as OpenAIResponsesEvent[]),
    )
    const err = lastError(events)
    expect(err?.upstreamType).toBe("tool_args_runaway")
    expect(err?.retryable).toBe(true)
    const cause = err?.cause as Tagged | undefined
    expect(cause?.streamErrorType).toBe("tool_args_runaway")
    expect(events.some((e) => e.type === "tool_use_stop")).toBe(false)
  })

  it("does not rescan a done text that equals the deltas", async () => {
    const spy = spyOn(guardModule, "createToolArgGuard")
    try {
      const events = await collect(
        list([
          CREATED,
          ADDED,
          delta('{"action":"start",'),
          delta('"id":"1a"}'),
          doneArgs('{"action":"start","id":"1a"}'),
          ITEM_DONE,
          COMPLETED,
        ] as OpenAIResponsesEvent[]),
      )
      // One guard for the deltas, and no fresh guard for the done text.
      expect(spy).toHaveBeenCalledTimes(1)
      expect(events.some((e) => e.type === "stream_error")).toBe(false)
      expect(events.find((e) => e.type === "tool_use_stop")).toMatchObject({
        input: { action: "start", id: "1a" },
      })
    } finally {
      spy.mockRestore()
    }
  })

  it("leaves a clean strict call alone", async () => {
    const events = await collect(
      list([
        CREATED,
        ADDED,
        delta('{"action":"start",'),
        delta('"id":"1a"}'),
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "function_call",
            id: "fc_1",
            call_id: "call_1",
            name: "Task",
            arguments: "",
          },
        },
        { type: "response.completed", response: { id: "resp_x", status: "completed" } },
      ] as OpenAIResponsesEvent[]),
    )
    expect(events.some((e) => e.type === "stream_error")).toBe(false)
    const stop = events.find((e) => e.type === "tool_use_stop")
    expect(stop).toMatchObject({ input: { action: "start", id: "1a" } })
  })

  it("does not guard a non-strict call: the core assembler guards its deltas", async () => {
    const noise = "\u200b\ufeff".repeat(100)
    const events = await collect(
      list([CREATED, ADDED, delta(`{"id":"1a${noise}`)] as OpenAIResponsesEvent[]),
      new Map(),
    )
    expect(events.some((e) => e.type === "tool_use_input_delta")).toBe(true)
    expect(lastError(events)?.upstreamType).toBe("stream_closed_without_terminal")
  })
})

/** A strict map with the core file and shell tools. */
const STRICT_CORE = new Map<string, unknown>([
  ["Write", { type: "object" }],
  ["Bash", { type: "object" }],
])

/** 300 KB, over the 256 KB default cap. */
const BIG = 300 * 1024
const CHUNK = 16 * 1024

/** Text of `size` bytes or more, built from `line` repeated. */
function textOf(line: string, size: number): string {
  return line.repeat(Math.ceil(size / line.length))
}

/** One strict call of `tool` with `args`, streamed in 16 KB deltas, then done and completed. */
function strictCall(tool: string, args: string): OpenAIResponsesEvent[] {
  const item = { type: "function_call", id: "fc_1", call_id: "call_1", name: tool, arguments: "" }
  const deltas: OpenAIResponsesEvent[] = []
  for (let i = 0; i < args.length; i += CHUNK) deltas.push(delta(args.slice(i, i + CHUNK)))
  return [
    CREATED,
    { type: "response.output_item.added", output_index: 0, item },
    ...deltas,
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_x", status: "completed" } },
  ] as OpenAIResponsesEvent[]
}

describe("translateOpenAIResponsesStream runaway guard (per-tool limits)", () => {
  it("lets a strict Write of 300 KB of normal text complete", async () => {
    const content = textOf("const value = computeSomething(input, 42)\n", BIG)
    const args = JSON.stringify({ file_path: "/w/big.ts", content })
    expect(args.length).toBeGreaterThan(256 * 1024)
    const events = await collect(list(strictCall("Write", args)), STRICT_CORE)
    expect(events.some((e) => e.type === "stream_error")).toBe(false)
    const stop = events.find((e) => e.type === "tool_use_stop")
    expect(stop).toMatchObject({ input: { file_path: "/w/big.ts", content } })
  })

  it("lets a strict Write of 300 KB with long indents and dash rules complete", async () => {
    const block = `${" ".repeat(80)}return x\n// ${"-".repeat(300)}\n`
    const content = textOf(block, BIG)
    const args = JSON.stringify({ file_path: "/w/indent.ts", content })
    const events = await collect(list(strictCall("Write", args)), STRICT_CORE)
    expect(events.some((e) => e.type === "stream_error")).toBe(false)
    expect(events.find((e) => e.type === "tool_use_stop")).toMatchObject({
      input: { file_path: "/w/indent.ts", content },
    })
  })

  it("trips the bytes rule on a strict Bash call over 256 KB", async () => {
    // Each part has its own number, so the `loop` rule does not trip first.
    let command = ""
    for (let i = 0; command.length < BIG; i++) command += `echo part ${i} && `
    const args = JSON.stringify({ command })
    const events = await collect(list(strictCall("Bash", args)), STRICT_CORE)
    const err = lastError(events)
    expect(err?.upstreamType).toBe("tool_args_runaway")
    const cause = err?.cause as Tagged & { rule?: string; tool?: string }
    expect(cause.streamErrorType).toBe("tool_args_runaway")
    expect(cause.rule).toBe("bytes")
    expect(cause.tool).toBe("Bash")
    expect(events.some((e) => e.type === "tool_use_stop")).toBe(false)
  })
})
