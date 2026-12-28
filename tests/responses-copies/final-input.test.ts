/**
 * The input that runs when the deltas and the final values of a call differ,
 * from each Responses translator to the core assembler: the last complete
 * value of the server wins.
 *
 * @module tests/responses-copies/final-input.test
 */

import { describe, expect, it } from "bun:test"

import { assembleStreamedResponse } from "../../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"

import { replay, TRANSLATORS } from "./copies.ts"

type Wire = { type: string }

const CREATED = { type: "response.created", response: { id: "r", model: "m" } }
const COMPLETED = { type: "response.completed", response: { id: "r", status: "completed" } }
const X = '{"v":"X"}'
const Y = '{"v":"Y"}'

const ITEM = { type: "function_call", id: "fc_0", call_id: "call_0", name: "Demo" }
const OPEN = { type: "response.output_item.added", output_index: 0, item: ITEM }
const args = (kind: "delta" | "done", text: string): Wire => ({
  type: `response.function_call_arguments.${kind}`,
  ...{ output_index: 0, item_id: "fc_0", [kind === "delta" ? "delta" : "arguments"]: text },
})
const close = (text?: string): Wire => ({
  type: "response.output_item.done",
  ...{ output_index: 0, item: { ...ITEM, ...(text === undefined ? {} : { arguments: text }) } },
})

for (const [provider, translate] of TRANSLATORS) {
  const assemble = async (events: readonly Wire[]) => {
    async function* wire() {
      yield* [CREATED, OPEN, ...events, COMPLETED]
    }
    const gen = assembleStreamedResponse(translate(wire()))
    let next = await gen.next()
    while (!next.done) next = await gen.next()
    return next.value
  }

  describe(`${provider}: the input that runs`, () => {
    for (const [name, events, input, inputSource] of [
      [
        "delta X, arguments.done Y",
        [args("delta", X), args("done", Y), close()],
        { v: "Y" },
        "final",
      ],
      ["arguments.done X, final item Y", [args("done", X), close(Y)], { v: "Y" }, "final"],
      ["delta X, final item Y", [args("delta", X), close(Y)], { v: "Y" }, "final"],
      [
        "delta X, arguments.done X, final item Y",
        [args("delta", X), args("done", X), close(Y)],
        { v: "Y" },
        "final",
      ],
      [
        "arguments.done X, arguments.done Y",
        [args("done", X), args("done", Y), close()],
        { v: "Y" },
        "final",
      ],
      ["delta X, final item {}", [args("delta", X), close("{}")], {}, "final"],
      ["cut delta, final item Y", [args("delta", '{"v"'), close(Y)], { v: "Y" }, "final"],
      ["final item Y", [close(Y)], { v: "Y" }, "final"],
      ["final item {}", [close("{}")], {}, "final"],
      ["delta X", [args("delta", X), close()], { v: "X" }, undefined],
      [
        "delta X, empty final values",
        [args("delta", X), args("done", ""), close("")],
        { v: "X" },
        undefined,
      ],
      ["no arguments", [close()], {}, "default"],
      ["empty arguments", [args("delta", ""), args("done", ""), close("")], {}, "default"],
    ] as const satisfies ReadonlyArray<
      readonly [string, readonly Wire[], object, string | undefined]
    >) {
      it(`${name}: source ${inputSource ?? "absent"}`, async () => {
        const reply = await assemble(events)
        expect(reply.blocks).toEqual([{ type: "tool_use", id: "call_0", name: "Demo", input }])
        expect(reply.toolInputFaults).toBeUndefined()
        const canonical = await replay(translate, [CREATED, OPEN, ...events, COMPLETED])
        const stops = canonical.filter((e) => e.type === "tool_use_stop")
        expect(stops).toStrictEqual([
          { type: "tool_use_stop", index: 0, input, ...(inputSource && { inputSource }) },
        ])
      })
    }

    for (const text of ["[1]", '"text"', "null", "7", '{"v":']) {
      it(`a final text that is not a JSON object rejects the reply: ${text}`, async () => {
        for (const events of [
          [close(text)],
          [args("delta", X), close(text)],
          [args("delta", X), args("done", text), close()],
        ]) {
          await expect(assemble(events)).rejects.toThrow("The tools in this response were not run")
        }
      })
    }
  })
}
