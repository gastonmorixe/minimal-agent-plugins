/**
 * Astra Task incident (SPEC phase 1, Acceptance 2 to 4): sanitized captures
 * go through the real adapter stream parser, the core stream assembler, and
 * one `buildTestCore` round with the real Task handler.
 *
 * Expected after the fix (PLAN section 0 names):
 * 1. A noisy ID (`"1a' "`, `"1b  "`, `"2a."`) starts or finishes the task,
 *    with one `input-repaired` tag on the tool result.
 * 2. `remove` with a noisy ID fails, with a `tool-input-hint` tag.
 * 3. The runaway streams (OpenAI and Anthropic) throw a `tool_args_runaway`
 *    error before the end of the fixture, and core retries once with a note.
 * 4. No raw `Cf` character reaches a tool result.
 * 5. A provider that repeats text gets one retry with the real
 *    `output-runaway` note, and a second runaway stops the turn.
 *
 * @module tests/astra-task/cross-provider.test
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"

import { createAgentContext } from "@minimal-agent/core/host/agent-context"
import { getSessionId } from "@minimal-agent/core/host/session-id"
import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import { parseSse } from "@minimal-agent/core/plugin-api/utils/sse-parser"
import { buildTestCore } from "@minimal-agent/core/testing/test-core"

import { translateAnthropicStream } from "../../ma-llm-anthropic-plugin/response-stream.ts"
import { translateOpenAIResponsesStream } from "../../ma-llm-openai-plugin/responses/response-stream.ts"
import { strictToolSchemas } from "../../ma-llm-openai-plugin/responses/strict-tools.ts"
import { TaskStore } from "../../ma-tasks-plugin/lib/store.ts"
import { assembleStreamedResponse } from "../../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"
import { pluginSideband } from "../support/sideband.ts"

const PLUGINS = resolve(import.meta.dir, "../..")
const SID = getSessionId()
const CF = /\p{Cf}/u
const sb = await pluginSideband()
const RUNAWAY_NOTE = /tool-args-runaway/
const SEED_TASKS = [
  { title: "One", children: ["A", "B", "C"] },
  { title: "Two", children: ["A"] },
]

type Json = Record<string, unknown>
type Block = { type: string; tool_use_id?: string; is_error?: boolean; isError?: boolean }
type Reply = () => AsyncGenerator<string, unknown, undefined>

let root: string
let loader: PluginLoader
let taskSchema: unknown
const prevEnv = { ...process.env }

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "astra-task-"))
  const embedded = join(root, "plugins")
  mkdirSync(embedded)
  // ma-turn-recovery-plugin gives the runaway note text for the core retry.
  const dirs = [
    "ma-sideband-plugin",
    "ma-core-tools-plugin",
    "ma-tasks-plugin",
    "ma-turn-recovery-plugin",
  ]
  for (const dir of dirs) {
    symlinkSync(join(PLUGINS, dir), join(embedded, dir))
  }
  process.env.MINIMAL_AGENT_CONFIG = join(root, "no-config.jsonc")
  const none = join(root, "none")
  loader = await PluginLoader.load({
    roots: { embedded: [embedded], user: [none], project: [none] },
    logger: () => {},
    agent: createAgentContext({
      sessionId: SID,
      pid: process.pid,
      model: "test-model",
      version: "0",
    }),
  })
  const raw = JSON.parse(readFileSync(join(PLUGINS, "ma-tasks-plugin/manifest.json"), "utf-8")) as {
    headless: { tools: { trigger: { tool?: { name?: string; input_schema?: unknown } } }[] }
  }
  taskSchema = raw.headless.tools.find((t) => t.trigger.tool?.name === "Task")?.trigger.tool
    ?.input_schema
})

beforeEach(() => {
  // A fresh board for each test: the Task store lives under HOME.
  const home = mkdtempSync(join(root, "home-"))
  process.env.HOME = home
  process.env.MINIMAL_AGENT_HOME = home
})

afterAll(() => {
  for (const k of Object.keys(process.env)) if (!(k in prevEnv)) delete process.env[k]
  Object.assign(process.env, prevEnv)
  rmSync(root, { recursive: true, force: true })
})

function fixture(rel: string): string {
  return readFileSync(join(PLUGINS, rel), "utf-8")
}

function sse(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text)
  return new ReadableStream({
    start(c) {
      c.enqueue(bytes)
      c.close()
    },
  })
}

/** Count the SSE events that the parser gives, to see where a stream stops. */
function counted<T>(src: AsyncIterable<T>, box: { n: number }): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      for await (const ev of src) {
        box.n++
        yield ev
      }
    },
  }
}

