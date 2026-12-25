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

import { runWithDeps } from "../handlers/computer.ts"

import { executeBatch } from "./batch.ts"
import type { SocketFetch } from "./client.ts"
import { withFakeInputSession } from "./fake-input-session.ts"
import { withPathStart } from "./path-start.ts"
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
  SLOW_CORNER_STEPS,
} from "./strokes.ts"
import type { TUIContext } from "./types.ts"

const PATH = { action: "mouse", op: "path", windowId: 7 }
const LINE = [
  [0, 0, 10, 10],
  [20, 20, 30, 30, 40, 35],
]

/**
 * The strokes that the helper gets, without the small steps of {@link SETTLE_STEPS}. Only
 * for strokes with no sharp corner, or with `curve`: the slow points of a corner stay.
 */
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

  test("a corner of 90 degrees gets 8 slow points of 1 px, and they are in given", () => {
    const { all, given } = first({ strokes: [[0, 0, 100, 0, 100, 100]] })
    const [slow = 0] = SLOW_CORNER_STEPS
    expect(SLOW_CORNER_STEPS).toEqual([8, 6])
    expect(all).toHaveLength(3 + slow + steps)
    expect(all.slice(2, 2 + slow)).toEqual(
      Array.from({ length: slow }, (_, k) => (k % 2 === 0 ? [99, 0] : [100, 0])),
    )
    // The steps at the end stay fast.
    expect(given).toEqual([...Array(3 + slow).keys()])
    expect(all[2 + slow]).toEqual([100, 100])
  })

  test("a slow corner adds less than 0.19 s to the plan of the helper", () => {
    const seconds = (stroke: number[]) => {
      const r = validateToolInput({ ...PATH, strokes: [stroke] })
      return r.ok ? pathSeconds(r.body.strokes as number[][], r.body.given as number[][]) : 0
    }
    // The same number of points of the model, with a corner and with a gentle bend.
    const added = seconds([0, 0, 100, 0, 100, 100]) - seconds([0, 0, 100, 0, 200, 20])
    expect(added).toBeGreaterThan(8 * HELPER_TIMES.longPause)
    expect(added).toBeLessThan(0.19)
  })

  test("a sharp point of a smooth curve gets no slow points", () => {
    const { all, given } = first({ strokes: [[0, 0, 100, 0, 0, 5]], curve: true })
    expect(given).toHaveLength(3)
    expect(given.map((i) => all[i])).toEqual([
      [0, 0],
      [100, 0],
      [0, 5],
    ])
  })

  /**
   * The distances between `corner` and the pen of Excalidraw, one for each move that it
   * uses. The app keeps the newest move of each frame of 60 Hz, in whole pixels, and drops
   * an equal one. Then the pen goes half of the way to it.
   */
  function penDistances(
    { all, given }: ReturnType<typeof first>,
    corner: readonly number[],
    startMs: number,
  ): number[] {
    const frames = new Map<number, [number, number]>()
    let ms = startMs
    for (const [i, [x, y]] of all.entries()) {
      frames.set(Math.floor((ms * 60) / 1000), [Math.floor(x), Math.floor(y)])
      const long = i === all.length - 1 || given.includes(i)
      ms += 1000 * (long ? HELPER_TIMES.longPause : HELPER_TIMES.shortPause)
    }
    const [cx, cy] = corner.map(Math.floor) as [number, number]
    let [penX, penY] = all[0] as [number, number]
    let last = ""
    const out: number[] = []
    for (const [x, y] of frames.values()) {
      if (last === `${x},${y}`) continue
      last = `${x},${y}`
      penX += (x - penX) / 2
      penY += (y - penY) / 2
      out.push(Math.hypot(penX - cx, penY - cy))
    }
    return out
  }

  /** The smallest distance between `corner` and the pen. */
  const penDistance = (...args: Parameters<typeof penDistances>): number =>
    Math.min(...penDistances(...args))

  test("the corner where a closed shape starts and ends is sharp too", () => {
    for (const [edge, limit] of [
      [16, 1],
      [40, 1],
      [120, 1],
      [400, 2],
    ] as const) {
      const [a, b] = [300, 300 + edge]
      const got = first({ strokes: [[a, a, b, a, b, b, a, b, a, a]] })
      for (let startMs = 0; startMs < 17; startMs++)
        expect(
          penDistances(got, [a, a], startMs).at(-1),
          `edge ${edge}, start ${startMs} ms`,
        ).toBeLessThanOrEqual(limit)
      // The shape stays closed, and no point is outside it.
      expect(got.all.at(-1)).toEqual([a, a])
      for (const n of got.all.flat()) {
        expect(n).toBeGreaterThanOrEqual(a)
        expect(n).toBeLessThanOrEqual(b)
      }
    }
  })

  test("a small gap also closes a shape, and the added points do not change the gap", () => {
    const [slow = 0] = SLOW_CORNER_STEPS
    const near = first({ strokes: [[0, 0, 100, 0, 100, 100, 0, 100, 0, 8]] })
    expect(near.all.at(-1)).toEqual([0, 8])
    expect(near.all).toHaveLength(5 + 4 * slow)
    const open = first({ strokes: [[0, 0, 100, 0, 100, 100, 0, 100, 0, 9]] })
    expect(open.all).toHaveLength(5 + 3 * slow + steps)
    // A closed smooth curve, and a shape with a gentle bend at its start, get the fast steps.
    const smooth = first({ strokes: [[0, 0, 100, 0, 100, 100, 0, 100, 0, 0]], curve: true })
    expect(smooth.all.slice(-steps).map(([x, y]) => [x, y])).toEqual(
      expect.arrayContaining([[0, 0]]),
    )
    expect(smooth.given).toHaveLength(5)
    const bend = first({ strokes: [[50, 0, 100, 0, 100, 100, 0, 100, 0, 0, 50, 0]] })
    expect(bend.all).toHaveLength(6 + 4 * slow + steps)
  })

  test("a point that comes two or three times gets the same steps as one", () => {
    const [slow = 0] = SLOW_CORNER_STEPS
    for (const times of [2, 3]) {
      const corner = Array(times).fill([100, 0]).flat()
      const got = first({ strokes: [[0, 0, ...corner, 100, 100]] })
      expect(got.all).toHaveLength(2 + times + slow + steps)
      for (let startMs = 0; startMs < 17; startMs++)
        expect(penDistance(got, [100, 0], startMs), `${times} times`).toBeLessThanOrEqual(1)
    }
    // The same at the end of the line, and at its start.
    expect(first({ strokes: [[0, 0, 100, 0, 100, 0]] }).all).toHaveLength(3 + steps)
    expect(first({ strokes: [[0, 0, 0, 0, 100, 0]] }).all).toHaveLength(3 + steps)
  })

  test("a sharp corner stays sharp in Excalidraw: the pen gets to 1 px from it", () => {
    for (const step of [16, 40, 120]) {
      for (const [dx, dy] of [
        [1, 0],
        [Math.SQRT1_2, Math.SQRT1_2],
      ] as const) {
        const corner = [900.9, 900.9] as const
        const before = [5, 4, 3, 2, 1].map((n) => [
          corner[0] - n * step * dx,
          corner[1] - n * step * dy,
        ])
        const after = [1, 2, 3].map((n) => [corner[0] + n * step * dy, corner[1] - n * step * dx])
        const got = first({ strokes: [[...before, corner, ...after].flat()] })
        for (let startMs = 0; startMs < 17; startMs++)
          expect(
            penDistance(got, corner, startMs),
            `step ${step}, direction ${dx}, start ${startMs} ms`,
          ).toBeLessThanOrEqual(1)
      }
    }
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
    // Each stroke has 10 corners: 8 slow points, then 6, then the 3 fast steps, then none.
    expect([1, 10, 20].map(cornersOf)).toEqual([8, 6, corner].map((n) => 10 * n + steps))
    expect(cornersOf(40)).toBe(steps)
    for (const count of [10, 20, 30, 40]) {
      for (const line of [smooth, zigzag]) {
        const { out, given, seconds } = plan(Array(count).fill(line))
        expect(seconds).toBeLessThanOrEqual(MAX_SETTLED_SECONDS)
        expect(out[0]?.slice(-2)).toEqual(line.slice(-2))
        const slow = new Set(given?.[0]?.map((i) => String(points(out[0])[i])))
        for (const p of points(line)) expect(slow).toContain(String(p))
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
      [40, 40, 60, 60, 80, 70],
    ])
    expect(out).toMatchObject({ kind: "done", isError: false })
    expect(out.kind === "done" && out.body.results[1]?.summary).toBe("2 stroke(s)")
  })

  test("all paths of one batch share the time for the small steps", async () => {
    const zigzag = Array.from({ length: 12 }, (_, i) => [100 + 40 * i, i % 2 ? 200 : 300]).flat()
    const ok = { status: 200, body: { ok: true, completed: 1, total: 1 } }
    /** The planned seconds of each path in a batch, and the strokes that the helper gets. */
    const plan = async (counts: number[]) => {
      const steps = counts.map((n) => ({ ...PATH, strokes: Array(n).fill(zigzag) }))
      const { calls } = await run(steps, ok)
      const bodies = calls.filter((c) => c.route === "mouse").map((c) => c.body)
      return bodies.map((b) => ({
        strokes: b?.strokes as number[][],
        seconds: pathSeconds(b?.strokes as number[][], b?.given as number[][] | undefined),
      }))
    }
    const total = (paths: Array<{ seconds: number }>) =>
      paths.reduce((sum, p) => sum + p.seconds, 0)
    // The session of the helper has 35 s for all the steps, less 1 s of margin.
    // A null field is the same as no field, so such a path has its part of the time too.
    const steps = Array(3).fill({ ...PATH, view: null, strokes: Array(20).fill(zigzag) })
    const nulls = (await run(steps, ok)).calls.filter((c) => c.route === "mouse")
    expect(nulls).toHaveLength(3)
    const seconds = nulls.map(({ body: b }) => ({
      seconds: pathSeconds(b?.strokes as number[][], b?.given as number[][] | undefined),
    }))
    expect(total(seconds)).toBeLessThanOrEqual(MAX_SETTLED_SECONDS)
    for (const counts of [
      [25, 25, 25],
      [5, 5, 5],
      [60, 5],
      [1, 40],
    ]) {
      const paths = await plan(counts)
      expect(paths).toHaveLength(counts.length)
      const plain = counts.reduce((sum, n) => sum + pathSeconds(Array(n).fill(zigzag)), 0)
      expect(total(paths), counts.join()).toBeLessThanOrEqual(Math.max(MAX_SETTLED_SECONDS, plain))
    }
    // A small path does not keep time that it cannot use: the large one gets its end steps.
    for (const counts of [
      [1, 40],
      [40, 1],
    ])
      for (const p of await plan(counts))
        expect(points(p.strokes[0]).length, counts.join()).toBeGreaterThanOrEqual(21)
    // Paths with sufficient time keep their steps, and one path alone has all the time.
    for (const p of await plan([5, 5, 5])) expect(p.strokes[0]?.length).toBeGreaterThan(24)
    const alone = validateToolInput({ ...PATH, strokes: Array(20).fill(zigzag) })
    expect((await plan([20]))[0]?.strokes).toEqual(
      alone.ok ? (alone.body.strokes as number[][]) : [],
    )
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

describe("path: the time that earlier work used", () => {
  const zigzag = Array.from({ length: 12 }, (_, i) => [100 + 40 * i, i % 2 ? 200 : 300]).flat()
  const drawing = (count: number) => ({ ...PATH, strokes: Array(count).fill(zigzag) })
  /** Strokes with no sharp corner. */
  const gentle = (count: number) => {
    const line = Array.from({ length: 12 }, (_, i) => [100 + 40 * i, 300 + i]).flat()
    return { ...PATH, strokes: Array(count).fill(line) }
  }
  const QUIET_MS = 5000

  /**
   * A fake helper with the time rule of `runPath` in PathInput.swift. `slow` gives the ms
   * of each route, of the start check, and to activate the app before the first path. The
   * quiet wait always uses its full 5 s.
   */
  function world(slow: Record<string, number>) {
    let ms = 0
    const paths: Array<{ points: number; drawn: boolean }> = []
    const helper: SocketFetch = async (route, body, opts) => {
      if (route === "inputSession" && body?.op === "begin") ms += QUIET_MS
      const isCheck = route === "snapshot" && body?.boxes === true
      ms += slow[isCheck ? "startCheck" : route] ?? 0
      if (isCheck) return { status: 500, body: { error: "no tree" } }
      if (route !== "mouse") return { status: 200, body: { ok: true, matches: [] } }
      const strokes = body?.strokes as number[][]
      const seconds = pathSeconds(strokes, body?.given as number[][] | undefined)
      const requestMs = Math.min(opts?.timeoutMs ?? 30_000, 35_000 - ms)
      const quietMs = body?.inputSession === undefined ? QUIET_MS : 0
      const readyMs = quietMs + (paths.length === 0 ? (slow.activate ?? 0) : 0)
      const drawn = seconds <= (requestMs - readyMs) / 1000 - 1
      paths.push({ points: points(strokes[0]).length, drawn })
      ms += drawn ? readyMs + seconds * 1000 : 0
      return drawn
        ? { status: 200, body: { ok: true, completed: strokes.length, total: strokes.length } }
        : { status: 400, body: { ok: false, code: "path_too_long_for_time", error: "too long" } }
    }
    const socketFetch: SocketFetch = async (route, body, opts) => {
      const res = await helper(route, body, opts)
      if (route !== "inputSession") return res
      return { status: 200, body: { ok: true, session: "s", humanSeen: false } }
    }
    const batch = async (sequence: unknown[]) => {
      const v = validateToolInput({ action: "batch", sequence })
      if (!v.ok) throw new Error(v.error)
      await executeBatch(v.body, {
        socketFetch: withPathStart(socketFetch),
        endInputSession: async () => {},
        now: () => ms,
        deadline: 35_000,
      })
      return paths
    }
    const single = async (startMs: number, input: Record<string, unknown>) => {
      const ctx = {
        trigger: { type: "tool", id: "t", name: "Computer", input },
        packageDir: "/pkg",
        cwd: "/work",
      } as unknown as TUIContext
      await runWithDeps(ctx, {
        socketFetch,
        lease: false,
        now: () => ms,
        ensure: async () => {
          ms += startMs
          return { ok: true }
        },
      })
      return paths
    }
    return { batch, single }
  }

  const OPEN = { action: "open", bundleId: "com.example.app" }
  const FIND = { action: "find", role: "AXButton" }

  test("a slow step before a path in a batch gives fewer small steps, not a refusal", async () => {
    // Before the slow corners, all of these were drawn.
    for (const [step, seconds] of [
      [OPEN, 0],
      [OPEN, 10],
      [OPEN, 15],
      [OPEN, 20],
      [OPEN, 25],
      [FIND, 10],
      [FIND, 15],
      [FIND, 20],
      [FIND, 25],
    ] as const) {
      const got = await world({ [step.action]: 1000 * seconds }).batch([step, drawing(8)])
      expect(got, `${step.action} ${seconds} s`).toMatchObject([{ drawn: true }])
    }
    // With all the time, the path has its slow corners.
    const [full] = await world({}).batch([OPEN, drawing(8)])
    expect(full?.points).toBe(12 + 10 * 8 + 9)
  })

  test("the first of two paths leaves the time for the points of the second one", async () => {
    for (const seconds of [0, 5, 10, 15, 20]) {
      const got = await world({ open: 1000 * seconds }).batch([OPEN, drawing(12), drawing(12)])
      expect(got, `open ${seconds} s`).toMatchObject([{ drawn: true }, { drawn: true }])
    }
  })

  test("a path keeps the time of an open or a wait that comes before a later path", async () => {
    const slowOpen = { ...OPEN, timeoutMs: 15_000 }
    const got = await world({ open: 15_000 }).batch([drawing(6), slowOpen, drawing(6)])
    // The first one keeps its fast corner steps, as before the slow corners.
    expect(got).toMatchObject([{ points: 12 + 10 * 3 + 9, drawn: true }, { drawn: true }])
    // With no path after it, the time of the last step does not count.
    const [alone] = await world({}).batch([drawing(6), slowOpen])
    expect(alone?.points).toBe(12 + 10 * 8 + 9)
  })

  test("a find or a snapshot between two paths counts with the 8 s of its walk", async () => {
    const source = readFileSync(join(import.meta.dir, "../native/Sources/AXService.swift"), "utf8")
    expect(source).toContain("static let shortWalkBudget: TimeInterval = 8\n")
    for (const step of [
      FIND,
      // Only `open` and `wait` read this field.
      { ...FIND, timeoutMs: 100 },
      { action: "snapshot", windowId: 7 },
    ]) {
      const w = world({ open: 5000, [step.action]: 8000 })
      const got = await w.batch([OPEN, drawing(6), step, gentle(12)])
      expect(got, JSON.stringify(step)).toMatchObject([{ drawn: true }, { drawn: true }])
    }
  })

  test("a path leaves 4 s for the start check and to activate the app", async () => {
    for (let seconds = 0; seconds <= 20; seconds++) {
      const w = world({ open: 1000 * seconds, startCheck: 1000, activate: 3000 })
      expect(await w.batch([OPEN, drawing(8)]), `open ${seconds} s`).toMatchObject([
        { drawn: true },
      ])
    }
  })

  test("a path leaves 1 s for the start check of a later path", async () => {
    const w = world({ open: 10_000, startCheck: 1000, activate: 3000 })
    const got = await w.batch([OPEN, drawing(1), drawing(43)])
    expect(got).toMatchObject([{ drawn: true }, { points: 12, drawn: true }])
  })

  test("the timeoutMs of a step between two paths counts, not its default", async () => {
    const wait = { action: "wait", for: "gone", role: "AXSheet", timeoutMs: 25_000 }
    const long = await world({ find: 25_000 }).batch([drawing(3), wait, drawing(3)])
    expect(long).toMatchObject([{ drawn: true }, { drawn: true }])
    // A short limit keeps the slow corners.
    const short = { ...OPEN, timeoutMs: 1000 }
    const [first] = await world({ open: 1000 }).batch([drawing(4), short, drawing(4)])
    expect(first?.points).toBe(12 + 10 * 8 + 9)
  })

  test("a small path gets slow corners when the large one has no time for them", async () => {
    const got = await world({}).batch([drawing(1), drawing(40)])
    expect(got.map((p) => p.points)).toEqual([12 + 10 * 8 + 9, 12 + 9])
  })

  test("when the plain points do not fit, the error of the helper stays", async () => {
    const got = await world({ open: 27_000 }).batch([OPEN, drawing(8)])
    expect(got).toEqual([{ points: 12, drawn: false }])
  })

  test("a single path after a slow start of the helper is drawn too", async () => {
    for (const seconds of [0, 5, 10, 15, 20]) {
      const got = await world({}).single(1000 * seconds, drawing(8))
      expect(got, `start ${seconds} s`).toMatchObject([{ drawn: true }])
    }
    const [full] = await world({}).single(0, drawing(8))
    expect(full?.points).toBe(12 + 10 * 8 + 9)
  })
})
