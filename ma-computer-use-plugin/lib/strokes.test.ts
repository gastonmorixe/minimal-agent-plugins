/**
 * Tests of `mouse` `op:"path"` on the TypeScript side: the input check, the map
 * from `view` to `box` with one scale, the curve, the limits, and the request
 * that the helper gets, also as a step of a `batch`.
 *
 * @module lib/strokes.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, test } from "bun:test"

import { executeBatch } from "./batch.ts"
import type { SocketFetch } from "./client.ts"
import { withFakeInputSession } from "./fake-input-session.ts"
import { summarize } from "./render.ts"
import { validateToolInput } from "./routes.ts"
import {
  CURVE_TOLERANCE,
  END_ROUNDS,
  HELPER_TIMES,
  MAX_PATH_INPUT_POINTS,
  MAX_PATH_STROKES,
  MAX_SEGMENT_PARTS,
  MAX_SETTLED_SECONDS,
  pathSeconds,
  SETTLE_STEPS,
} from "./strokes.ts"

const PATH = { action: "mouse", op: "path", windowId: 7 }
const LINE = [
  [0, 0, 10, 10],
  [20, 20, 30, 30, 40, 20],
]

/** The strokes that the helper gets, without the small steps of {@link SETTLE_STEPS}. */
function sent(input: Record<string, unknown>): number[][] {
  const r = validateToolInput({ ...PATH, ...input })
  expect(r).toMatchObject({ ok: true })
  if (!r.ok) return []
  const given = r.body.given as number[][] | undefined
  return (r.body.strokes as number[][]).map((stroke, i) => {
    const own = given?.[i]
    if (!own) return stroke
    const all = points(stroke)
    // All points after the last one of the model are steps.
    if (input.curve === true) return all.slice(0, (own.at(-1) ?? 0) + 1).flat()
    return own.flatMap((k) => all[k] ?? [])
  })
}

/** The error of an input that must fail. */
function errorOf(input: Record<string, unknown>): string {
  const r = validateToolInput({ ...PATH, strokes: LINE, ...input })
  expect(r.ok).toBe(false)
  return r.ok ? "" : r.error
}

/** The points of a flat stroke. */
function points(stroke: number[] | undefined): Array<[number, number]> {
  const flat = stroke ?? []
  return Array.from({ length: flat.length / 2 }, (_, i) => [
    flat[2 * i] as number,
    flat[2 * i + 1] as number,
  ])
}

describe("path: the map from view to box", () => {
  test("with no view, the points are screen points and stay the same", () => {
    expect(sent({ strokes: LINE })).toEqual(LINE)
  })

  test("a wide box uses the scale of the height, and the drawing is in its center", () => {
    const strokes = [[0, 0, 1000, 700]]
    // Scale 0.5: 500 x 350 in a box of 700 x 350, so 100 points stay on each side.
    expect(sent({ strokes, view: [1000, 700], box: [10, 20, 700, 350] })).toEqual([
      [110, 20, 610, 370],
    ])
  })

  test("a high box uses the scale of the width", () => {
    expect(
      sent({ strokes: [[0, 0, 1000, 700]], view: [1000, 700], box: [0, 100, 2000, 1600] }),
    ).toEqual([[0, 200, 2000, 1600]])
  })

  test("a circle stays round in a box of a different shape", () => {
    const circle = Array.from({ length: 13 }, (_, i) => {
      const a = (i / 12) * 2 * Math.PI
      return [500 + 200 * Math.cos(a), 350 + 200 * Math.sin(a)]
    }).flat()
    for (const curve of [false, true]) {
      const [stroke] = sent({
        strokes: [circle],
        view: [1000, 700],
        box: [-300, 50, 1500, 420],
        curve,
      })
      const radii = points(stroke).map(([x, y]) => Math.hypot(x - 450, y - 260))
      expect(Math.min(...radii)).toBeGreaterThan(120 - 1)
      expect(Math.max(...radii)).toBeLessThan(120 + 1)
    }
  })

  test("the helper gets no box, no view and no curve", () => {
    const r = validateToolInput({
      ...PATH,
      strokes: LINE,
      view: [100, 100],
      box: [0, 0, 100, 100],
      curve: true,
      button: "left",
    })
    expect(r.ok && Object.keys(r.body).sort()).toEqual([
      "button",
      "given",
      "op",
      "strokes",
      "windowId",
    ])
  })
})