/**
 * The captures came from a strict Task tool: the arguments hold `null` for
 * each unused optional property. The real manifest schema converts to strict
 * (`strictToolSchemas` drops the `x-ma-` keys), so the translator gets the
 * real strict map and removes those nulls before the handler.
 */
function openai(text: string, box = { n: 0 }): AsyncIterable<CanonicalEvent> {
  const strict = strictToolSchemas([{ name: "Task", inputSchema: taskSchema }])
  return translateOpenAIResponsesStream(counted(parseSse(sse(text)), box) as never, strict)
}

test("the real Task manifest schema is in the strict map", () => {
  const strict = strictToolSchemas([{ name: "Task", inputSchema: taskSchema }])
  expect(strict.has("Task")).toBe(true)
  expect(strict.get("Task")).toBe(taskSchema)
})

function anthropic(text: string, box = { n: 0 }): AsyncIterable<CanonicalEvent> {
  return translateAnthropicStream(counted(parseSse(sse(text)), box) as never)
}

function sseCount(text: string): number {
  return text.split("\n").filter((l) => l.startsWith("data:")).length
}

/** Drain the assembler. Give the thrown error, or null. */
async function assembleError(events: AsyncIterable<CanonicalEvent>): Promise<Json | null> {
  try {
    const gen = assembleStreamedResponse(events)
    while (!(await gen.next()).done) {
      // drain
    }
    return null
  } catch (err) {
    return err as Json
  }
}

const seed: Reply = async function* () {
  return {
    blocks: [
      {
        type: "tool_use",
        id: "call-seed",
        name: "Task",
        input: { action: "add_many", tasks: SEED_TASKS },
      },
    ],
    text: "",
    stopReason: "tool_use",
    usage: { input_tokens: 1, output_tokens: 1 },
  }
}

function fromStream(events: () => AsyncIterable<CanonicalEvent>): Reply {
  return async function* () {
    return yield* assembleStreamedResponse(events())
  }
}

/** Run one turn: the scripted replies, then "done". Give the requests and the outcome. */
async function runTurnFull(script: Reply[]): Promise<{ sent: Json[]; outcome: string }> {
  const sent: Json[] = []
  let round = 0
  const sendFn = async function* (opts: Json): AsyncGenerator<string, unknown, undefined> {
    sent.push(JSON.parse(JSON.stringify({ messages: opts.messages })))
    const reply = script[round++]
    if (reply) return yield* reply()
    return {
      blocks: [{ type: "text", text: "done" }],
      text: "done",
      stopReason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    }
  }
  const core = await buildTestCore({
    auth: { type: "api-key", token: "t" },
    sendFn: sendFn as never,
    loader,
    retry: { clock: { now: () => 0, sleep: async () => {} } },
  } as never)
  const gen = core.run("go")
  let step = await gen.next()
  while (!step.done) step = await gen.next()
  return { sent, outcome: step.value.outcome }
}

/** The requests of {@link runTurnFull}. */
async function runTurn(script: Reply[]): Promise<Json[]> {
  return (await runTurnFull(script)).sent
}

/** Every tool_result block of every captured request, by tool_use_id (last wins). */
function results(sent: Json[]): Map<string, Block> {
  const out = new Map<string, Block>()
  for (const req of sent) {
    for (const m of req.messages as { content: unknown }[]) {
      if (!Array.isArray(m.content)) continue
      for (const b of m.content as Block[]) {
        if (b.type === "tool_result" && b.tool_use_id) out.set(b.tool_use_id, b)
      }
    }
  }
  return out
}

/** Remove each `cache_control` key at each depth. */
function noCacheControl(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(noCacheControl)
  if (!v || typeof v !== "object") return v
  return Object.fromEntries(
    Object.entries(v).flatMap(([k, x]) => (k === "cache_control" ? [] : [[k, noCacheControl(x)]])),
  )
}

/** Each content block of each message, in order, with its role. */
function blocksOf(messages: unknown[]): unknown[] {
  return messages.flatMap((m) => {
    const { role, content } = m as { role: unknown; content: unknown }
    const list = Array.isArray(content) ? content : [{ type: "text", text: content }]
    return list.map((block: unknown) => ({ role, block }))
  })
}

const isError = (b: Block | undefined) => b?.is_error === true || b?.isError === true

