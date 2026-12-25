/**
 * The strokes of `mouse` `op:"path"`: the input check, the map from the drawing
 * space of the model to the screen, and the curve. The helper gets only plain
 * polylines in screen points. It checks the window, the time and the user.
 *
 * No error text has a coordinate, only the index of the stroke and the point.
 *
 * @module lib/strokes
 */

/** The maximum strokes of one `path`. The helper has the same limit. */
export const MAX_PATH_STROKES = 300

/** The maximum points that one `path` can give, in all its strokes. */
export const MAX_PATH_INPUT_POINTS = 5000

/** The longest distance, in screen points, between the curve and its polyline. */
export const CURVE_TOLERANCE = 0.75

/** The maximum lines for the curve between two given points. */
export const MAX_SEGMENT_PARTS = 8

/** The fields that only `path` reads. */
export const PATH_ONLY_FIELDS = ["strokes", "box", "view", "curve"] as const

/**
 * The distances back from a point, in screen points, so that a drawing app with
 * smoothing gets to it. The last one is 0, so that the line ends at its point. A corner
 * gets these steps one time.
 */
export const SETTLE_STEPS: readonly number[] = [2, 1, 0]

/** How many times the end of a stroke gets {@link SETTLE_STEPS}. */
export const END_ROUNDS = 3

/**
 * The most planned time of a `path` with the small steps, in seconds. A longer plan gets
 * fewer steps. The helper has 30 s, less 1 s of margin, less 5 s or less for a quiet
 * user, and less the time to activate the app.
 */
export const MAX_SETTLED_SECONDS = 20

/** The times of `PathPlan` and `InputService` in the helper, in seconds. A test compares them. */
export const HELPER_TIMES = {
  check: 0.03,
  move: 0.002,
  windowCheck: 0.01,
  windowCheckInterval: 11,
  pressPause: 0.01,
  shortPause: 0.008,
  longPause: 0.02,
}

type Point = readonly [x: number, y: number]

/** Changes one point of the drawing space to a screen point. */
interface Mapping {
  map: (p: Point) => Point
  /** Keeps a curve point in the drawing area. */
  keep: (p: Point) => Point
}

/**
 * The result of {@link preparePath}. `given` has, for each stroke, the indexes of the
 * points that the model gave. It is absent when the curve added no point.
 * `noTarget` has the strokes in screen points when only the target is missing.
 */
export type PathResult =
  | { ok: true; strokes: number[][]; given?: number[][] }
  | { ok: false; error: string; noTarget?: number[][] }

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)

/** A list of exactly `count` finite numbers. */
const isNumbers = (v: unknown, count: number): v is number[] =>
  Array.isArray(v) && v.length === count && v.every(isNumber)

/** The first problem of the strokes, or null. */
function strokesError(strokes: unknown): string | null {
  if (!Array.isArray(strokes) || strokes.length === 0)
    return "strokes must be a list of 1 stroke or more. A stroke is a flat list: [x,y,x,y]."
  if (strokes.length > MAX_PATH_STROKES)
    return `strokes can have ${MAX_PATH_STROKES} strokes maximum. Send the others in a new call.`
  let total = 0
  for (const [i, stroke] of strokes.entries()) {
    if (!Array.isArray(stroke) || stroke.some(Array.isArray))
      return `stroke ${i} must be a flat list of numbers: [x,y,x,y].`
    const bad = stroke.findIndex((n) => !isNumber(n))
    if (bad >= 0) return `stroke ${i}, point ${Math.floor(bad / 2)} is not a finite number.`
    if (stroke.length % 2 !== 0)
      return `stroke ${i} has ${stroke.length} numbers. Each point needs an x and a y.`
    if (stroke.length < 4) return `stroke ${i} needs 2 points or more.`
    total += stroke.length / 2
  }
  return total > MAX_PATH_INPUT_POINTS
    ? `strokes can have ${MAX_PATH_INPUT_POINTS} points maximum. Send the other strokes in a new call.`
    : null
}

/** The points of a flat stroke. */
function pointsOf(stroke: readonly number[]): Point[] {
  const out: Point[] = []
  for (let i = 0; i + 1 < stroke.length; i += 2)
    out.push([stroke[i] as number, stroke[i + 1] as number])
  return out
}

/** The map from `view` to `box`: one scale for x and y, with the drawing in the center. */
function mappingOf(view: readonly number[], box: readonly number[]): Mapping {
  const [vw, vh] = view as [number, number]
  const [bx, by, bw, bh] = box as [number, number, number, number]
  const scale = Math.min(bw / vw, bh / vh)
  const left = bx + (bw - vw * scale) / 2
  const top = by + (bh - vh * scale) / 2
  const limit = (n: number, from: number, size: number): number =>
    Math.min(from + size, Math.max(from, n))
  return {
    map: ([x, y]) => [left + x * scale, top + y * scale],
    keep: ([x, y]) => [limit(x, left, vw * scale), limit(y, top, vh * scale)],
  }
}