describe("path: the curve", () => {
  const ZIGZAG = [0, 0, 100, 80, 200, 0, 300, 80]

  test("it goes through each given point, in the same sequence", () => {
    const got = points(sent({ strokes: [ZIGZAG], curve: true })[0])
    let from = 0
    for (const [x, y] of points(ZIGZAG)) {
      const at = got.findIndex((p, i) => i >= from && p[0] === x && p[1] === y)
      expect(at, `${x},${y}`).toBeGreaterThanOrEqual(from)
      from = at + 1
    }
    expect(got.length).toBeGreaterThan(points(ZIGZAG).length)
    expect(got.length).toBeLessThanOrEqual(3 * MAX_SEGMENT_PARTS + 1)
  })

  test("a straight line and 2 points get no more points", () => {
    expect(sent({ strokes: [[0, 0, 50, 50]], curve: true })).toEqual([[0, 0, 50, 50]])
    expect(sent({ strokes: [[0, 0, 100, 0, 200, 0]], curve: true })).toEqual([
      [0, 0, 100, 0, 200, 0],
    ])
  })

  test("it is smooth: no large angle between two parts at a given point", () => {
    const got = points(sent({ strokes: [ZIGZAG], curve: true })[0])
    const at = got.findIndex((p) => p[0] === 100 && p[1] === 80)
    const angle = (a: number, b: number): number => {
      const [p, q] = [got[a], got[b]] as [[number, number], [number, number]]
      return Math.atan2(q[1] - p[1], q[0] - p[0])
    }
    // The straight lines have an angle of 77 degrees there.
    const turn = Math.abs(angle(at, at + 1) - angle(at - 1, at)) * (180 / Math.PI)
    expect(turn).toBeLessThan(40)
    expect(CURVE_TOLERANCE).toBeLessThanOrEqual(1)
  })

  test("a point that comes two times gives only finite numbers", () => {
    const strokes = [
      [5, 5, 5, 5],
      [0, 0, 0, 0, 50, 90, 50, 90, 100, 0],
    ]
    const got = sent({ strokes, curve: true })
    expect(got[0]).toEqual([5, 5, 5, 5])
    expect(got.flat().every(Number.isFinite)).toBe(true)
  })

  test("a curve at the edge of the view does not leave the view", () => {
    const strokes = [[0, 50, 50, 0, 60, 0, 100, 50, 60, 100, 50, 100, 0, 50]]
    const got = sent({ strokes, view: [100, 100], box: [200, 200, 100, 100], curve: true })
    for (const n of got.flat()) {
      expect(n).toBeGreaterThanOrEqual(200)
      expect(n).toBeLessThanOrEqual(300)
    }
  })
})

describe("path: the given points", () => {
  /** The body that the helper gets. */
  function body(input: Record<string, unknown>): Record<string, unknown> {
    const r = validateToolInput({ ...PATH, ...input })
    expect(r).toMatchObject({ ok: true })
    return r.ok ? r.body : {}
  }

  test("a curve tells the helper the index of each given point", () => {
    const zigzag = [0, 0, 100, 80, 200, 0, 300, 80]
    const r = body({ strokes: [zigzag, [0, 0, 9, 9]], curve: true })
    const given = r.given as number[][]
    const strokes = r.strokes as number[][]
    expect(given).toHaveLength(2)
    expect(given[0]?.map((i) => points(strokes[0])[i])).toEqual(points(zigzag))
    expect(points(strokes[0]).length).toBeGreaterThan(4)
    expect(given[1]).toEqual([0, 1])
  })

  test("a point that comes two times counts one time", () => {
    const r = body({ strokes: [[0, 0, 0, 0, 50, 90, 50, 90, 100, 0]], curve: true })
    const all = points((r.strokes as number[][])[0])
    expect((r.given as number[][])[0]?.map((i) => all[i])).toEqual([
      [0, 0],
      [50, 90],
      [100, 0],
    ])
  })

  test("with no added point the helper gets no list, also when the model gives one", () => {
    expect(body({ strokes: [[5, 5, 5, 5]] })).not.toHaveProperty("given")
    expect(body({ strokes: [[5, 5, 5, 5]], given: [[0]] })).not.toHaveProperty("given")
  })
})

