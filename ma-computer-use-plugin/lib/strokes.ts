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
 * gets these steps one time when there is no time for {@link SLOW_CORNER_STEPS}.
 */
export const SETTLE_STEPS: readonly number[] = [2, 1, 0]

/** How many times the end of a stroke gets {@link SETTLE_STEPS}. */
export const END_ROUNDS = 3

/**
 * The counts of slow points at a sharp corner: the first one that the time permits. They
 * go 1 pixel back and to the corner again, and each one has the long pause. Excalidraw
 * keeps one move for each frame, drops an equal one, and goes half of the way to it. So
 * a pause alone does nothing, and fast points are lost. Each count is even, so that the
 * last point is the corner.
 */
export const SLOW_CORNER_STEPS: readonly number[] = [8, 6]

/**
 * The most planned time of a `path` with the small steps, in seconds. A longer plan gets
 * fewer steps. It is the 30 s of a request, less the two reserves below. All paths of a
 * `batch` share this time: see {@link settlePlanner}.
 */
export const MAX_SETTLED_SECONDS = 20

/**
 * The time that a `path` needs before its first stroke, and that its plan does not have:
 * 1 s of margin of the helper, and 4 s for the check of the starts and to activate the app.
 * The helper permits 8 s to activate (`activateBudget`). A reserve for that costs corners
 * in each usual call.
 */
const PATH_RESERVE_SECONDS = 5

/** The longest wait of the helper for a quiet user. A batch has it one time only. */
const QUIET_WAIT_SECONDS = 5

/** The largest gap between the start and the end of a closed shape: the limit of Excalidraw. */
const CLOSED_GAP = 8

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
 * points with the long pause: those of the model, and the slow points at a corner. The
 * others come from the curve or are fast small steps. It is absent when all points have
 * the long pause.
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

/** The points of one stroke, and the indexes of those with the long pause. */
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

/** The small steps at a sharp corner: a count of slow points, or {@link SETTLE_STEPS}, or none. */
type CornerSteps = number | "fast" | "none"

const samePoint = (p: Point, q: Point): boolean => p[0] === q[0] && p[1] === q[1]

/** The vector from `p` to `q`. */
const vector = (p: Point, q: Point): Point => [q[0] - p[0], q[1] - p[1]]

/** True when a line that comes from `back` and goes to `on` turns 45 degrees or more. */
const isCorner = (back: Point, on: Point): boolean =>
  back[0] * on[0] + back[1] * on[1] > -Math.SQRT1_2 * Math.hypot(...back) * Math.hypot(...on)

/** The vector of the first line of a closed shape. Undefined: the stroke is not closed. */
function closedStart(points: readonly Point[]): Point | undefined {
  const [start, end] = [points[0], points.at(-1)]
  if (!start || !end || points.length < 4) return undefined
  if (Math.hypot(...vector(start, end)) > CLOSED_GAP) return undefined
  const second = points.find((p) => !samePoint(p, start))
  return second && vector(start, second)
}

/**
 * Add small steps at the end of a stroke, and with `corners` also at each sharp
 * corner. A drawing app that smooths the pointer moves only a part of the way to each
 * new point. With no such steps, it cuts the end of the line and the corners.
 * Only the slow points of a corner go into `given`, so the other steps get the short pause.
 * The end of a closed shape is a corner too. Its slow points replace the steps of the end:
 * they are on the last line and stop on its end, so the shape and its gap stay the same.
 */