/**
 * The control point next to `p` of a centripetal Catmull-Rom curve, on the side
 * of `next`. This type of curve makes no loop between two near points.
 */
function controlPoint(before: Point, p: Point, next: Point): Point {
  const a = Math.sqrt(Math.hypot(p[0] - before[0], p[1] - before[1]))
  const b = Math.sqrt(Math.hypot(next[0] - p[0], next[1] - p[1]))
  // The end of an open stroke has no point before it.
  if (a === 0) return p
  const at = (i: 0 | 1): number =>
    (a * a * next[i] - b * b * before[i] + (2 * a * a + 3 * a * b + b * b) * p[i]) /
    (3 * a * (a + b))
  return [at(0), at(1)]
}

/** The points of one stroke, and the indexes of those that the model gave. */
interface Line {
  points: Point[]
  given: number[]
}

/** A stroke with no added point. */
const plainLine = (points: readonly Point[]): Line => ({
  points: [...points],
  given: [...points.keys()],
})

/** A smooth polyline through all the points. A closed stroke is also smooth at its start. */
function curveOf(given: readonly Point[]): Line {
  const points = given.filter((p, i) => {
    const last = given[i - 1]
    return last === undefined || last[0] !== p[0] || last[1] !== p[1]
  })
  const end = points.length - 1
  if (end < 2) return plainLine(given)
  const at = (i: number): Point => points[i] as Point
  const closed = end > 2 && at(0)[0] === at(end)[0] && at(0)[1] === at(end)[1]
  const out: Point[] = [at(0)]
  const indexes = [0]
  for (let i = 0; i < end; i++) {
    const [p, q] = [at(i), at(i + 1)]
    const before = i > 0 ? at(i - 1) : closed ? at(end - 1) : p
    const after = i + 2 <= end ? at(i + 2) : closed ? at(1) : q
    const c = controlPoint(before, p, q)
    const d = controlPoint(after, q, p)
    // The bend of the cubic gives the count of lines that stays in the tolerance.
    const bend = Math.max(
      Math.hypot(p[0] - 2 * c[0] + d[0], p[1] - 2 * c[1] + d[1]),
      Math.hypot(c[0] - 2 * d[0] + q[0], c[1] - 2 * d[1] + q[1]),
    )
    // The curve is not farther from the line than 3/4 of its control points.
    const far = Math.max(distanceFromLine(c, p, q), distanceFromLine(d, p, q))
    const flat = 0.75 * far <= CURVE_TOLERANCE
    const parts = flat ? 1 : Math.ceil(Math.sqrt((0.75 * bend) / CURVE_TOLERANCE))
    const count = Math.min(MAX_SEGMENT_PARTS, Math.max(1, parts))
    for (let k = 1; k < count; k++) {
      const t = k / count
      const u = 1 - t
      const mix = (j: 0 | 1): number =>
        u * u * u * p[j] + 3 * u * u * t * c[j] + 3 * u * t * t * d[j] + t * t * t * q[j]
      out.push([mix(0), mix(1)])
    }
    indexes.push(out.push(q) - 1)
  }
  return { points: out, given: indexes }
}

/** The distance of `c` from the line through `p` and `q`. */
function distanceFromLine(c: Point, p: Point, q: Point): number {
  const [dx, dy] = [q[0] - p[0], q[1] - p[1]]
  return Math.abs(dx * (c[1] - p[1]) - dy * (c[0] - p[0])) / Math.hypot(dx, dy)
}

/**
 * Add small steps at the end of a stroke, and with `corners` also at each sharp
 * corner. A drawing app that smooths the pointer moves only a part of the way to each
 * new point. With no such steps, it cuts the end of the line and the corners.
 * `given` stays the points of the model, so the steps get the short pause.
 */
function settled(line: Line, corners: boolean): Line {
  const points: Point[] = []
  const at: number[] = []
  for (const [i, p] of line.points.entries()) {
    at.push(points.push(p) - 1)
    const before = line.points[i - 1]
    const after = line.points[i + 1]
    if (before === undefined || (after !== undefined && !corners)) continue
    const [bx, by] = [before[0] - p[0], before[1] - p[1]]
    const back = Math.hypot(bx, by)
    if (back === 0) continue
    if (after !== undefined) {
      const [ax, ay] = [after[0] - p[0], after[1] - p[1]]
      // A turn of less than 45 degrees is not a corner.
      if (bx * ax + by * ay <= -Math.SQRT1_2 * back * Math.hypot(ax, ay)) continue
    }
    const rounds = after === undefined ? END_ROUNDS : 1
    for (let k = 0; k < rounds * SETTLE_STEPS.length; k++) {
      const part = Math.min(SETTLE_STEPS[k % SETTLE_STEPS.length] as number, back) / back
      points.push([p[0] + bx * part, p[1] + by * part])
    }
  }
  return { points, given: line.given.map((i) => at[i] as number) }
}

