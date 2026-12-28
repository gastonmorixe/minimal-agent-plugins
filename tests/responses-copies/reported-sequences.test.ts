/**
 * Exact event sequences from a review of the Responses translators. In each
 * one the owner of an event is not known, so no call of the reply can run.
 *
 * @module tests/responses-copies/reported-sequences.test
 */

import { describe, expect, it } from "bun:test"

import { assembleStreamedResponse } from "../../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"

import { replay, TRANSLATORS } from "./copies.ts"

type Wire = { type: string }
interface Ids {
  id?: string
  call_id?: string
}

const CREATED = { type: "response.created", response: { id: "r", model: "m" } }
const COMPLETED = { type: "response.completed", response: { id: "r", status: "completed" } }

const itemEvent = (kind: "added" | "done", index: number, ids: Ids, text?: string): Wire => {
  const item = {
    type: "function_call",
    name: "Test",
    ...ids,
    ...(text === undefined ? {} : { arguments: text }),
  }
  return { type: `response.output_item.${kind}`, ...{ output_index: index, item } }
}
const argsEvent = (kind: "delta" | "done", index: number, id: string, text: string): Wire => ({
  type: `response.function_call_arguments.${kind}`,
  ...{ output_index: index, item_id: id, [kind === "delta" ? "delta" : "arguments"]: text },
})

/** The same final item with a different status, or with no index. */
const withStatus = (event: Wire, status: string): Wire => {
  const copy = structuredClone(event) as Wire & { item: { status?: string } }
  copy.item.status = status
  return copy
}
const noIndex = (event: Wire): Wire => ({ ...event, ...{ output_index: undefined } })

const ID_0 = { id: "fc_0", call_id: "call_0" }
const ID_1 = { id: "fc_1", call_id: "call_1" }