describe("path: the small steps at an end and a corner", () => {
  /** The points of the first stroke, and the indexes that the model gave. */
  function first(input: Record<string, unknown>) {
    const r = validateToolInput({ ...PATH, ...input })
    if (!r.ok) throw new Error(r.error)
    const all = points((r.body.strokes as number[][])[0])
    return { all, given: (r.body.given as number[][] | undefined)?.[0] ?? all.map((_, i) => i) }
  }
  const corner = SETTLE_STEPS.length
  const steps = corner * END_ROUNDS

  test("the end point is exact, and the steps go back on the line", () => {
    const { all, given } = first({ strokes: [[0, 0, 100, 0]] })
    expect(SETTLE_STEPS.at(-1)).toBe(0)
    expect(all.at(-1)).toEqual([100, 0])
    expect(all.slice(2)).toEqual(
      Array(END_ROUNDS)
        .fill(SETTLE_STEPS)
        .flat()
        .map((s) => [100 - s, 0]),
    )
    expect([corner, steps]).toEqual([3, 9])
    expect(given).toEqual([0, 1])
  })

  test("a corner of 90 degrees gets steps, and given has only the points of the model", () => {
    const { all, given } = first({ strokes: [[0, 0, 100, 0, 100, 100]] })
    expect(all).toHaveLength(3 + corner + steps)
    expect(given).toEqual([0, 1, 2 + corner])
    expect(given.map((i) => all[i])).toEqual([
      [0, 0],
      [100, 0],
      [100, 100],
    ])
  })

  test("a smooth curve and a turn of less than 45 degrees get steps only at the end", () => {
    const circle = Array.from({ length: 13 }, (_, i) => {
      const a = (i / 12) * 2 * Math.PI
      return [500 + 200 * Math.cos(a), 350 + 200 * Math.sin(a)]
    }).flat()
    const curve = first({ strokes: [circle], curve: true })
    expect(curve.given).toHaveLength(13)
    expect(curve.all).toHaveLength((curve.given.at(-1) ?? 0) + 1 + steps)
    const plain = first({ strokes: [circle] })
    expect(plain.given).toEqual([...Array(13).keys()])
  })

  test("a line that is shorter than a step does not go past its start", () => {
    const { all } = first({ strokes: [[10, 10, 10.5, 10]] })
    for (const [x] of all) {
      expect(x).toBeGreaterThanOrEqual(10)
      expect(x).toBeLessThanOrEqual(10.5)
    }
    expect(all.at(-1)).toEqual([10.5, 10])
  })

  test("the time stays in the limit of the helper: fewer steps, never fewer points", () => {
    const smooth = Array.from({ length: 12 }, (_, i) => [100 + 40 * i, 300 + i * i]).flat()
    const zigzag = Array.from({ length: 12 }, (_, i) => [100 + 40 * i, i % 2 ? 200 : 300]).flat()
    const plan = (strokes: number[][]) => {
      const r = validateToolInput({ ...PATH, strokes })
      if (!r.ok) throw new Error(r.error)
      const out = r.body.strokes as number[][]
      const given = r.body.given as number[][] | undefined
      return { out, given, seconds: pathSeconds(out, given) }
    }
    // 30 s, less 1 s of margin, 5 s for a quiet user and some time to activate the app.
    expect(MAX_SETTLED_SECONDS).toBe(20)
    const cornersOf = (n: number) => points(plan(Array(n).fill(zigzag)).out[0]).length - 12
    // The same look for each count that the guide permits only while the time is there.
    expect([1, 10, 20].map(cornersOf)).toEqual(Array(3).fill(10 * corner + steps))
    expect(cornersOf(40)).toBe(steps)
    for (const count of [10, 20, 30, 40]) {
      for (const line of [smooth, zigzag]) {
        const { out, given, seconds } = plan(Array(count).fill(line))
        expect(seconds).toBeLessThanOrEqual(MAX_SETTLED_SECONDS)
        expect(out[0]?.slice(-2)).toEqual(line.slice(-2))
        expect(given?.[0]).toHaveLength(12)
      }
    }
    // 60 lines have no time for steps. All their points stay.
    expect(plan(Array(60).fill(zigzag)).out[0]).toEqual(zigzag)
    // 300 short lines have no time for steps, and are not refused for them.
    const many = plan(Array(300).fill([0, 0, 50, 50]))
    expect(many.out[0]).toEqual([0, 0, 50, 50])
    expect(many.given).toBeUndefined()
  })

  test("the time constants are the ones of the Swift code", () => {
    const swift = (file: string) =>
      readFileSync(join(import.meta.dir, "../native/Sources", file), "utf8")
    const num = (text: string, re: RegExp): number =>
      Number(re.exec(text)?.[1]?.replaceAll("_", ""))
    const plan = swift("PathInput.swift")
    const input = swift("InputService.swift")
    expect(HELPER_TIMES).toEqual({
      check: num(plan, /static let checkTime: TimeInterval = ([\d.]+)/),
      move: num(plan, /static let moveTime: TimeInterval = ([\d.]+)/),
      windowCheck: num(plan, /static let windowCheckTime: TimeInterval = ([\d.]+)/),
      windowCheckInterval: num(input, /static let strokeCheckInterval = ([\d_]+)/),
      pressPause: num(input, /static let pressPause: useconds_t = ([\d_]+)/) / 1e6,
      shortPause: num(input, /static let curvePointPause: useconds_t = ([\d_]+)/) / 1e6,
      longPause: num(swift("Paths.swift"), /contains\(ms\) else \{ return ([\d_]+) \}/) / 1e6,
    })
    // The formula too: a changed plan must fail here.
    expect(plan).toContain(
      "InputService.pressPause + InputService.curvePointPause) { $0 + stroke.pause(after: $1) }",
    )
    expect(plan).toContain(
      "max(0, count - 2) / InputService.strokeCheckInterval) * windowCheckTime",
    )
    expect(plan).toContain("Double(moves.count) * moveTime + checks")
    expect(plan).toContain("used += checkTime + strokeTime(stroke)")
  })

  test("the time plan is the one of the helper: 17.4 s for 60 plain strokes of 12 points", () => {
    const line = Array.from({ length: 24 }, (_, i) => i)
    expect(pathSeconds(Array(60).fill(line), undefined)).toBeCloseTo(17.4, 1)
  })
})

