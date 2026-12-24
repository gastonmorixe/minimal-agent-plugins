/**
 * Tests of the `batch` hardening: refs to failed steps and input keys (H-02)
 * and the computed `center` of a ref. The daemon and the clock are fakes.
 *
 * @module lib/batch-hardening.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { describe, expect, test } from "bun:test"

import { type BatchBody, executeBatch, resolveRefPath, resolveStepRefs } from "./batch.ts"
import type { DaemonResponse, SocketFetch } from "./client.ts"
import { withFakeInputSession } from "./fake-input-session.ts"
import { validateToolInput } from "./routes.ts"

type Body = Record<string, unknown>

const ok = (body: Body): DaemonResponse => ({ status: 200, body })
const PRESS = { action: "perform", axAction: "AXPress" }

/** Run a batch on a fake daemon, with a record of each request. */
async function batch(
  sequence: Body[],
  socketFetch: SocketFetch,
  more: Body = {},
): Promise<{ body: BatchBody; isError: boolean; seen: Array<{ route: string; body: Body }> }> {
  const seen: Array<{ route: string; body: Body }> = []
  let t = 0
  const r = await executeBatch(
    { sequence, ...more },
    {
      now: () => t,
      sleep: async (ms) => {
        t += ms
      },
      endInputSession: async () => {},
      socketFetch: withFakeInputSession(async (route, body, opts) => {
        seen.push({ route, body: body ?? {} })
        return socketFetch(route, body, opts)
      }),
    },
  )
  if (r.kind !== "done") throw new Error(`unexpected kind ${r.kind}`)
  return { body: r.body, isError: r.isError, seen }
}

describe("H-02: a ref to a failed step", () => {
  test("a ref to a failed step fails, and never reads an older step or the error body", async () => {
    for (const el of ["$prev.el", "$1.el", "$1.element.el"]) {
      const r = await batch(
        [
          { action: "find", role: "AXButton" },
          { action: "describe", el: "e5" },
          { ...PRESS, el },
        ],
        async (route) =>
          route === "find"
            ? ok({ matches: [{ el: "e1" }], count: 1 })
            : { status: 500, body: { error: "bad", el: "e66", element: { el: "e66" } } },
        { stopOnError: false },
      )
      expect(r.seen.map((s) => s.route)).toEqual(["find", "describe"])
      expect(r.body.results[2]?.ok).toBe(false)
      expect(r.body.results[2]?.error).toContain("step 1 failed")
    }
  })

  test("a step after a step with bad input also fails, and an older good step stays usable", async () => {
    const r = await batch(
      [
        { action: "find", role: "AXButton" },
        { action: "perform" },
        { ...PRESS, el: "$prev.el" },
        { ...PRESS, el: "$0.el" },
      ],
      async (route) => ok(route === "find" ? { matches: [{ el: "e1" }], count: 1 } : { ok: true }),
      { stopOnError: false },
    )
    expect(r.body.results.map((s) => s.ok)).toEqual([true, false, false, true])
    expect(r.body.results[2]?.error).toContain("step 1 failed")
    expect(r.seen.at(-1)?.body.el).toBe("e1")
  })
})

describe("H-02: input keys and values", () => {
  test("a ref that gives null is an error", () => {
    const r = resolveStepRefs({ action: "activate", windowId: "$0.windowId" }, [{ windowId: null }])
    expect(r.ok).toBe(false)
  })

  test("a ref field that is not a string is an error", () => {
    for (const ref of [5, true, { el: "e1" }, ["e1"]]) {
      const r = resolveStepRefs({ ...PRESS, ref }, [])
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).toContain("ref")
      expect(resolveStepRefs({ ...PRESS, el: "e1", ref }, []).ok).toBe(false)
    }
  })

  test("a prototype key is an error, and never sets a field", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const input = JSON.parse(`{"action":"windows","${key}":{"pid":-5}}`) as Body
      const alone = validateToolInput(input)
      expect(alone.ok).toBe(false)
      if (!alone.ok) expect(alone.error).toContain(key)
      expect(validateToolInput({ action: "batch", sequence: [input] }).ok).toBe(false)
    }
  })

  test("mouse with no op is a move, and needs x and y", () => {
    expect(validateToolInput({ action: "mouse", x: 1 }).ok).toBe(false)
    expect(validateToolInput({ action: "mouse", x: 1, y: 2 })).toEqual({
      ok: true,
      route: "mouse",
      body: { op: "move", x: 1, y: 2 },
    })
  })

  test("steps is not an alias of sequence", () => {
    const r = validateToolInput({ action: "batch", steps: [{ action: "ping" }] })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain("sequence")
  })
})

describe("H-10: unknown keys on a batch step", () => {
  test("an unknown key stops the batch before the first step and names the key", () => {
    const r = validateToolInput({
      action: "batch",
      sequence: [{ action: "ping" }, { action: "find", role: "AXButton", titel: "OK" }],
    })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error).toContain("step 1")
      expect(r.error).toContain("'titel'")
    }
  })

  test("ref is a known key", () => {
    expect(
      validateToolInput({ action: "batch", sequence: [{ ...PRESS, ref: "$prev.el" }] }).ok,
    ).toBe(true)
  })
})

describe("the computed center of a ref", () => {
  const bbox = [10, 20, 30, 41]
  const bodies = [
    { matches: [{ el: "e1" }, { el: "e2", bbox }], count: 2 },
    { bbox },
    { element: { el: "e3", bbox } },
    { windows: [{ windowId: 5, bbox }] },
  ]

  test("each place with a bbox gives x + w/2 and y + h/2", () => {
    for (const base of [
      "$0.matches[1].center",
      "$1.center",
      "$2.element.center",
      "$2.center",
      "$3.windows[0].center",
      "$prev.windows[0].center",
    ]) {
      expect(resolveRefPath(bodies, `${base}[0]`)).toEqual({ ok: true, value: 25 })
      expect(resolveRefPath(bodies, `${base}[1]`)).toEqual({ ok: true, value: 40.5 })
      expect(resolveRefPath(bodies, `${base}[2]`).ok).toBe(false)
    }
  })

  test("a bbox with no area or a missing value makes the ref fail", () => {
    for (const bad of [
      [1, 2, 0, 4],
      [1, 2, 3, 0],
      [1, 2, -3, 4],
      [1, 2, 3],
      [1, 2, null, 4],
      ["1", 2, 3, 4],
      [],
      null,
      undefined,
    ]) {
      const r = resolveRefPath([{ matches: [{ el: "e1", bbox: bad }] }], "$0.matches[0].center[0]")
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).toContain("bbox")
    }
  })

  test("a batch clicks an element, and the result text has no center", async () => {
    const r = await batch(
      [
        { action: "find", role: "AXButton" },
        { action: "mouse", op: "click", x: "$0.matches[0].center[0]", y: "$0.center[1]" },
      ],
      async (route) =>
        ok(route === "find" ? { matches: [{ el: "e1", bbox }], count: 1 } : { ok: true }),
    )
    expect(r.isError).toBe(false)
    expect(r.seen[1]?.body).toEqual({ op: "click", x: 25, y: 40.5 })
    expect(JSON.stringify(r.body)).not.toContain("center")
  })
})
