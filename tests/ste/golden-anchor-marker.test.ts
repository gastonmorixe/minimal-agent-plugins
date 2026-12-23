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

describe("golden leaf diff: removed cache_control on system[2] (afterInstructions)", () => {
  const GLOBAL = { type: "ephemeral", ttl: "1h", scope: "global" }
  const SESSION = { type: "ephemeral", ttl: "1h" }

  function sysGolden(opts?: {
    marks?: number[]
    afterInstructionsText?: string
    includeSessionContext?: boolean
    extraKeyOn2?: boolean
    extraMarkedBlock?: boolean
  }) {
    const marks = opts?.marks ?? [1, 2, 3]
    const block = (k: number, text: string, marker: unknown = SESSION) =>
      marks.includes(k) ? { type: "text", text, cache_control: marker } : { type: "text", text }
    const sys: Array<Record<string, unknown>> = [
      block(0, "identity"),
      block(1, "instructions", GLOBAL),
      {
        ...block(2, opts?.afterInstructionsText ?? "host values"),
        ...(opts?.extraKeyOn2 ? { extra: 1 } : {}),
      },
    ]
    if (opts?.includeSessionContext !== false) {
      sys.push(block(3, "session context"))
    }
    if (opts?.extraMarkedBlock) {
      sys.push({ type: "text", text: "extra", cache_control: SESSION })
    }
    return { requests: [{ system: sys }] }
  }

  const before = sysGolden({ marks: [1, 2, 3] })

  test("removing cache_control from system[2] with marked sessionContext at system[3] passes", () => {
    expect(goldenProblems("g.json", before, sysGolden({ marks: [1, 3] }))).toEqual([])
  })

  test("kills 'wrong index': removing cache_control from system[1] or system[3] fails", () => {
    expect(goldenProblems("g.json", before, sysGolden({ marks: [2, 3] }))).toEqual([
      "shape $.requests[0].system[1]{-cache_control}",
    ])
    expect(goldenProblems("g.json", before, sysGolden({ marks: [1, 2] }))).toEqual([
      "shape $.requests[0].system[3]{-cache_control}",
    ])
  })

  test("kills 'missing sessionContext': removing system[2] marker without marked block at k > 2 fails", () => {
    const noSessionBefore = sysGolden({ marks: [1, 2], includeSessionContext: false })
    const noSessionAfter = sysGolden({ marks: [1], includeSessionContext: false })
    expect(goldenProblems("g.json", noSessionBefore, noSessionAfter)).toEqual([
      "shape $.requests[0].system[2]{-cache_control}",
    ])
    // Even if system[3] exists, it must carry cache_control.
    expect(
      goldenProblems("g.json", sysGolden({ marks: [1, 2] }), sysGolden({ marks: [1] })),
    ).toEqual(["shape $.requests[0].system[2]{-cache_control}"])
  })

  test("kills 'too many remaining markers': fails when > 2 system markers remain", () => {
    const fourBefore = sysGolden({ marks: [1, 2, 3], extraMarkedBlock: true })
    const threeAfter = sysGolden({ marks: [1, 3], extraMarkedBlock: true })
    expect(goldenProblems("g.json", fourBefore, threeAfter)).toEqual([
      "shape $.requests[0].system[2]{-cache_control}",
    ])
  })

  test("kills 'hides text change': changed system[2] text with the removal fails", () => {
    expect(
      goldenProblems(
        "g.json",
        before,
        sysGolden({ marks: [1, 3], afterInstructionsText: "changed host values" }),
      ),
    ).toEqual(["shape $.requests[0].system[2]{-cache_control}"])
  })

  test("kills 'non-cache_control key': removing another key from system[2] fails", () => {
    const withExtra = sysGolden({ marks: [1, 3], extraKeyOn2: true })
    expect(goldenProblems("g.json", withExtra, sysGolden({ marks: [1, 3] }))).toEqual([
      "shape $.requests[0].system[2]{-extra}",
    ])
  })
})