/** Each string in `v`, at each depth, joined by a line feed. */
function textOf(v: unknown): string {
  if (typeof v === "string") return v
  if (Array.isArray(v)) return v.map(textOf).join("\n")
  if (!v || typeof v !== "object") return ""
  return Object.values(v).map(textOf).join("\n")
}

/** The count of sideband nodes of `kind` in the text of a tool_result block. */
const tagCount = (b: Block | undefined, kind: string): number =>
  sb.find(textOf(b), { kinds: [kind] }).length

function expectRepaired(sent: Json[], callId: string): void {
  const r = results(sent)
  expect(isError(r.get("call-seed"))).toBe(false)
  const b = r.get(callId)
  expect(b).toBeDefined()
  const text = JSON.stringify(b)
  expect(isError(b)).toBe(false)
  expect(tagCount(b, "input-repaired")).toBe(1)
  expect(CF.test(text)).toBe(false)
}

describe("astra Task IDs through the OpenAI Responses parser", () => {
  test("control: clean 1a (attempt 011) finishes with no repair tag", async () => {
    const sent = await runTurn([
      seed,
      fromStream(() => openai(fixture("ma-llm-openai-plugin/fixtures/astra-clean-1a.sse"))),
    ])
    const b = results(sent).get("call_astra_011_0")
    expect(isError(b)).toBe(false)
    expect(b).toBeDefined()
    expect(tagCount(b, "input-repaired")).toBe(0)
  })

  test("apostrophe ID (attempt 004) starts 1a with one input-repaired tag", async () => {
    const sent = await runTurn([
      seed,
      fromStream(() => openai(fixture("ma-llm-openai-plugin/fixtures/astra-004-apostrophe.sse"))),
    ])
    expectRepaired(sent, "call_astra_004_0")
  })

  test("two spaces and period (545cdb40) finish 1b and 2a with one tag each", async () => {
    const sent = await runTurn([
      seed,
      fromStream(() =>
        openai(fixture("ma-llm-openai-plugin/fixtures/astra-545cdb40-spaces-period.sse")),
      ),
    ])
    expectRepaired(sent, "call_astra_545cdb40_0")
    expectRepaired(sent, "call_astra_545cdb40_1")
  })

  test("remove with the apostrophe ID fails with a tool-input-hint and no raw echo", async () => {
    const text = fixture("ma-llm-openai-plugin/fixtures/astra-004-apostrophe.sse").replaceAll(
      '\\"start\\"',
      '\\"remove\\"',
    )
    const sent = await runTurn([seed, fromStream(() => openai(text))])
    const b = results(sent).get("call_astra_004_0")
    const body = JSON.stringify(b)
    expect(isError(b)).toBe(true)
    expect(tagCount(b, "tool-input-hint")).toBeGreaterThan(0)
    expect(body).not.toContain("1a' ")
    expect(CF.test(body)).toBe(false)
  })
})

describe("Responses discards interrupted Task batches before dispatch", () => {
  const first = { type: "function_call", id: "fc_1", call_id: "call_first", name: "Task" }
  const second = { ...first, id: "fc_2", call_id: "call_second" }
  const start = [
    { type: "response.created", response: { id: "resp_test", model: "m" } },
    { type: "response.output_item.added", output_index: 0, item: first },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { ...first, arguments: '{"action":"done","id":"1a"}' },
    },
  ]
  const cut = [
    { type: "response.output_item.added", output_index: 1, item: second },
    {
      type: "response.output_item.done",
      output_index: 1,
      item: { ...second, status: "incomplete", arguments: '{"action":"done","id":"1b"}' },
    },
  ]
  const completed = { type: "response.completed", response: { status: "completed" } }
  const capped = {
    type: "response.incomplete",
    response: { incomplete_details: { reason: "max_output_tokens" } },
  }
  const error = { type: "error", code: "insufficient_quota", message: "No quota" }
  for (const [name, events, expected] of [
    ["complete control", [...start, completed], "done"],
    ["incomplete item before success", [...start, ...cut, completed], "todo"],
    ["token cap", [...start, ...cut, capped], "todo"],
    ["terminal error after a complete call", [...start, error], "todo"],
  ] as const) {
    test(name, async () => {
      const wire = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")
      const sent = await runTurn([seed, fromStream(() => openai(wire))])
      const store = new TaskStore(SID, { home: process.env.HOME })
      expect(store.resolve("1a")?.status).toBe(expected)
      expect(store.resolve("1b")?.status).toBe("todo")
      expect(results(sent).has("call_first")).toBe(expected === "done")
      expect(results(sent).has("call_second")).toBe(false)
    })
  }
})

