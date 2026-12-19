/**
 * Tests of the narrow golden rule for the dropped anchor marker
 * (`golden-anchor-marker.ts`), through the real golden comparator.
 */
import { describe, expect, test } from "bun:test"

import { goldenProblems } from "./ste-golden-shape.test.ts"

const TAIL = { type: "ephemeral", ttl: "5m" }

/**
 * One golden with a tail marker on message 4.
 *
 * @param marks - The other message indexes that carry a marker.
 * @param text - The text of message 2.
 * @returns The golden.
 */
function request(marks: number[], text = "u1") {
  const block = (t: string, k: number) =>
    marks.includes(k) ? { cache_control: TAIL, type: "text", text: t } : { type: "text", text: t }
  return {
    requests: [
      {
        messages: [
          { role: "user", content: [block("u0", 0)] },
          { role: "assistant", content: [block("a0", 1)] },
          { role: "user", content: [block(text, 2)] },
          { role: "assistant", content: [block("a1", 3)] },
          { role: "user", content: [{ cache_control: TAIL, type: "text", text: "u2" }] },
        ],
      },
    ],
  }
}

describe("golden leaf diff: the dropped anchor marker (core c743f32, 3 system markers)", () => {
  const before = request([2])

  test("the anchor removed, only the tail marker left, passes", () => {
    expect(goldenProblems("g.json", before, request([]))).toEqual([])
  })

  test("kills 'any removal': a removal while another message marker stays fails", () => {
    expect(goldenProblems("g.json", request([0, 2]), request([0]))).toEqual([
      "shape $.requests[0].messages[2].content[0]{-cache_control}",
    ])
  })

  test("kills 'tail removal': removing the tail marker fails", () => {
    const after = request([2])
    const tail = after.requests[0]?.messages[4]?.content[0]
    if (tail) delete (tail as { cache_control?: unknown }).cache_control
    expect(goldenProblems("g.json", before, after)).toContain(
      "shape $.requests[0].messages[4].content[0]{-cache_control}",
    )
  })

  test("kills 'hides other changes': a changed block text with the removal fails", () => {
    expect(goldenProblems("g.json", before, request([], "changed"))).toEqual([
      "shape $.requests[0].messages[2].content[0]{-cache_control}",
    ])
  })
})