function settled(line: Line, corners: CornerSteps): Line {
  const own = new Set(line.given)
  const points: Point[] = []
  const given: number[] = []
  /** The nearest different point before the present one. */
  let before: Point | undefined
  for (const [i, p] of line.points.entries()) {
    const at = points.push(p) - 1
    if (own.has(i)) given.push(at)
    const after = line.points[i + 1]
    // Only the last one of equal points gets the steps.
    if (after !== undefined && samePoint(p, after)) continue
    const from = before
    before = p
    if (from === undefined || (after !== undefined && corners === "none")) continue
    const [bx, by] = vector(p, from)
    const back = Math.hypot(bx, by)
    const on = after === undefined ? closedStart(line.points) : vector(p, after)
    const sharp = on !== undefined && isCorner([bx, by], on)
    if (after !== undefined && !sharp) continue
    if (sharp && typeof corners === "number") {
      // 1 full pixel on x or y. An app can use whole pixels only, and with less on both,
      // the point can be equal to the corner there, and Excalidraw drops it.
      const part = Math.min(1, 1 / Math.max(Math.abs(bx), Math.abs(by)))
      const near: Point = [p[0] + bx * part, p[1] + by * part]
      for (let k = 0; k < corners; k++) given.push(points.push(k % 2 === 0 ? near : p) - 1)
      continue
    }
    const rounds = after === undefined ? END_ROUNDS : 1
    for (let k = 0; k < rounds * SETTLE_STEPS.length; k++) {
      const part = Math.min(SETTLE_STEPS[k % SETTLE_STEPS.length] as number, back) / back
      points.push([p[0] + bx * part, p[1] + by * part])
    }
  }
  return { points, given }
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
 * @param given - The indexes of the points with the long pause. Undefined: all points.
 */
export function pathSeconds(strokes: readonly number[][], given?: readonly number[][]): number {
  return strokes.reduce((sum, s, i) => {
    const count = s.length / 2
    return sum + strokeSeconds(count, given?.[i]?.length ?? count)
  }, 0)
}

/** The planned seconds of all the lines. */
const linesSeconds = (lines: readonly Line[]): number =>
  lines.reduce((sum, l) => sum + strokeSeconds(l.points.length, l.given.length), 0)

/**
 * The lines with each level of small steps, from the most time to the least: slow or fast
 * ones at the corners, only those at the ends, and none. A smooth curve has the fast ones
 * in place of the slow ones.
 */
function settleLevels(lines: readonly Line[], smooth: boolean): ReadonlyArray<readonly Line[]> {
  const corners: CornerSteps[] = [...SLOW_CORNER_STEPS, "fast", "none"]
  const levels = corners.map((c) => (smooth && typeof c === "number" ? "fast" : c))
  return [...levels.map((c) => lines.map((line) => settled(line, c))), lines]
}

/** Two decimals are sufficient for a screen point, and the request stays small. */
const round = (n: number): number => Math.round(n * 100) / 100

/** Check the body of a `path`, and map its strokes to the screen, with the curve. */
function linesOf(
  body: Record<string, unknown>,
): { ok: true; lines: Line[] } | { ok: false; error: string } {
  const failed = (text: string) => ({ ok: false as const, error: `mouse path: ${text}` })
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
  return { ok: true, lines }
}

/**
 * The planned seconds that a `path` can use when it starts now. It can be less than 0.
 *
 * @param leftMs - The time to the end of the call. The session of the helper ends later.
 * @param quiet - The helper waited for a quiet user before, in the session of the batch.
 */
export function settleSeconds(leftMs: number, quiet: boolean): number {
  const reserve = PATH_RESERVE_SECONDS + (quiet ? 0 : QUIET_WAIT_SECONDS)
  return Math.min(MAX_SETTLED_SECONDS, leftMs / 1000 - reserve)
}

/**
 * Select a level of {@link settleLevels} for each path, so that all together stay in
 * `limit` seconds: the best level that all can have, and then a better one for each path
 * that has the time. When no level fits, each path has only its own points.
 */
function shareLevels(paths: ReadonlyArray<readonly number[]>, limit: number): number[] {
  const last = (paths[0]?.length ?? 1) - 1
  const at = (path: number, level: number): number => paths[path]?.[level] ?? 0
  const sum = (level: number): number => paths.reduce((s, _, i) => s + at(i, level), 0)
  let common = 0
  while (common < last && sum(common) > limit) common++
  const levels = paths.map(() => common)
  let used = sum(common)
  for (let raised = true; raised; ) {
    raised = false
    for (const [i, level] of levels.entries()) {
      const next = used - at(i, level) + at(i, level - 1)
      if (level === 0 || next > limit) continue
      levels[i] = level - 1
      used = next
      raised = true
    }
  }
  return levels
}

/**
 * The time limits of the slow steps, in ms. For `open` and `wait` it is the default. For
 * `find` and the compact `snapshot` it is `shortWalkBudget` in AXService.swift, and a late
 * read can add some seconds. A `json` snapshot can take longer: it has no such limit.
 */
const SLOW_STEP_MS: ReadonlyMap<unknown, number> = new Map([
  ["open", 10_000],
  ["wait", 5_000],
  ["find", 8_000],
  ["snapshot", 8_000],
])

/** The wait and the check of the focus before a `type` or a `key`, and after a Return or a Tab. */
const FOCUS_SECONDS = 0.1

/** The time between the key down and the key up with no `holdMs`: `keyGapMs` in the helper. */
const KEY_GAP_SECONDS = 0.02

/**
 * A high estimate for a `type`, from `charactersThatFit` in InputService.swift: 4 ms for
 * each character, and a focus check of 20 ms after 25 of them. In the 0.5 s after the start,
 * a Return or a Tab, each character has a check of 3 ms, 0.21 s maximum in total. It is too
 * low after a click on a password field: the helper then checks each character for up to 5 s.
 * An emoji family or a `\r\n` is one character, as in Swift.
 */
function typeSeconds(text: string): number {
  const controls = text.match(/\r\n|[\r\n\t]/g)?.length ?? 0
  const count = Array.from(new Intl.Segmenter().segment(text)).length
  const checked = Math.min(count * 0.007, count * 0.0048 + (controls + 1) * 0.21)
  return checked + controls * (KEY_GAP_SECONDS + FOCUS_SECONDS)
}

/**
 * The planned time of one step that is not a stroke: its own limit, or the start check. 0 for
 * a step whose time is not known here, for example `activate`, `perform` and `setValue`.
 */
function stepSeconds(step: Record<string, unknown>): number {
  const { action, op, timeoutMs, text, holdMs } = step
  if (action === "type") return FOCUS_SECONDS + (typeof text === "string" ? typeSeconds(text) : 0)
  if (action === "key" || action === "keypress")
    return FOCUS_SECONDS + Math.max(KEY_GAP_SECONDS, typeof holdMs === "number" ? holdMs / 1000 : 0)
  const limit = SLOW_STEP_MS.get(action)
  if (limit === undefined) return op === "path" ? 1 : 0
  // The other steps do not read `timeoutMs`.
  const own = (action === "open" || action === "wait") && typeof timeoutMs === "number"
  // A step with a negative limit is refused, so it must not give time to the others.
  return Math.max(0, own ? timeoutMs : limit) / 1000
}

/**
 * Plan the small steps of all paths in a `batch`: together they stay in
 * {@link MAX_SETTLED_SECONDS} and in the time that is left. Ask for each path directly
 * before it starts, because the steps before it can be slow. A path gets slow corners only
 * when each step up to the last path can also use its full time: see {@link stepSeconds}.
 *
 * @param steps - The steps of the batch, as the model gave them.
 * @param undrawn - The indexes of the paths that drew nothing. The caller adds them, and the
 *   other paths then get their time, if all later steps still fit.
 * @returns The limit for {@link preparePath} of the step at `index`, from the result of
 *   {@link settleSeconds}. Undefined: not a path, or a path with an error.
 */
export function settlePlanner(
  steps: ReadonlyArray<Record<string, unknown>>,
  undrawn: ReadonlySet<number> = new Set(),
): (index: number, seconds: number) => number | undefined {
  const plans = steps.map((step) => {
    if (step.action !== "mouse" || step.op !== "path") return undefined
    // A null field counts as absent, as in `validateToolInput`.
    const body = Object.fromEntries(Object.entries(step).filter(([, v]) => v !== null))
    const got = linesOf(body)
    return got.ok ? settleLevels(got.lines, body.curve === true).map(linesSeconds) : undefined
  })
  const end = plans.findLastIndex((p) => p !== undefined) + 1
  const times = steps.slice(0, end).map(stepSeconds)
  /** The level with no slow corners. */
  const fast = SLOW_CORNER_STEPS.length
  /** The planned seconds of each path that started. */
  const started = new Map<number, number>()
  return (index, seconds) => {
    const own = plans[index]
    if (own === undefined) return undefined
    let [used, drawn] = [0, 0]
    for (const [i, planned] of started) {
      used += planned
      if (!undrawn.has(i)) drawn += planned
    }
    const open = plans.slice(index).filter((p) => p !== undefined)
    const later = times.slice(index + 1).reduce((sum, s) => sum + s, 0)
    const levelFor = (left: number, before: number): number =>
      shareLevels(open, Math.min(left, MAX_SETTLED_SECONDS - before))[0] ?? 0
    // The later steps can be faster than their limit, so they take only the slow corners.
    const usual = Math.max(levelFor(seconds, used), Math.min(fast, levelFor(seconds - later, used)))
    // The time of a path that drew nothing adds steps only when all later steps still fit. The
    // two limits, because `shareLevels` can give the first path a better level for less time.
    // With no such path, `drawn` is `used`, and the result is always `usual`.
    const level = Math.min(
      usual,
      Math.max(levelFor(seconds, drawn), levelFor(seconds - later, drawn)),
    )
    const limit = own[level] ?? 0
    started.set(index, limit)
    return limit
  }
}

/**
 * Check the body of a `path`, and calculate its strokes in screen points.
 *
 * @param body - The tool input, without `action`.
 * @param limit - The most planned seconds with the small steps.
 * @returns The flat strokes for the helper, or the error text.
 */
export function preparePath(
  body: Record<string, unknown>,
  limit: number = MAX_SETTLED_SECONDS,
): PathResult {
  const got = linesOf(body)
  if (!got.ok) return got
  const levels = settleLevels(got.lines, body.curve === true)
  const all = levels.find((lines) => linesSeconds(lines) <= limit) ?? got.lines
  const out = all.map((l) => l.points.flatMap(([x, y]) => [round(x), round(y)]))
  const added = all.some((l) => l.given.length < l.points.length)
  // Last, so that the model gets each other error first, and the points are known here.
  if (body.windowId === undefined && body.pid === undefined)
    return { ok: false, error: "mouse path: windowId or pid is necessary.", noTarget: out }
  return { ok: true, strokes: out, ...(added ? { given: all.map((l) => l.given) } : {}) }
}
