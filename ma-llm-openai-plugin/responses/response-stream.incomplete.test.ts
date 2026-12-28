import { describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"

import { assembleStreamedResponse } from "../../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"

import { type OpenAIResponsesEvent, translateOpenAIResponsesStream } from "./response-stream.ts"

const created = { type: "response.created", response: { id: "r", model: "m" } }
const completed = { type: "response.completed", response: { id: "r", status: "completed" } }
const capped = {
  type: "response.incomplete",
  response: { id: "r", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
}

interface Identity {
  id?: string
  call_id?: string
  name?: string
}

const ids = (index: number) => ({ id: `fc_${index}`, call_id: `call_${index}` })

function added(index: number, identity: Identity = ids(index)) {
  const item = { type: "function_call", name: "Test", ...identity }
  return { type: "response.output_item.added", output_index: index, item }
}

function done(index: number, identity: Identity, args = '{"private":1}', status = "completed") {
  return {
    type: "response.output_item.done",
    output_index: index,
    item: { ...added(index, identity).item, arguments: args, status },
  }
}

function call(index: number, args: string, status = "completed") {
  return [added(index), done(index, ids(index), args, status)]
}

async function replay(events: object[], strict: boolean, frameLost?: () => boolean) {
  async function* source() {
    for (const event of events) yield event as OpenAIResponsesEvent
  }
  const out: CanonicalEvent[] = []
  const schema = { type: "object", properties: { note: { type: "string" } } }
  const schemas = strict ? new Map([["Test", schema]]) : undefined
  for await (const e of translateOpenAIResponsesStream(source(), schemas, frameLost)) out.push(e)
  return out
}

function expectNotRun(events: CanonicalEvent[]) {
  const errors = events.filter((e) => e.type === "stream_error")
  expect(errors).toHaveLength(1)
  expect(events.at(-1)).toBe(errors[0]!)
  expect(errors[0]?.retryable).toBe(false)
  expect(errors[0]?.upstreamType).toBeUndefined()
  expect(String(errors[0]?.cause)).toContain("not run")
  expect(String(errors[0]?.cause)).not.toContain("private")
  expect(events.some((e) => e.type === "message_stop")).toBe(false)
}

function expectTruncatedBatch(events: CanonicalEvent[]) {
  expect(events.some((e) => e.type === "stream_error")).toBe(false)
  expect(events.filter((e) => e.type === "message_delta")).toMatchObject([
    { stopReason: "max_tokens", truncatedToolBatch: true },
  ])
  expect(events.at(-1)?.type).toBe("message_stop")
}

const stops = (events: CanonicalEvent[]) =>
  events.filter((e) => e.type === "tool_use_stop").map((e) => [e.index, e.input])

function close(index: number, identity: Identity = {}) {
  return { ...added(index, identity), type: "response.output_item.done" }
}

const inputs = (events: CanonicalEvent[]) => events.filter((e) => e.type === "tool_use_input_delta")
const origin = { item_id: "fc_0", output_index: 0 }
const target = { item_id: "fc_0", output_index: 1 }

async function lateName(delta: string) {
  const open = { ...added(0), item: { type: "function_call", ...ids(0) } }
  const args = { type: "response.function_call_arguments.delta", ...origin, delta }
  return replay([created, open, args, close(0, ids(0)), completed], true)
}

it("emits input once when the closing item first names the strict tool", async () => {
  const events = await lateName('{"n":1}')
  expect(inputs(events)).toMatchObject([{ index: 0, partialJson: '{"n":1}' }])
  expect(stops(events)).toEqual([[0, { n: 1 }]])
})

async function assemble(events: CanonicalEvent[]) {
  async function* source() {
    yield* events
  }
  const stream = assembleStreamedResponse(source())
  let result = await stream.next()
  while (!result.done) result = await stream.next()
  return result.value
}

it("does not count a late-named tool's 169 KB input twice in the assembler", async () => {
  const input = { n: Array.from({ length: 30_000 }, (_, i) => i) }
  const result = await assemble(await lateName(JSON.stringify(input)))
  expect(result.stopReason).toBe("tool_use")
  expect(result.blocks).toMatchObject([{ type: "tool_use", input }])
})

it("does not report lost tool data when no tool was visible", async () => {
  const events = await replay([created, completed], false, () => true)
  expect(events.find((e) => e.type === "message_delta")).not.toHaveProperty("lostToolData")
})

for (const strict of [true, false]) {
  describe(`Responses argument routing, strict=${strict}`, () => {
    it("treats null item status as absent", async () => {
      const end = done(0, ids(0), "{}")
      const item = { ...end.item, status: null }
      const events = await replay([created, added(0), { ...end, item }, completed], strict)
      expect(stops(events)).toEqual([[0, {}]])
      expect(events.at(-1)?.type).toBe("message_stop")
    })

    for (const [name, text] of [
      ["object", '{"private":1}'],
      ["fragment", '{"private":'],
    ] as const) {
      it(`rejects an opening ${name} as the only argument source`, async () => {
        const start = added(0)
        const open = { ...start, item: { ...start.item, arguments: text } }
        const wire = [created, open, done(0, ids(0), "")]
        const events = await replay([...wire, completed], strict)
        expect(stops(events)).toEqual([])
        expectNotRun(events)
        expectTruncatedBatch(await replay([...wire, capped], strict))
      })
    }

    const delta = { type: "response.function_call_arguments.delta", ...origin, delta: '{"n":0}' }
    const final = { type: "response.function_call_arguments.done", ...origin, arguments: '{"n":1}' }
    for (const [name, last, n] of [
      ["arguments.done", close(0), 1],
      ["output_item.done", done(0, ids(0), '{"n":2}'), 2],
    ] as const) {
      it(`uses ${name} for stop.input without emitting an extra delta`, async () => {
        const events = await replay([created, added(0), delta, final, last, completed], strict)
        expect(stops(events)).toEqual([[0, { n }]])
        expect(events.find((e) => e.type === "tool_use_stop")?.inputSource).toBe("final")
        expect(inputs(events)).toMatchObject([
          { index: 0, partialJson: strict ? JSON.stringify({ n }) : delta.delta },
        ])
        expect(events.at(-1)?.type).toBe("message_stop")
        expect((await assemble(events)).blocks).toMatchObject([{ type: "tool_use", input: { n } }])
      })
    }

    it("assembles a corrected final object after broken deltas", async () => {
      const broken = { ...delta, delta: '{"n":' }
      const fixed = { ...final, arguments: '{"n":1,"note":null}' }
      const events = await replay([created, added(0), broken, fixed, close(0), completed], strict)
      const input = strict ? { n: 1 } : { n: 1, note: null }
      expect(inputs(events).map((e) => e.partialJson)).toEqual([
        strict ? JSON.stringify(input) : broken.delta,
      ])
      expect(stops(events)).toEqual([[0, input]])
      expect((await assemble(events)).blocks.map((b) => b.type === "tool_use" && b.input)).toEqual([
        input,
      ])
    })

    for (const [name, items] of [
      ["arguments.done", [{ ...final, arguments: "{}" }, close(0)]],
      ["output_item.done", [final, done(0, ids(0), "{}")]],
    ] as const) {
      it(`assembles explicit {} from ${name} instead of earlier input`, async () => {
        const events = await replay([created, added(0), delta, ...items, completed], strict)
        expect(events.find((e) => e.type === "tool_use_stop")?.inputSource).toBe("final")
        expect(stops(events)).toEqual([[0, {}]])
        const result = await assemble(events)
        expect(result.blocks.map((b) => b.type === "tool_use" && b.input)).toEqual([{}])
        expect(result.toolInputFaults).toBeUndefined()
      })
    }

    it("distinguishes derived input from a synthetic empty object", async () => {
      const empty = { ...final, arguments: "" }
      const wire = [created, added(0), delta, empty, close(0), ...call(1, ""), completed]
      const events = await replay(wire, strict)
      expect(events.filter((e) => e.type === "tool_use_stop")).toStrictEqual([
        { type: "tool_use_stop", index: 0, input: { n: 0 } },
        { type: "tool_use_stop", index: 1, input: {}, inputSource: "default" },
      ])
      expect(events.find((e) => e.type === "message_delta")).not.toHaveProperty("lostToolData")
      expect((await assemble(events)).toolInputFaults).toBeUndefined()
    })

    it("prevents salvage of complete calls after a lost frame, even at EOF", async () => {
      const wire = [created, added(0), delta, final, close(0), ...call(1, "{}")]
      const events = await replay([...wire, completed], strict, () => true)
      expect(events.find((e) => e.type === "message_delta")).toMatchObject({
        stopReason: "tool_use",
        lostToolData: true,
      })
      expect(events.at(-1)?.type).toBe("message_stop")
      await expect(assemble(events)).rejects.toThrow("No call was run")
      const eof = await replay(wire, strict, () => true)
      expect(eof.at(-2)).toMatchObject({
        type: "message_delta",
        stopReason: null,
        lostToolData: true,
      })
      expect(eof.some((e) => e.type === "message_stop")).toBe(false)
      expect(eof.at(-1)).toMatchObject({
        type: "stream_error",
        retryable: true,
        category: "api",
        upstreamType: "stream_closed_without_terminal",
      })
      const result = assemble(eof)
      await expect(result).rejects.toMatchObject({
        streamErrorType: "stream_closed_without_terminal",
        attemptProgress: { completedToolCalls: 0 },
      })
      await expect(result).rejects.not.toHaveProperty("unknownProviderCode")
      await expect(result).rejects.not.toHaveProperty("code")
    })

    it("still truncates the batch at the token limit after frame loss", async () => {
      const events = await replay([created, ...call(0, "{"), capped], strict, () => true)
      expect(await assemble(events)).toMatchObject({
        stopReason: "max_tokens",
        truncatedToolBatch: true,
      })
    })

    for (const [name, start] of [
      ["initial", []],
      ["echo", [{ ...delta, delta: final.arguments }]],
      ["replacement", [delta]],
    ] as const) {
      it(`keeps ${name} arguments.done over a late delta`, async () => {
        const events = await replay(
          [created, added(0), ...start, final, delta, close(0), completed],
          strict,
        )
        expect(stops(events)).toEqual([[0, { n: 1 }]])
        expect(events.find((e) => e.type === "tool_use_stop")?.inputSource).toBe("final")
        expect(inputs(events)).toMatchObject([
          {
            index: 0,
            partialJson: !strict && name === "replacement" ? delta.delta : final.arguments,
          },
        ])
        expect(events.at(-1)?.type).toBe("message_stop")
      })
    }

    it("accepts deltas after an empty arguments.done", async () => {
      const empty = { ...final, arguments: "" }
      const events = await replay([created, added(0), empty, delta, close(0), completed], strict)
      expect(stops(events)).toEqual([[0, { n: 0 }]])
    })

    it("does not replace streamed arguments with an empty arguments.done", async () => {
      const empty = { ...final, arguments: "" }
      const events = await replay([created, added(0), delta, empty, close(0), completed], strict)
      expect(stops(events)).toEqual([[0, { n: 0 }]])
    })

    it("keeps invalid replacement arguments out of the error at EOF and marks a token cap", async () => {
      const wire = [created, added(0), delta, { ...final, arguments: '{"private":' }, close(0)]
      expectNotRun(await replay(wire, strict))
      expectTruncatedBatch(await replay([...wire, capped, completed], strict))
    })

    const shared = added(1, { ...ids(1), id: "fc_0" })
    const first = done(0, ids(0), "{}")
    const second = done(1, ids(1), "{}")
    const sharedEnd = done(1, shared.item, "{}")
    for (const kind of ["delta", "done"]) {
      const arg = (key: object, text = '{"private":1}') => ({
        type: `response.function_call_arguments.${kind}`,
        ...key,
        [kind === "delta" ? "delta" : "arguments"]: text,
      })
      const start = added(0)
      const openText = '{"n":0}'
      const opening = { ...start, item: { ...start.item, arguments: openText } }
      const empty = done(0, ids(0), "")
      for (const text of ['{"n":1}', "{}"]) {
        it(`${kind}: rejects ${text} in place of opening text without a final item input`, async () => {
          const wire = [created, opening, arg(origin, text), empty]
          const events = await replay([...wire, completed], strict)
          expect(stops(events)).toEqual([])
          expectNotRun(events)
          expectTruncatedBatch(await replay([...wire, capped], strict))
        })
      }

      it(`${kind}: accepts complete input that matches the opening text`, async () => {
        const wire = [created, opening, arg(origin, openText), empty, completed]
        const events = await replay(wire, strict)
        expect(stops(events)).toEqual([[0, { n: 0 }]])
        expect(events.at(-1)?.type).toBe("message_stop")
      })

      it(`${kind}: rejects late input after an implicitly empty call`, async () => {
        const wire = [created, start, empty, arg(origin)]
        const events = await replay([...wire, completed], strict)
        expect(JSON.stringify(events)).not.toContain("private")
        expectNotRun(events)
        expectNotRun(await replay(wire, strict))
        expectTruncatedBatch(await replay([...wire, capped], strict))
      })

      for (const [text, input] of [
        ["{}", {}],
        [openText, { n: 0 }],
      ] as const) {
        it(`${kind}: ignores late input after explicit ${text}`, async () => {
          const wire = [created, start, done(0, ids(0), text), arg(origin), completed]
          const events = await replay(wire, strict)
          expect(stops(events)).toEqual([[0, input]])
          expect(JSON.stringify(events)).not.toContain("private")
          expect(events.at(-1)?.type).toBe("message_stop")
        })
      }

      for (const [name, open, key] of [
        ["shared id", shared, target],
        ["id alone", added(1), { item_id: "fc_1" }],
        ["index alone", added(1), { output_index: 1 }],
        ["id missing at open", added(1, { call_id: "call_1" }), { ...target, item_id: "fc_1" }],
      ] as const) {
        it(`${kind}: routes by ${name} before reversed closes without ids`, async () => {
          const args = arg(key, '{"n":1}')
          const wire = [created, added(0), open, args, close(1), close(0), completed]
          const events = await replay(wire, strict)
          expect(stops(events)).toEqual([
            [1, { n: 1 }],
            [0, {}],
          ])
          expect(inputs(events)).toMatchObject([{ index: 1, partialJson: '{"n":1}' }])
          expect(events.at(-1)?.type).toBe("message_stop")
        })
      }

      const open = added(0, { call_id: "call_0" })
      const alias = arg({ item_id: "call_0" }, '{"n":0}')
      it(`${kind}: accepts the call id as an alias before learning the item id`, async () => {
        const end = close(0, ids(0))
        const events = await replay([created, open, alias, end, end, completed], strict)
        expect(stops(events)).toEqual([[0, { n: 0 }]])
        expect(inputs(events)).toHaveLength(1)
        expect(events.at(-1)?.type).toBe("message_stop")
      })

      const owner = added(1, { id: "call_0" })
      for (const [name, items] of [
        [
          "existing owner",
          [owner, arg({ item_id: "call_0", output_index: 0 }), close(0), close(1)],
        ],
        ["later owner", [alias, close(0, ids(0)), owner, close(1)]],
        ["ambiguous target", [added(1, {}), alias, close(0), close(1)]],
        ["changed item id", [alias, close(0, ids(0)), close(0, { id: "other" })]],
        ["alias after real id", [alias, close(0, ids(0)), alias]],
      ] as const) {
        it(`${kind}: rejects an alias conflict: ${name}`, async () => {
          expectNotRun(await replay([created, open, ...items, completed], strict))
        })
      }

      const bind = arg({ item_id: "fc_A" }, '{"n":0}')
      for (const [name, conflict] of [
        ["arguments", arg({ item_id: "fc_B", output_index: 0 })],
        ["completion", done(0, { id: "fc_B" })],
      ] as const) {
        it(`${kind}: rejects a different id on ${name} after binding fc_A`, async () => {
          const wire = [created, open, bind, conflict, done(0, {}, "{}")]
          const eof = await replay(wire, strict)
          expect(JSON.stringify(eof)).not.toContain("private")
          expectNotRun(eof)
          expectNotRun(await replay([...wire, completed], strict))
          expectTruncatedBatch(await replay([...wire, capped], strict))
          expect(open.item.id).toBeUndefined()
        })
      }

      for (const source of ["arguments", "completion"]) {
        it(`${kind}: keeps the id from ${source} after close for item_id-only routing`, async () => {
          const firstCall = source === "arguments" ? [bind, close(0)] : [close(0, { id: "fc_A" })]
          const next = added(1, { id: "fc_B" })
          const args = arg({ item_id: "fc_B" }, '{"n":1}')
          const events = await replay(
            [created, open, ...firstCall, next, args, close(1), completed],
            strict,
          )
          expect(stops(events)).toEqual([
            [0, source === "arguments" ? { n: 0 } : {}],
            [1, { n: 1 }],
          ])
          expect(events.at(-1)?.type).toBe("message_stop")
          expect(open.item.id).toBeUndefined()
        })
      }

      const learned = arg({ output_index: 0, item_id: "fc_1" }, '{"n":1}')
      for (const [name, items] of [
        ["open owner", [open, added(1), learned, close(0), close(1)]],
        ["closed owner", [open, added(1), close(1), learned, close(0)]],
        ["later owner", [open, learned, added(1), close(0), close(1)]],
        ["later owner after close", [open, learned, close(0), added(1), close(1)]],
      ] as const) {
        it(`${kind}: rejects an id learned from another index (${name})`, async () => {
          const wire = [created, ...items]
          expectNotRun(await replay([...wire, completed], strict))
          expectTruncatedBatch(await replay([...wire, capped], strict))
        })
      }

      const byId = arg({ item_id: "fc_0" })
      const wrongZero = arg({ ...origin, item_id: "fc_1" })
      for (const [name, items] of [
        ["ambiguous id", [added(0), shared, byId, first, sharedEnd]],
        ["closed or open", [added(0), shared, first, byId, sharedEnd]],
        ["no fields", [added(0), added(1), arg({}), first, second]],
        ["wrong index", [added(0), arg(target), first]],
        ["wrong index zero", [added(0), added(1), wrongZero, first, second]],
        ["foreign id", [added(1), arg({ ...target, item_id: "fc_9" }), second]],
        ["before open", [byId, added(0), first]],
      ] as const) {
        it(`${kind}: rejects ${name} even with full final arguments`, async () => {
          const events = await replay([created, ...items, completed], strict)
          expect(JSON.stringify(events)).not.toContain("private")
          expectNotRun(events)
        })
      }

      it(`${kind}: accepts no fields for one call and ignores its late event`, async () => {
        const args = arg({}, '{"n":0}')
        const events = await replay([created, added(0), args, close(0), byId, completed], strict)
        expect(stops(events)).toEqual([[0, { n: 0 }]])
        expect(inputs(events)).toMatchObject([{ index: 0, partialJson: '{"n":0}' }])
        expect(events.at(-1)?.type).toBe("message_stop")
      })
    }
  })

  describe(`Responses tool identity, strict=${strict}`, () => {
    const empty = done(0, ids(0), "")
    const explicit = done(0, ids(0), "{}")
    it("accepts an explicit empty object over opening text and its identical repeat", async () => {
      const start = added(0)
      const open = { ...start, item: { ...start.item, arguments: '{"n":1}' } }
      const events = await replay([created, open, explicit, explicit, completed], strict)
      expect(stops(events)).toEqual([[0, {}]])
      expect(events.at(-1)?.type).toBe("message_stop")
    })

    for (const [name, items] of [
      ["different input after empty", [empty, done(0, ids(0))]],
      ["different input after explicit object", [explicit, done(0, ids(0))]],
      ["incomplete repeat with same input", [explicit, done(0, ids(0), "{}", "incomplete")]],
      ["wrong index with both ids", [done(1, ids(0)), empty]],
      ["wrong index with item id", [done(1, { id: "fc_0" }), empty]],
      ["wrong index with call id", [done(1, { call_id: "call_0" }), empty]],
      ["wrong index with identical input after close", [done(0, ids(0)), done(1, ids(0))]],
      ["wrong index after close with both ids", [empty, done(1, ids(0))]],
      ["wrong index after close with item id", [empty, done(1, { id: "fc_0" })]],
      ["wrong index after close with call id", [empty, done(1, { call_id: "call_0" })]],
      ["different ids at the closed index", [empty, done(0, ids(1))]],
      ["incomplete repeat", [empty, done(0, ids(0), '{"private":1}', "incomplete")]],
    ] as const) {
      it(`rejects a call after a conflict: ${name}`, async () => {
        const wire = [created, added(0), ...items]
        expectNotRun(await replay([...wire, completed], strict))
        expectNotRun(await replay(wire, strict))
        expectTruncatedBatch(await replay([...wire, capped], strict))
      })
    }

    const echo = (identity: Identity = {}, args = "{}", status: string | null = null) => ({
      type: "response.output_item.done",
      item: { type: "function_call", ...identity, arguments: args, status },
    })
    for (const [name, identity] of [
      ["item id", { id: "fc_0" }],
      ["call id", { call_id: "call_0" }],
      ["tool name", { name: "Test" }],
    ] as const) {
      it(`accepts an unindexed repeat identified by ${name} while another call is open`, async () => {
        const other = { ...ids(1), name: "Other" }
        const wire = [created, added(0), explicit, added(1, other), echo(identity), close(1, other)]
        const events = await replay([...wire, completed], strict)
        expect(stops(events)).toEqual([
          [0, {}],
          [1, {}],
        ])
        expect(events.at(-1)?.type).toBe("message_stop")
      })
    }

    it("counts anonymous repeats against the discard limit without emitting more input", async () => {
      const wire = [created, added(0), explicit, ...Array.from({ length: 1024 }, () => echo())]
      const events = await replay([...wire, completed], strict)
      expect(stops(events)).toEqual([[0, {}]])
      expect(inputs(events)).toHaveLength(strict ? 1 : 0)
      expect(events.at(-1)?.type).toBe("message_stop")
      expectNotRun(await replay([...wire, echo(), completed], strict))
    })

    for (const [name, items] of [
      ["changed anonymous input", [echo({}, '{"private":1}')]],
      ["different raw text", [echo({}, "{ }")]],
      ["incomplete status", [echo({}, "{}", "incomplete")]],
      ["two closed calls", [added(1), close(1), echo()]],
      ["open and closed calls", [added(1), echo(), close(1)]],
      ["two closed calls at one index", [added(0, ids(1)), close(0, ids(1)), close(0)]],
    ] as const) {
      it(`rejects an invalid repeat: ${name}`, async () => {
        const wire = [created, added(0), explicit, ...items]
        expectNotRun(await replay([...wire, completed], strict))
        expectNotRun(await replay(wire, strict))
        expectTruncatedBatch(await replay([...wire, capped], strict))
      })
    }

    for (const conflict of [{ call_id: "call_1" }, { name: "Other" }]) {
      it(`checks ${JSON.stringify(conflict)} against identity learned at close`, async () => {
        const open = { ...added(0), item: { type: "function_call", id: "fc_0" } }
        const wire = [created, open, explicit, echo(conflict), completed]
        expectNotRun(await replay(wire, strict))
      })
    }

    for (const [name, start, identity] of [
      ["no ids", added(0), {}],
      ["known ids", added(0), ids(0)],
      ["new ids", added(0, {}), ids(0)],
    ] as const) {
      it(`accepts a single unindexed final with ${name}`, async () => {
        const end = echo(identity, '{"n":0}')
        const events = await replay([created, start, end, end, completed], strict)
        expect(stops(events)).toEqual([[0, { n: 0 }]])
        expect(inputs(events)).toHaveLength(strict ? 1 : 0)
        expect(events.at(-1)?.type).toBe("message_stop")
      })
    }

    it("keeps the id learned from a single unindexed final", async () => {
      const wire = [created, added(0, {}), echo({ id: "fc_0" }), echo({ id: "fc_1" })]
      const events = await replay([...wire, completed], strict)
      expect(stops(events)).toEqual([[0, {}]])
      expectNotRun(events)
    })

    for (const [name, first, last] of [
      ["item id then call id", { id: "fc_1" }, { call_id: "call_0" }],
      ["call id then item id", { call_id: "call_1" }, { id: "fc_0" }],
    ] as const) {
      it(`routes unindexed finals by ${name} across open and closed calls`, async () => {
        const end = echo(first, '{"n":1}')
        const wire = [created, added(0), added(1), end, end, echo(last), completed]
        const events = await replay(wire, strict)
        expect(stops(events)).toEqual([
          [1, { n: 1 }],
          [0, {}],
        ])
        expect(events.at(-1)?.type).toBe("message_stop")
      })
    }

    const idless = added(1, { name: "Other" })
    const sameId = added(1, { ...ids(1), id: "fc_0" })
    const sameCall = added(1, { ...ids(1), call_id: "call_0" })
    for (const [name, start, identity] of [
      ["conflicting item id", [], { id: "other", call_id: "call_0" }],
      ["conflicting tool name", [], { id: "fc_0", name: "Other" }],
      ["conflicting call id", [added(1)], { id: "fc_1", call_id: "call_0" }],
      ["shared item id", [sameId], { id: "fc_0" }],
      ["shared call id", [sameCall], { call_id: "call_0" }],
      ["shared id after close", [explicit, sameId], { id: "fc_0" }],
      ["name alone", [idless], { name: "Other" }],
      ["name alone after close", [explicit, idless], { name: "Other" }],
      ["new item id after close", [explicit, idless], { id: "fc_1" }],
      ["new call id after close", [explicit, idless], { call_id: "call_1" }],
    ] as const) {
      it(`rejects an unindexed final with ${name}`, async () => {
        const wire = [created, added(0), ...start, echo(identity, '{"private":1}')]
        const events = await replay([...wire, completed], strict)
        expect(JSON.stringify(events)).not.toContain("private")
        expectNotRun(events)
        expectTruncatedBatch(await replay([...wire, capped], strict))
      })
    }

    it("rejects an idless completion that could repeat a closed call", async () => {
      const first = done(0, ids(0), '{"n":0}')
      const wire = [created, added(0), added(0, ids(1)), first, done(0, {}, first.item.arguments)]
      const events = await replay([...wire, completed], strict)
      expect(stops(events)).toEqual([[0, { n: 0 }]])
      expectNotRun(events)
      expectTruncatedBatch(await replay([...wire, capped], strict))
    })

    it("ignores an identified duplicate while the other call at its index is open", async () => {
      const first = done(0, ids(0), '{"n":0}')
      const wire = [created, added(0), added(0, ids(1)), first, first, close(0, ids(1)), completed]
      const events = await replay(wire, strict)
      expect(stops(events)).toEqual([
        [0, { n: 0 }],
        [1, {}],
      ])
      expect(events.at(-1)?.type).toBe("message_stop")
    })

    const unnamed = added(0, { call_id: "call_0" })
    const learned = close(0, { id: "fc_1" })
    for (const [name, items] of [
      ["earlier", [unnamed, added(1), close(1), learned]],
      ["later", [unnamed, learned, added(1), close(1)]],
      ["learned late", [unnamed, close(0), learned, added(1), close(1)]],
    ] as const) {
      it(`rejects a completion that learns an id with a different owner (${name})`, async () => {
        expectNotRun(await replay([created, ...items, completed], strict))
      })
    }

    const shared = { call_id: "same" }
    const other = done(0, ids(9))
    const a = { ...shared, id: "fc_a" }
    const b = { ...shared, id: "fc_b" }
    for (const [name, items, match] of [
      ["different id", [added(0), done(0, { ...ids(0), id: "fc_9" })]],
      ["different call_id", [added(0), done(0, { ...ids(0), call_id: "call_9" })]],
      ["different name without ids", [added(0), done(0, { name: "Other" })]],
      ["different name with ids", [added(0), done(0, { ...ids(0), name: "Other" })]],
      ["different call", [added(0), other]],
      ["conflict then match", [added(0), other], done(0, ids(0), "{}")],
      ["ambiguous call_id", [added(0, a), added(0, b), done(0, shared)]],
      ["ambiguous exact key", [added(0, a), added(0, shared), done(0, shared)]],
      ["duplicate open key", [added(0, shared), added(0, shared)], done(0, shared, "{}")],
    ] as const) {
      const batch = match ? [created, ...items, match] : [created, ...items]
      for (const [end, tail, check] of [
        ["response.completed", [completed], expectNotRun],
        ["EOF", [], expectNotRun],
        ["max_output_tokens", [capped], expectTruncatedBatch],
      ] as const) {
        it(`${name}, ${end}`, async () => {
          const events = await replay([...batch, ...tail], strict)
          // A later match may close its block, but cannot repair the batch.
          const closed = stops(events)
          if (match && closed.length) expect(closed).toEqual([[expect.any(Number), {}]])
          else expect(closed).toEqual([])
          check(events)
        })
      }
    }

    for (const [name, first, second, last, next] of [
      ["no done ids", added(0), added(1), {}, {}],
      ["only call_id", added(0), added(1), { call_id: "call_0" }, { call_id: "call_1" }],
      ["shared call_id", added(0, shared), added(1, shared), shared, shared],
      ["one compatible call per done at one index", added(0, a), added(0, b), a, b],
    ] as const) {
      it(`closes calls in reverse order: ${name}`, async () => {
        const events = await replay(
          [
            created,
            first,
            second,
            done(second.output_index, next, '{"n":1}'),
            done(first.output_index, last, '{"n":0}'),
            completed,
          ],
          strict,
        )
        expect(stops(events)).toEqual([
          [1, { n: 1 }],
          [0, { n: 0 }],
        ])
        expect(events.find((e) => e.type === "message_delta")?.stopReason).toBe("tool_use")
        expect(events.at(-1)?.type).toBe("message_stop")
      })
    }
  })

  describe(`Responses interrupted tool batch, strict=${strict}`, () => {
    for (const [reason, args, status] of [
      ["cut JSON", '{"private":', "completed"],
      ["cut item", '{"private":1}', "incomplete"],
      ["not an object", '["private"]', "completed"],
    ] as const) {
      const items = [created, ...call(0, "{}"), ...call(1, args, status)]
      it(`${reason}: a token cap discards the batch even after a completed call`, async () => {
        const events = await replay([...items, capped], strict)
        expect(events.filter((e) => e.type === "tool_use_stop").map((e) => e.index)).toEqual([0])
        expectTruncatedBatch(events)
      })
      it(`${reason}: a completed response reports one error without any argument text`, async () => {
        const events = await replay([...items, completed], strict)
        expect(events.filter((e) => e.type === "tool_use_stop").map((e) => e.index)).toEqual([0])
        expectNotRun(events)
      })
    }
    it("keeps a completed call at the token cap when no tool was cut", async () => {
      const events = await replay([created, ...call(0, "{}"), capped], strict)
      expect(events.filter((e) => e.type === "tool_use_stop")).toHaveLength(1)
      expect(events.find((e) => e.type === "message_delta")?.truncatedToolBatch).not.toBe(true)
    })
    it("does not treat an open call as complete on a completed response", async () => {
      const [added] = call(0, "{}")
      const events = await replay([created, added!, completed], strict)
      expect(events.at(-1)).toMatchObject({ type: "stream_error", retryable: false })
    })
    it("keeps the provider error when a cut item precedes response.failed", async () => {
      const failed = {
        type: "response.failed",
        response: { error: { code: "insufficient_quota" } },
      }
      const events = await replay([created, ...call(0, "{}", "incomplete"), failed], strict)
      expect(events.at(-1)).toMatchObject({ type: "stream_error", category: "billing" })
      expect(events.filter((e) => e.type === "stream_error")).toHaveLength(1)
    })
    it("never marks an incomplete call as executable on EOF", async () => {
      const events = await replay([created, ...call(0, "{}", "incomplete")], strict)
      expect(events.some((e) => e.type === "tool_use_stop")).toBe(false)
      expect(events.at(-1)?.type).toBe("stream_error")
    })
  })
}