/** The planned seconds of one stroke: `PathPlan` in PathInput.swift. */
function strokeSeconds(count: number, given: number): number {
  const t = HELPER_TIMES
  const moves = count - 1
  // The first point has no move. The last one always has the long pause.
  const long = Math.min(moves, given - 1 + (given < count ? 1 : 0))
  const pauses = t.pressPause + t.shortPause + long * t.longPause + (moves - long) * t.shortPause
  const checks = Math.floor(Math.max(0, count - 2) / t.windowCheckInterval) * t.windowCheck
  return t.check + pauses + moves * t.move + checks
}

/**
 * The time that the helper plans for the strokes, in seconds. It can be one long pause
 * for each stroke more than the plan of the helper.
 *
 * @param strokes - The flat strokes.
 * @param given - The indexes of the points of the model. Undefined: all points.
 */
export function pathSeconds(strokes: readonly number[][], given?: readonly number[][]): number {
  return strokes.reduce((sum, s, i) => {
    const count = s.length / 2
    return sum + strokeSeconds(count, given?.[i]?.length ?? count)
  }, 0)
}

/** Add the small steps that the time permits: at ends and corners, at ends, or none. */
function withSettle(lines: readonly Line[]): readonly Line[] {
  for (const corners of [true, false]) {
    const all = lines.map((line) => settled(line, corners))
    const seconds = all.reduce((sum, l) => sum + strokeSeconds(l.points.length, l.given.length), 0)
    if (seconds <= MAX_SETTLED_SECONDS) return all
  }
  return lines
}

/** Two decimals are sufficient for a screen point, and the request stays small. */
const round = (n: number): number => Math.round(n * 100) / 100

/**
 * Check the body of a `path`, and calculate its strokes in screen points.
 *
 * @param body - The tool input, without `action`.
 * @returns The flat strokes for the helper, or the error text.
 */
export function preparePath(body: Record<string, unknown>): PathResult {
  const failed = (text: string): PathResult => ({ ok: false, error: `mouse path: ${text}` })
  const { strokes, view, box, curve, button } = body
  const other = ["el", "bundleId"].find((k) => body[k] !== undefined)
  if (other !== undefined) return failed(`'${other}' is not a target here. Use windowId or pid.`)
  if (curve !== undefined && typeof curve !== "boolean") return failed("curve must be a boolean.")
  if (button !== undefined && !["left", "right", "center"].includes(button as string))
    return failed("button must be left, right or center.")
  const error = strokesError(strokes)
  if (error) return failed(error)

  let mapping: Mapping | undefined
  if (view !== undefined) {
    if (!isNumbers(view, 2) || view.some((n) => n <= 0))
      return failed("view must be [width,height], each more than 0.")
    if (box === undefined) return failed("view needs box: [x,y,w,h] in screen points.")
    if (!isNumbers(box, 4) || (box[2] as number) <= 0 || (box[3] as number) <= 0)
      return failed("box must be [x,y,w,h] in screen points, with w and h more than 0.")
    mapping = mappingOf(view, box)
  } else if (box !== undefined) {
    return failed("box needs view: [width,height]. With no view, give screen points and no box.")
  }

  const lines: Line[] = []
  for (const [i, stroke] of (strokes as number[][]).entries()) {
    let points = pointsOf(stroke)
    if (mapping) {
      const [width, height] = view as [number, number]
      const bad = points.findIndex(([x, y]) => x < 0 || y < 0 || x > width || y > height)
      if (bad >= 0) return failed(`stroke ${i}, point ${bad} is outside the view.`)
      points = points.map(mapping.map)
    }
    const line = curve === true ? curveOf(points) : plainLine(points)
    // A curve can go a small distance past its points.
    lines.push(mapping ? { ...line, points: line.points.map(mapping.keep) } : line)
  }
  const all = withSettle(lines)
  const out = all.map((l) => l.points.flatMap(([x, y]) => [round(x), round(y)]))
  const added = all.some((l) => l.given.length < l.points.length)
  // Last, so that the model gets each other error first, and the points are known here.
  if (body.windowId === undefined && body.pid === undefined)
    return { ok: false, error: "mouse path: windowId or pid is necessary.", noTarget: out }
  return { ok: true, strokes: out, ...(added ? { given: all.map((l) => l.given) } : {}) }
}