describe("path: bad input", () => {
  test("the error names the stroke and the problem", () => {
    const cases: Array<[unknown, string]> = [
      [
        [
          [0, 0, 1, 1],
          [5, 5],
        ],
        "stroke 1 needs 2 points or more",
      ],
      [[[0, 0, 1, 1, 2]], "stroke 0 has 5 numbers"],
      [[[0, 0, 1, 1], "a"], "stroke 1 must be a flat list"],
      [
        [
          [0, 0, 1, 1],
          [
            [0, 0],
            [1, 1],
          ],
        ],
        "stroke 1 must be a flat list",
      ],
      [[[0, 0, 1, "1"]], "stroke 0, point 1 is not a finite number"],
      [
        [
          [0, 0, 1, 1],
          [0, Number.NaN, 1, 1],
        ],
        "stroke 1, point 0 is not a finite number",
      ],
      [[[0, 0, Number.POSITIVE_INFINITY, 1]], "stroke 0, point 1 is not a finite number"],
      [[], "strokes"],
      ["x", "strokes"],
      [undefined, "strokes"],
    ]
    for (const [strokes, text] of cases) expect(errorOf({ strokes })).toContain(text)
  })

  test("a point outside the view names its stroke and its point", () => {
    const more = { view: [100, 100], box: [0, 0, 500, 500] }
    expect(
      errorOf({
        ...more,
        strokes: [
          [0, 0, 1, 1],
          [0, 0, 5, 5, 101, 5],
        ],
      }),
    ).toContain("stroke 1, point 2 is outside the view")
    expect(errorOf({ ...more, strokes: [[0, -1, 1, 1]] })).toContain("stroke 0, point 0")
  })

  test("a target is necessary: windowId or pid", () => {
    for (const target of [{}, { bundleId: "com.apple.TextEdit" }, { el: "e1" }])
      expect(errorOf({ windowId: undefined, ...target })).toContain("windowId or pid")
    expect(errorOf({ el: "e1" })).toContain("'el'")
    const r = validateToolInput({ action: "mouse", op: "path", pid: 5, strokes: LINE })
    expect(r.ok).toBe(true)
  })

  test("view needs a box, and a box needs a view", () => {
    expect(errorOf({ view: [100, 100] })).toContain("box")
    expect(errorOf({ box: [0, 0, 100, 100] })).toContain("view")
    for (const view of [[100], [0, 100], [100, -1], "100", [100, "1"], [1, 2, 3]])
      expect(errorOf({ view, box: [0, 0, 100, 100] })).toContain("view must be")
    for (const box of [[0, 0, 100], [0, 0, 0, 100], [0, 0, 100, -5], [0, 0, 1, "1"], 4])
      expect(errorOf({ view: [100, 100], box })).toContain("box must be")
  })

  test("curve is a boolean, and button is a known button", () => {
    expect(errorOf({ curve: "yes" })).toContain("curve must be a boolean")
    expect(errorOf({ button: "side" })).toContain("button")
  })

  test("the limits of strokes and points", () => {
    const line = [0, 0, 1, 1]
    expect(sent({ strokes: Array(MAX_PATH_STROKES).fill(line) })).toHaveLength(MAX_PATH_STROKES)
    expect(errorOf({ strokes: Array(MAX_PATH_STROKES + 1).fill(line) })).toContain(
      `${MAX_PATH_STROKES} strokes`,
    )
    expect(sent({ strokes: [Array(2 * MAX_PATH_INPUT_POINTS).fill(1)] })).toHaveLength(1)
    expect(errorOf({ strokes: [Array(2 * MAX_PATH_INPUT_POINTS + 2).fill(1)] })).toContain(
      `${MAX_PATH_INPUT_POINTS} points`,
    )
  })

  test("the path fields are an error for a different operation", () => {
    for (const [field, value] of [
      ["strokes", LINE],
      ["box", [0, 0, 1, 1]],
      ["view", [1, 1]],
      ["curve", true],
    ] as const) {
      for (const input of [
        { action: "mouse", op: "click", x: 1, y: 1 },
        { action: "screenshot" },
      ]) {
        const r = validateToolInput({ ...input, [field]: value })
        expect(r.ok ? "" : r.error).toContain(`${field} is only for`)
      }
    }
  })
})

