/**
 * One matrix for the four Responses translators: provider errors, invalid and
 * unclosed function calls, and done items with no id.
 *
 * @module tests/responses-copies/response-stream.test
 */

import { describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"

import { replay, TRANSLATORS } from "./copies.ts"

const CREATED = { type: "response.created", response: { id: "r", model: "m" } }
const COMPLETED = { type: "response.completed", response: { id: "r", status: "completed" } }
const CAPPED = {
  type: "response.incomplete",
  response: { id: "r", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
}

interface CallOptions {
  /** The text of the done item. `undefined` omits the field. */
  args?: string
  /** `undefined` omits the field. */
  status?: string | null
  /** Argument deltas to stream before the done item. */
  deltas?: string[]
  /** Fields that replace the ids of the done item. */
  doneIds?: { id?: string; call_id?: string }
  /** Fields that replace the ids of the added item. */
  addedIds?: { id?: string; call_id?: string }
}

function added(index: number, ids?: CallOptions["addedIds"]) {
  const item = {
    type: "function_call",
    name: "Test",
    ...(ids ?? { id: `fc_${index}`, call_id: `call_${index}` }),
  }
  return { type: "response.output_item.added", output_index: index, item }
}

function call(index: number, o: CallOptions) {
  const item = {
    type: "function_call",
    name: "Test",
    ...(o.doneIds ?? { id: `fc_${index}`, call_id: `call_${index}` }),
    ...(o.args === undefined ? {} : { arguments: o.args }),
    ...(o.status === undefined ? {} : { status: o.status }),
  }
  return [
    added(index, o.addedIds),
    ...(o.deltas ?? []).map((delta) => ({
      type: "response.function_call_arguments.delta",
      output_index: index,
      item_id: `fc_${index}`,
      delta,
    })),
    { type: "response.output_item.done", output_index: index, item },
  ]
}

const ofType = <T extends CanonicalEvent["type"]>(events: CanonicalEvent[], type: T) =>
  events.filter((e): e is Extract<CanonicalEvent, { type: T }> => e.type === type)

const stops = (events: CanonicalEvent[]) =>
  ofType(events, "tool_use_stop").map((e) => [e.index, e.input])

/** One non-retryable error ends the stream, with no argument text in it. */
function expectNotRun(events: CanonicalEvent[]) {
  const errors = ofType(events, "stream_error")
  expect(errors).toHaveLength(1)
  expect(events.at(-1)).toBe(errors[0]!)
  expect(errors[0]).toMatchObject({ retryable: false })
  expect(errors[0]?.upstreamType).toBeUndefined()
  expect(String(errors[0]?.cause)).toContain("not run")
  expect(String(errors[0]?.cause)).not.toContain("private")
  expect(ofType(events, "message_stop")).toHaveLength(0)
}

/** The output limit: core discards the batch and asks for a continuation. */
function expectTruncatedBatch(events: CanonicalEvent[]) {
  expect(ofType(events, "stream_error")).toHaveLength(0)
  expect(ofType(events, "message_delta")).toMatchObject([
    { stopReason: "max_tokens", truncatedToolBatch: true },
  ])
  expect(events.at(-1)?.type).toBe("message_stop")
}

for (const [provider, translate] of TRANSLATORS) {
  const run = (...events: Array<{ type: string }>) => replay(translate, [CREATED, ...events])

  describe(`${provider}: provider errors end the stream once`, () => {
    for (const [code, category, retryable] of [
      ["rate_limit_exceeded", "rate_limit", true],
      ["server_error", "overloaded", true],
      ["insufficient_quota", "billing", false],
      ["not_a_known_code", "unknown", false],
      [null, "unknown", false],
    ] as const) {
      it(`flat error, code ${code}`, async () => {
        const flat = { type: "error", code, message: "Test message", param: null }
        const events = await run(flat)
        expect(events).toHaveLength(2)
        const [err] = ofType(events, "stream_error")
        expect(err).toMatchObject({ category, retryable })
        expect(String(err?.cause)).toContain(`${code ?? "unknown"}: Test message`)
      })
    }

    it("nested error fields win over flat ones, and later events are ignored", async () => {
      const events = await run(
        ...call(0, { args: "{}" }),
        {
          type: "error",
          code: "server_error",
          message: "outer",
          error: { code: "invalid_api_key", message: "inner" },
        } as { type: string },
        COMPLETED,
      )
      expect(stops(events)).toEqual([[0, {}]])
      const errors = ofType(events, "stream_error")
      expect(errors).toMatchObject([{ category: "auth", retryable: false }])
      expect(String(errors[0]?.cause)).toContain("inner")
      expect(String(errors[0]?.cause)).not.toContain("outer")
      expect(events.at(-1)).toBe(errors[0]!)
    })

    it("response.failed is the last event, also after an invalid call", async () => {
      const failed = {
        type: "response.failed",
        response: { id: "r", status: "failed", error: { code: "insufficient_quota" } },
      }
      const events = await run(...call(0, { args: "{}", status: "incomplete" }), failed)
      expect(stops(events)).toEqual([])
      expect(ofType(events, "stream_error")).toMatchObject([{ category: "billing" }])
      expect(events.at(-1)?.type).toBe("stream_error")
    })
  })

  describe(`${provider}: an invalid call never runs`, () => {
    for (const [name, bad] of [
      ["cut JSON", { args: '{"private":', status: "completed" }],
      ["cut JSON, status absent", { args: '{"private":' }],
      ["cut JSON only in the deltas", { deltas: ['{"private"', ":"] }],
      ["an array", { args: '["private"]', status: "completed" }],
      ["a string", { args: '"private"', status: "completed" }],
      ["JSON null", { args: "null", status: "completed" }],
      ["status incomplete", { args: '{"private":1}', status: "incomplete" }],
      ["status in_progress", { args: '{"private":1}', status: "in_progress" }],
    ] as const satisfies ReadonlyArray<readonly [string, CallOptions]>) {
      const options: CallOptions = { ...bad }
      // A completed call comes first: it must not hide the invalid one.
      const items = [...call(0, { args: "{}" }), ...call(1, options)]

      it(`${name}, response.completed`, async () => {
        const events = await run(...items, COMPLETED)
        expect(stops(events)).toEqual([[0, {}]])
        expectNotRun(events)
      })
      it(`${name}, max_output_tokens`, async () => {
        const events = await run(...items, CAPPED)
        expect(stops(events)).toEqual([[0, {}]])
        expectTruncatedBatch(events)
      })
      it(`${name}, EOF`, async () => {
        const events = await run(...items)
        expect(stops(events)).toEqual([[0, {}]])
        expectNotRun(events)
      })
    }
  })

  describe(`${provider}: a call with no done item`, () => {
    const items = [...call(0, { args: "{}" }), added(1)]

    it("response.completed reports that the tools were not run", async () => {
      const events = await run(...items, COMPLETED)
      expect(stops(events)).toEqual([[0, {}]])
      expectNotRun(events)
    })
    it("max_output_tokens marks the batch as truncated", async () => {
      const events = await run(...items, CAPPED)
      expect(stops(events)).toEqual([[0, {}]])
      expectTruncatedBatch(events)
    })
    it("EOF stays a retryable transport error", async () => {
      const events = await run(...items)
      expect(stops(events)).toEqual([[0, {}]])
      expect(ofType(events, "stream_error")).toMatchObject([
        { retryable: true, upstreamType: "stream_closed_without_terminal" },
      ])
    })
  })

  describe(`${provider}: a valid call still runs`, () => {
    for (const [name, good, input] of [
      ["status completed", { args: '{"a":1}', status: "completed" }, { a: 1 }],
      ["status null", { args: '{"a":1}', status: null }, { a: 1 }],
      ["status absent", { args: '{"a":1}' }, { a: 1 }],
      ["arguments absent, no deltas", {}, {}],
      ["arguments empty, no deltas", { args: "" }, {}],
      ["arguments absent, deltas complete", { deltas: ['{"a"', ":1}"] }, { a: 1 }],
      [
        "done item with only call_id",
        { args: '{"a":1}', doneIds: { call_id: "call_0" } },
        { a: 1 },
      ],
      ["done item with no id at all", { args: '{"a":1}', doneIds: {} }, { a: 1 }],
      ["added item with no id", { args: '{"a":1}', addedIds: { call_id: "call_0" } }, { a: 1 }],
    ] as const) {
      const items = call(0, good as CallOptions)

      it(`${name}, response.completed`, async () => {
        const events = await run(...items, COMPLETED)
        expect(stops(events)).toEqual([[0, input]])
        expect(ofType(events, "stream_error")).toHaveLength(0)
        expect(ofType(events, "message_delta")).toMatchObject([{ stopReason: "tool_use" }])
      })
      it(`${name}, max_output_tokens`, async () => {
        const events = await run(...items, CAPPED)
        expect(stops(events)).toEqual([[0, input]])
        const [delta] = ofType(events, "message_delta")
        expect(delta?.stopReason).toBe("max_tokens")
        expect(delta?.truncatedToolBatch).toBeUndefined()
      })
      it(`${name}, EOF`, async () => {
        const events = await run(...items)
        expect(stops(events)).toEqual([[0, input]])
        expect(ofType(events, "stream_error")).toMatchObject([
          { retryable: true, upstreamType: "stream_closed_without_terminal" },
        ])
      })
    }

    it("done items with no id close their own calls by output_index", async () => {
      const [, first] = call(0, { args: '{"n":0}', doneIds: {} })
      const [, second] = call(1, { args: '{"n":1}', doneIds: {} })
      const events = await run(added(0), added(1), second!, first!, COMPLETED)
      expect(stops(events)).toEqual([
        [1, { n: 1 }],
        [0, { n: 0 }],
      ])
      expect(events.at(-1)?.type).toBe("message_stop")
    })

    // One known field contradicts the open call (fc_0, call_0, Test).
    for (const [name, item] of [
      ["call_id", { id: "fc_0", call_id: "call_9", name: "Test" }],
      ["id", { id: "fc_9", call_id: "call_0", name: "Test" }],
      ["name, with no ids", { name: "Other" }],
      ["name, with the same ids", { id: "fc_0", call_id: "call_0", name: "Other" }],
    ] as const) {
      const done = {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "function_call", arguments: '{"private":1}', ...item },
      }
      it(`a done item with a different ${name} never closes the call`, async () => {
        const completed = await run(added(0), done, COMPLETED)
        expect(stops(completed)).toEqual([])
        expectNotRun(completed)
        const capped = await run(added(0), done, CAPPED)
        expect(stops(capped)).toEqual([])
        expectTruncatedBatch(capped)
        const eof = await run(added(0), done)
        expect(stops(eof)).toEqual([])
        expectNotRun(eof)
      })
    }

    it("two calls with one call_id close by output_index", async () => {
      const ids = { call_id: "same" }
      const [, first] = call(0, { args: '{"n":0}', doneIds: ids })
      const [, second] = call(1, { args: '{"n":1}', doneIds: ids })
      const events = await run(added(0, ids), added(1, ids), second!, first!, COMPLETED)
      expect(stops(events)).toEqual([
        [1, { n: 1 }],
        [0, { n: 0 }],
      ])
    })

    it("two open calls that a done item cannot tell apart never run", async () => {
      const [, done] = call(0, { args: '{"private":1}', doneIds: { call_id: "same" } })
      const twice = (a: CallOptions["addedIds"], b: CallOptions["addedIds"]) =>
        run(added(0, a), added(0, b), done!, COMPLETED)
      expectNotRun(await twice({ id: "fc_a", call_id: "same" }, { id: "fc_b", call_id: "same" }))
      expectNotRun(await twice({ call_id: "same" }, { call_id: "same" }))
    })

    it("a done item of a different call does not close the open one", async () => {
      const other = call(0, { args: "{}", doneIds: { id: "fc_9", call_id: "call_9" } })
      const events = await run(...other, COMPLETED)
      expect(stops(events)).toEqual([])
      expectNotRun(events)
    })
  })
}
