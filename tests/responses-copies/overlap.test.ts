/**
 * Two function calls that are open at the same time, from each Responses
 * translator to the core assembler: each call keeps its own arguments.
 *
 * @module tests/responses-copies/overlap.test
 */

import { describe, expect, it } from "bun:test"

import { assembleStreamedResponse } from "../../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"

import { TRANSLATORS } from "./copies.ts"

const item = (n: number) => ({
  type: "function_call",
  id: `fc_${n}`,
  call_id: `call_${n}`,
  name: `Demo${n}`,
})

describe("overlapping function calls keep their own arguments", () => {
  for (const [provider, translate] of TRANSLATORS) {
    for (const order of [
      [0, 1],
      [1, 0],
    ]) {
      it(`${provider}, done order ${order.join(", ")}`, async () => {
        async function* wire() {
          yield { type: "response.created", response: { id: "r", model: "m" } }
          for (const n of [0, 1]) {
            yield { type: "response.output_item.added", output_index: n, item: item(n) }
          }
          for (const n of order) {
            const done = { ...item(n), status: "completed", arguments: `{"n":${n}}` }
            yield { type: "response.output_item.done", output_index: n, item: done }
          }
          yield { type: "response.completed", response: { id: "r", status: "completed" } }
        }
        const gen = assembleStreamedResponse(translate(wire()))
        let next = await gen.next()
        while (!next.done) next = await gen.next()
        expect(next.value.blocks).toEqual(
          [0, 1].map((n) => ({
            type: "tool_use",
            id: `call_${n}`,
            name: `Demo${n}`,
            input: { n },
          })),
        )
      })
    }
  }
})