describe("path: as a step of a batch", () => {
  /** Run a batch with a fake helper. */
  async function run(sequence: unknown[], answer: { status: number; body: unknown }) {
    const calls: Array<{ route: string; body: Record<string, unknown> | undefined }> = []
    const helper: SocketFetch = async (route, body) => {
      calls.push({ route, body })
      if (route === "targets") return { status: 200, body: { windows: [{ windowId: 41 }] } }
      return route === "mouse" ? answer : { status: 200, body: { ok: true } }
    }
    const v = validateToolInput({ action: "batch", sequence })
    if (!v.ok) throw new Error(v.error)
    const out = await executeBatch(v.body, {
      socketFetch: withFakeInputSession(helper),
      endInputSession: async () => {},
    })
    return { calls, out }
  }
  const step = {
    action: "mouse",
    op: "path",
    windowId: "$0.windows[0].windowId",
    view: [100, 100],
    box: [0, 0, 200, 200],
    strokes: LINE,
  }

  test("the helper gets one request with screen points, and the summary has the count", async () => {
    const { calls, out } = await run([{ action: "targets" }, step], {
      status: 200,
      body: { ok: true, completed: 2, total: 2, via: "pointer" },
    })
    const mouse = calls.filter((c) => c.route === "mouse")
    expect(mouse).toHaveLength(1)
    expect(mouse[0]?.body).toMatchObject({ op: "path", windowId: 41 })
    const { strokes, given } = (mouse[0]?.body ?? {}) as { strokes: number[][]; given: number[][] }
    expect(strokes.map((s, i) => given[i]?.flatMap((k) => points(s)[k] ?? []))).toEqual([
      [0, 0, 20, 20],
      [40, 40, 60, 60, 80, 40],
    ])
    expect(out).toMatchObject({ kind: "done", isError: false })
    expect(out.kind === "done" && out.body.results[1]?.summary).toBe("2 stroke(s)")
  })

  test("a stop keeps the count of completed strokes in the result", async () => {
    const body = { ok: false, code: "window_changed", error: "the window moved", completed: 1 }
    const { calls, out } = await run([{ action: "targets" }, step, { action: "apps" }], {
      status: 409,
      body: { ...body, total: 2, partial: true },
    })
    expect(out).toMatchObject({
      kind: "done",
      isError: true,
      body: { last: { code: "window_changed", completed: 1, total: 2, partial: true } },
    })
    expect(calls.some((c) => c.route === "apps")).toBe(false)
  })

  test("the summary of a different mouse operation does not change", () => {
    expect(summarize("mouse", { ok: true })).toBe("ok")
  })
})
