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
import {
  createToolArgGuard,
  type ToolArgScanner,
} from "@minimal-agent/core/plugin-api/llm/tool-arg-guard"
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

describe("Responses argument stream boundaries", () => {
  const capped = {
    type: "response.incomplete",
    response: {
      id: "r",
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
    },
  }
  for (const terminal of [COMPLETED, capped]) {
    it(`does not read past ${terminal.type}`, async () => {
      let readStray = false
      async function* source() {
        yield CREATED
        yield terminal
        readStray = true
        yield delta("private")
        yield { type: "error", message: "unexpected" }
      }
      const events = await collect(source())
      expect(readStray).toBe(false)
      expect(events.slice(1)).toMatchObject([
        { type: "message_delta", stopReason: terminal === capped ? "max_tokens" : "end_turn" },
        { type: "message_stop" },
      ])
    })
  }

  for (const strict of [true, false]) {
    const schemas = strict ? STRICT : new Map<string, unknown>()
    const itemDone = (args: string) => ({ ...ITEM_DONE, item: { ...ADDED.item, arguments: args } })
    for (const [name, start, chunk] of [
      ["duplicate item", [ADDED, ITEM_DONE], itemDone],
      [
        "conflicting item",
        [ADDED],
        (args: string) => ({ ...itemDone(args), item: { ...itemDone(args).item, id: "other" } }),
      ],
      ["unmatched item", [], itemDone],
      ["delta after arguments.done", [ADDED, doneArgs("{}")], delta],
      ["unmatched delta", [], delta],
      ["unmatched done", [], doneArgs],
      ["late delta", [ADDED, ITEM_DONE], delta],
      ["late done", [ADDED, ITEM_DONE], doneArgs],
      ["late delta after explicit input", [ADDED, itemDone("{}")], delta],
      ["late done after explicit input", [ADDED, itemDone("{}")], doneArgs],
      ["repeated done", [ADDED, doneArgs("{}")], doneArgs],
    ] as const) {
      it(`bounds ${name} including empty events, strict=${strict}`, async () => {
        for (const text of ["", "{}", " ".repeat(64)]) {
          let sent = 0
          async function* source() {
            yield CREATED
            yield* start
            while (sent++ < 1100) yield chunk(text)
            yield COMPLETED
          }
          const events = await collect(source(), schemas)
          expect(sent).toBeLessThanOrEqual(1025)
          expect(lastError(events)).toMatchObject({ retryable: false })
        }
      })

      it(`guards discarded ${name} text without disclosure, strict=${strict}`, async () => {
        const bad = chunk(`{"private":"${"\u200b".repeat(100)}"}`)
        const events = await collect(list([CREATED, ...start, bad, COMPLETED]), schemas)
        const error = lastError(events)
        expect(error).toMatchObject({ retryable: false })
        expect(String(error?.cause)).not.toContain("private")
        expect(JSON.stringify(events)).not.toContain("private")
      })
    }

    it(`allows 1024 discarded events across event types, strict=${strict}`, async () => {
      const extras = Array.from({ length: 512 }, () => [ITEM_DONE, delta("")]).flat()
      const wire = [CREATED, ADDED, ITEM_DONE, ...extras]
      const events = await collect(list([...wire, COMPLETED]), schemas)
      expect(events.at(-1)?.type).toBe("message_stop")
      expect(events.filter((e) => e.type === "tool_use_stop")).toHaveLength(1)
      const over = await collect(list([...wire, doneArgs(""), COMPLETED]), schemas)
      expect(lastError(over)).toMatchObject({ retryable: false })
    })

    it(`accepts 33 matched empty deltas before final input, strict=${strict}`, async () => {
      const empty = Array.from({ length: 33 }, () => delta(""))
      const wire = [CREATED, ADDED, ...empty, itemDone('{"n":1}'), COMPLETED]
      const events = await collect(list(wire), schemas)
      expect(events.find((e) => e.type === "tool_use_stop")?.input).toEqual({ n: 1 })
      expect(events.at(-1)?.type).toBe("message_stop")
    })

    it(`bounds matched empty deltas at 1024, strict=${strict}`, async () => {
      const empty = Array.from({ length: 1024 }, () => delta(""))
      const end = [ITEM_DONE, COMPLETED]
      for (const start of [[], [doneArgs("{}")]]) {
        const wire = [CREATED, ADDED, ...start, ...empty]
        const events = await collect(list([...wire, ...end]), schemas)
        expect(events.at(-1)?.type).toBe("message_stop")
        const over = await collect(list([...wire, delta(""), ...end]), schemas)
        expect(lastError(over)).toMatchObject({ retryable: false })
      }
    })

    it(`counts empty deltas per call separately from discarded events, strict=${strict}`, async () => {
      const second = { ...ADDED, output_index: 1 }
      const empty = Array.from({ length: 1024 }, () => [
        delta(""),
        { ...delta(""), output_index: 1 },
      ]).flat()
      const late = Array.from({ length: 1023 }, () => delta(""))
      const wire = [CREATED, ADDED, second, ...empty, delta("{}"), doneArgs("{}"), ...late]
      const end = [ITEM_DONE, ITEM_DONE, { ...ITEM_DONE, output_index: 1 }, COMPLETED]
      const events = await collect(list([...wire, ...end]), schemas)
      expect(events.at(-1)?.type).toBe("message_stop")
      const over = await collect(list([...wire, doneArgs(""), ...end]), schemas)
      expect(lastError(over)).toMatchObject({ retryable: false })
    })

    it(`allows one normal echo on each call of a large batch, strict=${strict}`, async () => {
      const calls = Array.from({ length: 64 }, (_, output_index) => [
        { ...ADDED, output_index },
        { ...delta(""), output_index },
        { ...delta("{}"), output_index },
        { ...doneArgs("{}"), output_index },
        { ...ITEM_DONE, output_index },
      ])
      const events = await collect(list([CREATED, ...calls.flat(), COMPLETED]), schemas)
      expect(events.filter((e) => e.type === "tool_use_input_delta")).toHaveLength(64)
      expect(events.at(-1)?.type).toBe("message_stop")
    })
  }
})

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

  it.serial("does not rescan a done text that equals the deltas", async () => {
    // Spy on the scan of the shared scanner class, not on the module export.
    // After a test file boots the core plugin host, this file can hold a
    // different module object than `response-stream.ts`. The class is the same.
    const scanner = Object.getPrototypeOf(createToolArgGuard({ tool: "Task" })) as ToolArgScanner
    const spy = spyOn(scanner, "push")
    const deltas = ['{"action":"start",', '"id":"1a"}']
    try {
      const events = await collect(
        list([
          CREATED,
          ADDED,
          ...deltas.map(delta),
          doneArgs(deltas.join("")),
          ITEM_DONE,
          COMPLETED,
        ] as OpenAIResponsesEvent[]),
      )
      // One scan for each delta, and no scan of the done text by any guard.
      expect(spy.mock.calls).toEqual(deltas.map((text) => [text]))
      expect(spy.mock.contexts[1]).toBe(spy.mock.contexts[0])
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
  it("guards a non-strict replacement that the assembler will not see as a delta", async () => {
    const args = JSON.stringify({ id: "private" + "\u200b".repeat(100) })
    const wire = [CREATED, ADDED, delta("{}"), doneArgs(args), ITEM_DONE, COMPLETED]
    const events = await collect(list(wire), new Map())
    expect(lastError(events)?.upstreamType).toBe("tool_args_runaway")
    expect(JSON.stringify(events)).not.toContain("private")
    expect(events.some((e) => e.type === "tool_use_stop")).toBe(false)
  })

  for (const name of ["Write", "Edit"]) {
    it(`keeps ${name} limits for replacement arguments and late events`, async () => {
      const args = JSON.stringify({ content: "x".repeat(BIG) })
      const item = { ...ADDED.item, name }
      const wire = [
        CREATED,
        { ...ADDED, item },
        delta("{}"),
        doneArgs(args),
        { ...ITEM_DONE, item },
        doneArgs(args),
        COMPLETED,
      ]
      for (const schemas of [new Map([[name, { type: "object" }]]), new Map<string, unknown>()]) {
        const events = await collect(list(wire), schemas)
        expect(events.find((e) => e.type === "tool_use_stop")?.input).toEqual(JSON.parse(args))
        expect(events.at(-1)?.type).toBe("message_stop")
      }
    })
  }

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