for (const [provider, translate] of TRANSLATORS) {
  /** The input of each call after the core assembler. */
  const inputs = async (events: readonly Wire[]) => {
    async function* wire() {
      yield CREATED
      yield* events
      yield COMPLETED
    }
    const gen = assembleStreamedResponse(translate(wire()))
    let next = await gen.next()
    while (!next.done) next = await gen.next()
    return next.value.blocks.map((b) => (b.type === "tool_use" ? b.input : b.type))
  }
  const expectNotRun = async (events: readonly Wire[]) => {
    await expect(inputs(events)).rejects.toThrow("The tools in this response were not run")
    const canonical = await replay(translate, [CREATED, ...events, COMPLETED])
    expect(canonical.at(-1)).toMatchObject({ type: "stream_error", retryable: false })
  }

  describe(`${provider}: reported sequences`, () => {
    it("1: a repeated final item with no ids does not close the other call", async () => {
      const text = '{"n":0}'
      await expectNotRun([
        itemEvent("added", 0, ID_0),
        itemEvent("added", 0, ID_1),
        itemEvent("done", 0, ID_0, text),
        itemEvent("done", 0, {}, text),
      ])
    })

    for (const kind of ["delta", "done"] as const) {
      const X = itemEvent("added", 0, { call_id: "call_0" })
      const Y = itemEvent("added", 1, ID_1)
      const D = argsEvent(kind, 0, "fc_1", '{"n":1}')
      const C0 = itemEvent("done", 0, {})
      const C1 = itemEvent("done", 1, {})
      for (const [order, events] of [
        ["X Y D C0 C1", [X, Y, D, C0, C1]],
        ["X Y C1 D C0", [X, Y, C1, D, C0]],
        ["X D Y C0 C1", [X, D, Y, C0, C1]],
        ["X D C0 Y C1", [X, D, C0, Y, C1]],
      ] as const) {
        it(`2: index and item id disagree, arguments.${kind}, ${order}`, async () => {
          await expectNotRun(events)
        })
      }
      it(`valid: one call gets its first item id from arguments.${kind}`, async () => {
        expect(await inputs([X, D, C0])).toEqual([{ n: 1 }])
      })
      it(`valid: two calls with consistent index and id, arguments.${kind}`, async () => {
        const events = [X, Y, D, argsEvent(kind, 0, "fc_0", '{"n":0}'), C0, C1]
        events[2] = argsEvent(kind, 1, "fc_1", '{"n":1}')
        expect(await inputs(events)).toEqual([{ n: 0 }, { n: 1 }])
      })
    }
  })

  describe(`${provider}: the server input is never lost`, () => {
    const X1 = '{"x":1}'
    const A = itemEvent("added", 0, ID_0)
    const final = (text?: string, ids: Ids = ID_0, index = 0) => itemEvent("done", index, ids, text)

    for (const [name, events] of [
      [
        "1: a final item with a different index, then an empty one",
        [A, final(X1, ID_0, 1), final("")],
      ],
      ["1: only the call_id is known", [A, final(X1, { call_id: "call_0" }, 1), final("")]],
      [
        "1: a different id at the index of a closed call",
        [A, final(""), final(X1, { id: "fc_9" })],
      ],
      [
        "2: incomplete repeat",
        [A, withStatus(final(""), "completed"), withStatus(final(X1), "incomplete")],
      ],
      [
        "2: incomplete repeat with the same input",
        [A, final(X1), withStatus(final(X1), "incomplete")],
      ],
      ["2: repeat with a different input", [A, final(""), final(X1)]],
      ["2: repeat with a different input and no index", [A, final(""), noIndex(final(X1))]],
      ["2: repeat with a different input and no identity", [A, final(""), noIndex(final(X1, {}))]],
      ["2: repeat with {} after an input", [A, final(X1), final("{}")]],
      ["2: repeat with other raw text", [A, final(X1), final('{ "x": 1 }')]],
      ["2: empty input, then a repeat with a wrong index", [A, final(""), final(X1, ID_0, 1)]],
      ["2: identical repeat with a wrong index", [A, final(X1), final(X1, ID_0, 1)]],
      ...(["delta", "done"] as const).map(
        (kind) =>
          [
            `1: arguments.${kind} with a wrong index after the close`,
            [A, final(""), argsEvent(kind, 1, "fc_0", X1)],
          ] as const,
      ),
      ["2: repeat with cut JSON", [A, final(X1), final('{"x":')]],
      ["3: opening input, empty final input", [itemEvent("added", 0, ID_0, X1), final("")]],
      ["3: opening input, no final input", [itemEvent("added", 0, ID_0, X1), final()]],
      [
        "3: opening input, incomplete deltas",
        [itemEvent("added", 0, ID_0, '{"x"'), argsEvent("delta", 0, "fc_0", ":1}"), final("")],
      ],
      [
        "3: opening input, different deltas",
        [itemEvent("added", 0, ID_0, X1), argsEvent("delta", 0, "fc_0", '{"x":2}'), final("")],
      ],
      [
        "3: opening input, different arguments.done",
        [itemEvent("added", 0, ID_0, X1), argsEvent("done", 0, "fc_0", '{"x":2}'), final("")],
      ],
      [
        "3: opening input, empty arguments.done",
        [itemEvent("added", 0, ID_0, X1), argsEvent("done", 0, "fc_0", ""), final("")],
      ],
    ] as const satisfies ReadonlyArray<readonly [string, readonly Wire[]]>) {
      it(`${name}: nothing runs`, async () => {
        await expectNotRun(events)
      })
    }

    for (const [name, events, input] of [
      ["identical repeat", [A, final(X1), final(X1)], { x: 1 }],
      ["identical empty repeat", [A, final(""), final("")], {}],
      [
        "deltas, then two final items",
        [A, argsEvent("delta", 0, "fc_0", X1), final(), final(X1)],
        { x: 1 },
      ],
      [
        "repeat with a status that was absent",
        [A, final(X1), withStatus(final(X1), "completed")],
        { x: 1 },
      ],
      ["repeat with no input", [A, final(X1), final()], { x: 1 }],
      ["repeat with no index", [A, final(X1), noIndex(final(X1))], { x: 1 }],
      ["empty opening", [itemEvent("added", 0, ID_0, ""), final(X1)], { x: 1 }],
      ["no opening input", [A, final(X1)], { x: 1 }],
      [
        "the opening and final input are the same",
        [itemEvent("added", 0, ID_0, X1), final(X1)],
        { x: 1 },
      ],
      ["an explicit final {}", [itemEvent("added", 0, ID_0, X1), final("{}")], {}],
      ["no input at all", [A, final()], {}],
      ["empty input at all events", [itemEvent("added", 0, ID_0, ""), final("")], {}],
      [
        "opening input, the same deltas",
        [itemEvent("added", 0, ID_0, X1), argsEvent("delta", 0, "fc_0", X1), final("")],
        { x: 1 },
      ],
      [
        "opening input, the same arguments.done",
        [itemEvent("added", 0, ID_0, X1), argsEvent("done", 0, "fc_0", X1), final()],
        { x: 1 },
      ],
      [
        "the start of the input, then arguments.done",
        [itemEvent("added", 0, ID_0, '{"x"'), argsEvent("done", 0, "fc_0", X1), final("")],
        { x: 1 },
      ],
      [
        "a call with no id learns it from the final item",
        [itemEvent("added", 0, { call_id: "call_0" }), final(X1, { id: "fc_0" }), final(X1)],
        { x: 1 },
      ],
    ] as const satisfies ReadonlyArray<readonly [string, readonly Wire[], unknown]>) {
      it(`valid: ${name}`, async () => {
        expect(await inputs(events)).toEqual([input])
      })
    }

    it("a lost input at the output limit keeps the continuation", async () => {
      const capped = {
        type: "response.incomplete",
        response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
      }
      const opening = itemEvent("added", 0, ID_0, X1)
      const canonical = await replay(translate, [CREATED, opening, final(""), capped])
      expect(canonical.at(-2)).toMatchObject({ stopReason: "max_tokens", truncatedToolBatch: true })
    })
  })

  describe(`${provider}: deltas after a nonempty arguments.done never go to core`, () => {
    const opening = itemEvent("added", 0, ID_0)
    const last = itemEvent("done", 0, ID_0)
    const delta = (text: string) => argsEvent("delta", 0, "fc_0", text)
    const N1 = argsEvent("done", 0, "fc_0", '{"n":1}')
    const many = (count: number, text: string) => Array.from({ length: count }, () => delta(text))

    for (const [name, events] of [
      ["one late delta that completes the first one", [delta('{"n":'), N1, delta("2}")]],
      ["one late delta with a full input", [N1, delta('{"n":2}')]],
      ["a late delta after an identical arguments.done", [delta('{"n":'), N1, N1, delta("2}")]],
      ["1,024 late deltas", [delta('{"n":'), N1, ...many(1024, "2}")]],
      ["1,024 empty late deltas", [delta('{"n":'), N1, ...many(1024, "")]],
    ] as const) {
      it(`${name}: core gets the input of arguments.done`, async () => {
        expect(await inputs([opening, ...events, last])).toEqual([{ n: 1 }])
        const canonical = await replay(translate, [CREATED, opening, ...events, last, COMPLETED])
        const sent = canonical.filter((e) => e.type === "tool_use_input_delta")
        expect(sent).toHaveLength(1)
      })
    }
    for (const [name, late] of [
      ["1,025 late deltas", many(1025, "2}")],
      ["1,025 empty late deltas", many(1025, "")],
      ["late deltas over the size limit", many(20, "word ".repeat(4000))],
    ] as const) {
      it(`${name}: nothing runs`, async () => {
        await expectNotRun([opening, delta('{"n":'), N1, ...late, last])
      })
    }
    it("an empty arguments.done does not stop the deltas", async () => {
      const empty = argsEvent("done", 0, "fc_0", "")
      const events = [opening, delta('{"n":'), empty, delta("2}"), last]
      expect(await inputs(events)).toEqual([{ n: 2 }])
    })
  })

  describe(`${provider}: late arguments after the final item`, () => {
    const opening = itemEvent("added", 0, ID_0)
    const last = (text?: string) => itemEvent("done", 0, ID_0, text)
    for (const kind of ["delta", "done"] as const) {
      const late = (text: string) => argsEvent(kind, 0, "fc_0", text)

      for (const [name, text] of [
        ["empty", ""],
        ["absent", undefined],
      ] as const) {
        it(`${name} final input, late arguments.${kind} with an input: nothing runs`, async () => {
          await expectNotRun([opening, last(text), late('{"x":1}')])
          await expectNotRun([opening, last(text), late(""), late('{"x":1}')])
          await expectNotRun([opening, last(text), last(text), late('{"x":1}')])
        })
        it(`${name} final input, late empty arguments.${kind}: harmless`, async () => {
          expect(await inputs([opening, last(text), late(""), late("")])).toEqual([{}])
        })
      }
      it(`explicit final {}, late arguments.${kind}: {} stays`, async () => {
        expect(await inputs([opening, last("{}"), late('{"x":1}')])).toEqual([{}])
      })
      it(`final input, late arguments.${kind}: the final input stays`, async () => {
        expect(await inputs([opening, last('{"x":1}'), late('{"x":2}')])).toEqual([{ x: 1 }])
      })
      it(`streamed input, late arguments.${kind}: the streamed input stays`, async () => {
        const events = [opening, argsEvent("delta", 0, "fc_0", '{"x":1}'), last(), late('{"x":2}')]
        expect(await inputs(events)).toEqual([{ x: 1 }])
      })
    }
    it("late arguments with no identity can belong to the call with no input: nothing runs", async () => {
      const late = { type: "response.function_call_arguments.done", ...{ arguments: '{"n":0}' } }
      const calls = [opening, last('{"n":0}'), itemEvent("added", 1, ID_1)]
      await expectNotRun([...calls, itemEvent("done", 1, ID_1, ""), late])
      const full = itemEvent("done", 1, ID_1, '{"n":1}')
      expect(await inputs([...calls, full, late])).toEqual([{ n: 0 }, { n: 1 }])
    })
  })

  describe(`${provider}: empty deltas of an open call`, () => {
    const empty = (count: number, index = 0) =>
      Array.from({ length: count }, () => argsEvent("delta", index, `fc_${index}`, ""))
    const start = [itemEvent("added", 0, ID_0), itemEvent("added", 1, ID_1)]
    const end = [itemEvent("done", 0, ID_0, '{"n":0}'), itemEvent("done", 1, ID_1, '{"n":1}')]

    it("1,024 for each call are valid", async () => {
      const events = [...start, ...empty(1024), ...empty(1024, 1), ...end]
      expect(await inputs(events)).toEqual([{ n: 0 }, { n: 1 }])
    })
    it("1,025 for one call: nothing runs", async () => {
      await expectNotRun([...start, ...empty(1025), ...end])
    })
  })

  describe(`${provider}: an explicit final {} is authoritative`, () => {
    const opening = itemEvent("added", 0, ID_0, '{"x":1}')
    for (const kind of ["delta", "done"] as const) {
      it(`after an opening input and a different arguments.${kind}`, async () => {
        const events = [opening, argsEvent(kind, 0, "fc_0", "{}"), itemEvent("done", 0, ID_0, "{}")]
        expect(await inputs(events)).toEqual([{}])
      })
    }
  })

  describe(`${provider}: a repeated final item with no index`, () => {
    const X1 = '{"x":1}'
    const A = itemEvent("added", 0, ID_0)
    const B = itemEvent("added", 1, ID_1)
    const S = { id: "same", call_id: "same" }
    const final = (index: number, ids: Ids, text?: string) => itemEvent("done", index, ids, text)
    const repeat = (ids: Ids, text?: string) => noIndex(final(0, ids, text))
    const named = (event: Wire, name: string): Wire => {
      const copy = structuredClone(event) as Wire & { item: { name: string } }
      copy.item.name = name
      return copy
    }
    const start = [A, final(0, ID_0, X1)]
    const shared = [itemEvent("added", 0, S), itemEvent("added", 1, S), final(0, S, X1)]

    for (const [name, events] of [
      ["one match: two closed calls", [...shared, final(1, S, X1), repeat(S, X1)]],
      ["one match: two closed calls, no ids", [...start, B, final(1, ID_1, X1), repeat({}, X1)]],
      ["one match: a closed and an open call", [...shared, repeat(S, X1), final(1, S, X1)]],
      ["one match: an open call, no ids", [...start, B, repeat({}, X1), final(1, ID_1, X1)]],
      ["one match: no known call", [...start, repeat({ id: "fc_9", call_id: "call_9" }, X1)]],
      ["identifiers: a different id", [...start, repeat({ ...ID_0, id: "fc_9" }, X1)]],
      ["identifiers: a different call_id", [...start, repeat({ ...ID_0, call_id: "x" }, X1)]],
      ["identifiers: a different name", [...start, named(repeat(ID_0, X1), "Other")]],
      ["identifiers: only a different name", [...start, named(repeat({}, X1), "Other")]],
      ["status: incomplete", [...start, withStatus(repeat(ID_0, X1), "incomplete")]],
      ["status: in_progress", [...start, withStatus(repeat(ID_0, X1), "in_progress")]],
      ["raw input: different", [...start, repeat(ID_0, '{"x":2}')]],
      ["raw input: other white space", [...start, repeat(ID_0, '{ "x": 1 }')]],
      ["no input: two closed calls", [...start, B, final(1, ID_1, X1), repeat({})]],
      ["no input: a closed and an open call", [...start, B, repeat({}), final(1, ID_1, X1)]],
      ["no input: a different call_id", [...start, repeat({ ...ID_0, call_id: "x" })]],
      ["no input: a different name", [...start, named(repeat(ID_0), "Other")]],
      ["no input: status incomplete", [...start, withStatus(repeat(ID_0), "incomplete")]],
      ["raw input: a real one after an empty one", [A, final(0, ID_0, ""), repeat(ID_0, X1)]],
    ] as const satisfies ReadonlyArray<readonly [string, readonly Wire[]]>) {
      it(`${name}: nothing runs`, async () => {
        await expectNotRun(events)
      })
    }

    const streamed = [A, argsEvent("delta", 0, "fc_0", X1), final(0, ID_0)]
    for (const [name, events, expected] of [
      ["the same ids and input", [...start, repeat(ID_0, X1)], [{ x: 1 }]],
      ["no input, the first one stays", [...start, repeat(ID_0)], [{ x: 1 }]],
      ["no input and no ids, one call", [...start, repeat({})], [{ x: 1 }]],
      ["an empty input, the first one stays", [...start, repeat(ID_0, "")], [{ x: 1 }]],
      ["only the id", [...start, repeat({ id: "fc_0" }, X1)], [{ x: 1 }]],
      ["no ids, one call", [...start, repeat({}, X1)], [{ x: 1 }]],
      ["status completed", [...start, withStatus(repeat(ID_0, X1), "completed")], [{ x: 1 }]],
      [
        "the ids of one of two calls",
        [...start, B, repeat(ID_0, X1), final(1, ID_1, "{}")],
        [{ x: 1 }, {}],
      ],
      ["empty input two times", [A, final(0, ID_0, ""), repeat(ID_0, "")], [{}]],
      ["{} after an empty input", [A, final(0, ID_0, ""), repeat(ID_0, "{}")], [{}]],
      ["{} after an absent input", [A, final(0, ID_0), repeat(ID_0, "{}")], [{}]],
      ["streamed input, no final input two times", [...streamed, repeat(ID_0)], [{ x: 1 }]],
      ["streamed input, then the same input", [...streamed, repeat(ID_0, X1)], [{ x: 1 }]],
    ] as const satisfies ReadonlyArray<readonly [string, readonly Wire[], unknown]>) {
      it(`valid: ${name}`, async () => {
        expect(await inputs(events)).toEqual([...expected])
      })
    }
  })

  describe(`${provider}: a call_id or a name that comes first in the final item`, () => {
    const TEXT = '{"x":1}'
    /** An item event at index 0 with only the fields that are given. */
    const event = (kind: "added" | "done", fields: Record<string, unknown>): Wire => ({
      type: `response.output_item.${kind}`,
      ...{ output_index: 0, item: { type: "function_call", ...fields } },
    })
    const full = { id: "fc_0", call_id: "call_0", name: "Test", arguments: TEXT }
    const noCallId = event("added", { id: "fc_0", name: "Test" })
    const noName = event("added", { id: "fc_0", call_id: "call_0" })
    const last = event("done", full)

    for (const [name, events] of [
      ["different call_id", [noCallId, last, event("done", { ...full, call_id: "x" })]],
      ["different name", [noName, last, event("done", { ...full, name: "Other" })]],
      [
        "different call_id, no index",
        [noCallId, last, noIndex(event("done", { ...full, call_id: "x" }))],
      ],
      [
        "different name, no index",
        [noName, last, noIndex(event("done", { ...full, name: "Other" }))],
      ],
      [
        "only a different call_id",
        [noCallId, last, event("done", { call_id: "x", arguments: TEXT })],
      ],
      ["only a different name", [noName, last, event("done", { name: "Other", arguments: TEXT })]],
      [
        "anonymous repeat with a different input",
        [itemEvent("added", 0, ID_0), last, noIndex(event("done", { arguments: '{"x":2}' }))],
      ],
      [
        "the learned call_id at a different index",
        [noCallId, last, { ...last, ...{ output_index: 1 } }],
      ],
    ] as const satisfies ReadonlyArray<readonly [string, readonly Wire[]]>) {
      it(`${name}: nothing runs`, async () => {
        await expectNotRun(events)
      })
    }
    for (const [name, opening] of [
      ["call_id", noCallId],
      ["name", noName],
    ] as const) {
      it(`valid: an identical ${name}, or none`, async () => {
        const { call_id: _c, name: _n, ...anonymous } = full
        const repeats = [last, noIndex(last), event("done", anonymous)]
        expect(await inputs([opening, last, ...repeats])).toEqual([{ x: 1 }])
      })
    }
  })

  describe(`${provider}: the owner of a repeated final item`, () => {
    const TEXT = '{"x":1}'
    const C = { id: "C", call_id: "C" }
    const D = { id: "D", call_id: "C" }
    const closed = [itemEvent("added", 0, {}), itemEvent("done", 0, C, TEXT)]
    const two = [
      itemEvent("added", 0, ID_0),
      itemEvent("added", 0, ID_1),
      itemEvent("done", 0, ID_0, TEXT),
      itemEvent("done", 0, ID_1, TEXT),
    ]

    for (const [name, events] of [
      ["a new id after the close, no index", [...closed, noIndex(itemEvent("done", 0, D, TEXT))]],
      ["a new id after the close", [...closed, itemEvent("done", 0, D, TEXT)]],
      ["two closed calls at its index", [...two, itemEvent("done", 0, {}, TEXT)]],
      ["two closed calls at its index, no input", [...two, itemEvent("done", 0, {})]],
    ] as const satisfies ReadonlyArray<readonly [string, readonly Wire[]]>) {
      it(`${name}: nothing runs`, async () => {
        await expectNotRun(events)
      })
    }
    it("valid: its ids name one of two closed calls at its index", async () => {
      const events = [...two, itemEvent("done", 0, ID_0, TEXT)]
      expect(await inputs(events)).toEqual([{ x: 1 }, { x: 1 }])
    })
    for (const kind of ["delta", "done"] as const) {
      it(`a late arguments.${kind} with {} after an empty input: nothing runs`, async () => {
        const start = [itemEvent("added", 0, ID_0), itemEvent("done", 0, ID_0, "")]
        await expectNotRun([...start, argsEvent(kind, 0, "fc_0", "{}")])
      })
    }
  })

  describe(`${provider}: a first final item with no index`, () => {
    const TEXT = '{"x":1}'
    const LAST = '{"y":2}'
    const B1 = { id: "i1", call_id: "c1" }
    /** An item event with exactly these item fields. */
    const event = (kind: "added" | "done", index: number, fields: Record<string, unknown>) =>
      ({
        type: `response.output_item.${kind}`,
        ...{ output_index: index, item: { type: "function_call", ...fields } },
      }) satisfies Wire
    const first = (fields: Record<string, unknown>, text = LAST) =>
      noIndex(event("done", 0, { ...fields, arguments: text }))
    const closedA = [itemEvent("added", 0, ID_0), itemEvent("done", 0, ID_0, TEXT)]
    const start = [...closedA, event("added", 1, { ...B1, name: "N1" })]
    const normalB = itemEvent("done", 1, ID_1, LAST)

    for (const [name, events] of [
      ["only the name", [...start, first({ name: "N1" })]],
      ["no fields", [...start, first({})]],
      ["an unknown id", [...start, first({ id: "i9" })]],
      ["an unknown id with the name", [...start, first({ id: "i9", name: "N1" })]],
      [
        "an unknown id, a call with no ids",
        [...closedA, event("added", 1, { name: "N1" }), first({ id: "i9", name: "N1" })],
      ],
      [
        "an unknown call_id, a call with only an id",
        [...closedA, event("added", 1, { id: "i1" }), first({ call_id: "c9" })],
      ],
      ["its id with a different call_id", [...start, first({ id: "i1", call_id: "c9" })]],
      ["its call_id with a different id", [...start, first({ id: "i9", call_id: "c1" })]],
      ["its ids with a different name", [...start, first({ ...B1, name: "Other" })]],
      ["the id of A with a different input", [...start, first(ID_0)]],
      ["the id of A with the call_id of B", [...start, first({ id: "fc_0", call_id: "c1" })]],
      [
        "an id that a closed and an open call share",
        [
          itemEvent("added", 0, ID_0),
          itemEvent("done", 0, ID_0, TEXT),
          itemEvent("added", 1, { id: "fc_0" }),
          first({ id: "fc_0" }),
        ],
      ],
      [
        "two open calls, only the name",
        [
          itemEvent("added", 0, ID_0),
          event("added", 1, { ...B1, name: "N1" }),
          first({ name: "N1" }),
          itemEvent("done", 0, ID_0, TEXT),
        ],
      ],
      ["one call, a different id", [itemEvent("added", 0, ID_0), first({ id: "i9" })]],
      ["one call, a different call_id", [itemEvent("added", 0, ID_0), first({ call_id: "c9" })]],
      [
        "one call, a different name",
        [itemEvent("added", 0, ID_0), first({ ...ID_0, name: "Other" })],
      ],
      [
        "one call, its learned id changes",
        [itemEvent("added", 0, {}), first({ id: "i1" }), first({ id: "i9" })],
      ],
    ] as const satisfies ReadonlyArray<readonly [string, readonly Wire[]]>) {
      it(`${name}: nothing runs`, async () => {
        await expectNotRun(events)
      })
    }

    const both = [{ x: 1 }, { y: 2 }]
    for (const [name, events, expected] of [
      ["its two ids", [...start, first(B1)], both],
      ["only its id", [...start, first({ id: "i1" })], both],
      ["only its call_id", [...start, first({ call_id: "c1" })], both],
      [
        "its call_id, and an id that was absent",
        [...closedA, event("added", 1, { call_id: "c1" }), first(B1)],
        both,
      ],
      [
        "a repeat of A, then a normal final item",
        [...closedA, itemEvent("added", 1, ID_1), first(ID_0, TEXT), normalB],
        both,
      ],
      ["one call, its ids", [itemEvent("added", 0, ID_0), first(ID_0)], [{ y: 2 }]],
      ["one call, no fields", [itemEvent("added", 0, ID_0), first({})], [{ y: 2 }]],
      [
        "one call, an id that was absent",
        [itemEvent("added", 0, {}), first({ id: "i1" })],
        [{ y: 2 }],
      ],
      [
        "one call so far, no fields, then a second call",
        [itemEvent("added", 0, ID_0), first({}, TEXT), itemEvent("added", 1, ID_1), normalB],
        both,
      ],
    ] as const satisfies ReadonlyArray<readonly [string, readonly Wire[], unknown]>) {
      it(`valid: ${name}`, async () => {
        expect(await inputs(events)).toEqual([...expected])
      })
    }
  })
}