describe("astra runaway tool arguments (all providers)", () => {
  const cases = [
    {
      name: "OpenAI attempt 009",
      rel: "ma-llm-openai-plugin/fixtures/astra-009-runaway-4k.sse",
      parse: openai,
    },
    {
      name: "Anthropic input_json_delta",
      rel: "ma-llm-anthropic-plugin/fixtures/astra-input-json-delta.sse",
      parse: anthropic,
    },
  ]
  for (const c of cases) {
    test(`${c.name}: the assembler throws tool_args_runaway before the stream ends`, async () => {
      const text = fixture(c.rel)
      const box = { n: 0 }
      const err = await assembleError(c.parse(text, box))
      expect(err?.streamErrorType).toBe("tool_args_runaway")
      expect(err?.errorClass).toBe("transient")
      expect(err?.codePoints).toEqual(["U+200B", "U+FEFF"])
      expect(CF.test(String(err?.message ?? ""))).toBe(false)
      expect(box.n).toBeLessThan(sseCount(text))
    })
  }

  test("OpenAI 009 in a core round: one retry, with only a runaway note added", async () => {
    const runaway = fromStream(() =>
      openai(fixture("ma-llm-openai-plugin/fixtures/astra-009-runaway-4k.sse")),
    )
    const clean = fromStream(() =>
      openai(fixture("ma-llm-openai-plugin/fixtures/astra-clean-1a.sse")),
    )
    const sent = await runTurn([seed, runaway, clean])
    // sent[1] is the request that got the runaway, sent[2] is the retry.
    const first = sent[1]?.messages as unknown[]
    const retry = sent[2]?.messages as unknown[]
    expect(RUNAWAY_NOTE.test(JSON.stringify(retry))).toBe(true)
    // Core can move the cache marker to the newest block: that is request
    // shaping, not a change of content. So compare with no `cache_control`.
    // The retry is the first request plus only the note (core can add it as a
    // block of the last user message), so compare the blocks in order.
    const firstBlocks = blocksOf(noCacheControl(first) as unknown[])
    const retryBlocks = blocksOf(noCacheControl(retry) as unknown[])
    expect(retryBlocks.slice(0, firstBlocks.length)).toEqual(firstBlocks)
    const added = retryBlocks.slice(firstBlocks.length)
    expect(added.length).toBe(1)
    expect(RUNAWAY_NOTE.test(JSON.stringify(added))).toBe(true)
    for (const b of results(sent).values()) expect(CF.test(JSON.stringify(b))).toBe(false)
  })
})

describe("runaway text output (real note text)", () => {
  /** A provider reply that repeats one short text past the core limit. */
  const repeats = fromStream(async function* (): AsyncGenerator<CanonicalEvent> {
    const usage = { inputTokens: 1, outputTokens: 1 }
    yield { type: "message_start", messageId: "msg_1", modelId: "m", initialUsage: usage }
    yield { type: "text_start", index: 0 }
    for (let i = 0; i < 300; i++) {
      yield { type: "text_delta", index: 0, text: "again ".repeat(10) }
    }
    yield { type: "text_stop", index: 0 }
    yield { type: "message_delta", stopReason: "end_turn", usage }
    yield { type: "message_stop" }
  })
  const NOTE =
    "The harness stopped the previous response: it wrote the same short text again and again for 8192 characters in a row. Its tools did not run. Continue the task, and do not write text in a loop."

  test("one retry: the request has the tag and the note, and no repeated text", async () => {
    const { sent, outcome } = await runTurnFull([repeats])
    expect(outcome).toBe("completed")
    expect(sent).toHaveLength(2)
    const first = blocksOf(noCacheControl(sent[0]?.messages) as unknown[])
    const retry = blocksOf(noCacheControl(sent[1]?.messages) as unknown[])
    expect(retry.slice(0, first.length)).toEqual(first)
    expect(retry).toHaveLength(first.length + 1)
    const { block } = retry.at(-1) as { block: { text: string } }
    const [tag] = sb.find(block.text, { kinds: ["output-runaway"] })
    expect(tag?.attrs).toEqual({ where: "text", rule: "loop", limit: "8192" })
    expect(block.text.endsWith(`\n${NOTE}`)).toBe(true)
    expect(JSON.stringify(retry)).not.toContain("again again")
  })

  test("a second runaway stops the turn", async () => {
    const { sent, outcome } = await runTurnFull([repeats, repeats])
    expect(outcome).toBe("waiting")
    expect(sent).toHaveLength(2)
  })
})
