/**
 * The check before a `path`: no stroke can start on a control of the window. Such
 * a stroke is lost, or it presses a tool and changes all the strokes after it.
 *
 * It reads the `interactive` snapshot of the target one time for each call. The
 * check is a help, not a guard: with no good snapshot the path runs. The helper has
 * its own checks of the window and of password fields.
 *
 * With only a `pid`, the helper draws in the focused window of the app, and no route
 * tells which one that is. But it refuses a stroke when the element at its start is not
 * in that window (`pointIsInWindow` in AXService.swift). So a stroke that runs is in
 * the window that is in front at its start, and this check reads that window.
 *
 * Known limits: it does not know the edge of a panel far from its controls, or a
 * control that has no element in the tree. It can refuse a good start on a shape that a
 * canvas app shows as a button or a link, in a small signature field that has the role of
 * a control, or where a scroll area hides a control that is still in the tree. The error
 * gives the way out.
 *
 * @module lib/path-start
 */

import type { SocketFetch } from "./client.ts"
import { frontWindowAt } from "./path-target.ts"
import { compactText, isErrorBody } from "./render.ts"

/** The time limit of one read. A slow app gets no check. */
const READ_TIMEOUT_MS = 1_000

/** The time limit of all reads of a single call. A batch has one read only. */
const ALL_READS_MS = 2_000

/** The space around a control, in points. It closes the space between two tools. */
const MARGIN = 8

/** A larger part of the window than this is the canvas, not a control or a panel. */
const MAX_CONTROL_PART = 0.25

/** The shortest side of a free area that can hold a drawing, in points. */
const MIN_FREE_SIDE = 100

/** The most areas for {@link panelsOf} and the free area, so that they stay short. */
const MAX_AREAS = 400

/** The largest space between two controls in one row of a panel, in points. */
const ROW_GAP = 30

/** The largest space between two rows of a panel, in points. */
const COLUMN_GAP = 60

/** The largest width of a panel, in points. A toolbar is wider, and is not a panel. */
const MAX_PANEL_WIDTH = 250

/** Fewer rows than this are not a panel, only controls that are near. */
const MIN_PANEL_ROWS = 3

/**
 * For a start on a control on purpose, for example on a slider. These operations have no
 * check here. The helper still checks the window, password fields and the user.
 */
const WAY_OUT = "If this start is correct, use `drag`, or `down`, `move` and `up` in a `batch`."

/** The most stroke indexes in one error. */
const MAX_INDEXES = 20

/** The line names of `SnapshotFormat` in the helper that are a control. */
const CONTROL_NAMES: ReadonlySet<string> = new Set(
  `button popupbutton menubutton checkbox radiobutton switch toggle slider incrementor textfield
  securetextfield searchfield combobox disclosuretriangle colorwell datefield timefield tab link
  menuitem`.split(/\s+/),
)

/**
 * One line with an area. App text is always between `"` characters, so it cannot
 * be the end of a line, and it cannot start one.
 */
const LINE_RE = /^( *)([A-Za-z0-9]+) .*\bbox=(-?\d+),(-?\d+),(\d+),(\d+)$/

/** The line names that hold other controls. */
const WINDOW_NAMES: ReadonlySet<string> = new Set(["window", "dialog", "sheet"])

/** An area on the screen. The right and the bottom edge are not in it. */
interface Area {
  left: number
  top: number
  right: number
  bottom: number
}

interface Control extends Area {
  name: string
}

/** The error body, in the form of the errors of the helper. */
export interface PathStartError extends Record<string, unknown> {
  ok: false
  code: "path_starts_on_control"
  error: string
  completed: 0
  total: number
  /** The indexes of the first strokes with a bad start. */
  strokes: number[]
  /** The largest area with no control, `[x,y,w,h]` in screen points. */
  freeArea?: [number, number, number, number]
}

/** An area to draw in, with the controls that count for a start in it. */
interface Place {
  area: Area
  controls: Control[]
}

/** A dialog, and the areas of the dialogs that are in it. */
interface Dialog extends Place {
  inner: Area[]
}

/** One window of the snapshot, and its open dialogs. */
interface Tree {
  window: Place
  dialogs: Dialog[]
}

const size = (a: Area): number => (a.right - a.left) * (a.bottom - a.top)

const holds = (a: Area, x: number, y: number): boolean =>
  x >= a.left && x < a.right && y >= a.top && y < a.bottom

/** The part of `a` that is in `b`. */
const inside = (a: Area, b: Area): Area => ({
  left: Math.max(a.left, b.left),
  top: Math.max(a.top, b.top),
  right: Math.min(a.right, b.right),
  bottom: Math.min(a.bottom, b.bottom),
})

const withMargin = (c: Control): Control => ({
  name: c.name,
  left: c.left - MARGIN,
  top: c.top - MARGIN,
  right: c.right + MARGIN,
  bottom: c.bottom + MARGIN,
})

/**
 * The windows of the text. A line with an indent is in the window above it. A dialog in
 * a window is not a control: a drawing can start in it. A web page can also have a small
 * group of buttons with the role dialog, for example the colors of Excalidraw. That is
 * not an open dialog.
 *
 * The controls of a dialog have a larger indent, directly below its line. The tree can also
 * have the page behind the dialog, so for a start in a dialog only its own controls count,
 * and all menu items of the window, because an open menu is above all.
 */
function readTrees(content: string): Tree[] {
  const trees: Tree[] = []
  /** The dialogs around the present line, with their indent. */
  let open: Array<{ indent: number; dialog: Dialog }> = []
  for (const line of content.split("\n")) {
    const indent = line.search(/\S/)
    // A line with no area also ends the dialogs before it.
    open = open.filter((d) => d.indent < indent)
    const m = LINE_RE.exec(line)
    if (!m) continue
    const [x, y, w, h] = m.slice(3).map(Number) as [number, number, number, number]
    const name = m[2] as string
    const area = { left: x, top: y, right: x + w, bottom: y + h }
    const last = trees.at(-1)
    if (WINDOW_NAMES.has(name)) {
      const dialog: Dialog = { area, controls: [], inner: [] }
      if (indent === 0) trees.push({ window: dialog, dialogs: [] })
      else if (last && w >= MIN_FREE_SIDE && h >= MIN_FREE_SIDE) {
        for (const d of open) d.dialog.inner.push(area)
        last.dialogs.push(dialog)
        open.push({ indent, dialog })
      }
    } else if (last && CONTROL_NAMES.has(name) && w > 0 && h > 0) {
      const control = { ...area, name }
      for (const p of [last.window, ...open.map((d) => d.dialog)]) p.controls.push(control)
    }
  }
  return trees.map(({ window, dialogs }) => {
    const ready = (controls: Control[]): Control[] => {
      const small = controls.filter((c) => size(c) <= MAX_CONTROL_PART * size(window.area))
      // The panels are first, so that a control wins over the panel around it.
      return [...panelsOf(small), ...small].map(withMargin)
    }
    const menu = window.controls.filter((c) => c.name === "menuitem")
    return {
      window: { area: window.area, controls: ready(window.controls) },
      dialogs: dialogs.map((d) => ({
        ...d,
        controls: ready([...new Set([...menu, ...d.controls])]),
      })),
    }
  })
}

/** The areas around each group of areas that are connected by `near`. */
function groups(
  areas: readonly Area[],
  near: (a: Area, b: Area) => boolean,
): Array<{ area: Area; count: number }> {
  const left = [...areas]
  const out: Array<{ area: Area; count: number }> = []
  for (let first = left.pop(); first !== undefined; first = left.pop()) {
    const group = [first]
    for (const a of group) {
      for (let i = left.length - 1; i >= 0; i--)
        if (near(a, left[i] as Area)) group.push(...left.splice(i, 1))
    }
    const area = {
      left: Math.min(...group.map((a) => a.left)),
      top: Math.min(...group.map((a) => a.top)),
      right: Math.max(...group.map((a) => a.right)),
      bottom: Math.max(...group.map((a) => a.bottom)),
    }
    out.push({ area, count: group.length })
  }
  return out
}

/** The space between two areas. Less than 0 when they overlap in that direction. */
const gapX = (a: Area, b: Area): number => Math.max(a.left, b.left) - Math.min(a.right, b.right)
const gapY = (a: Area, b: Area): number => Math.max(a.top, b.top) - Math.min(a.bottom, b.bottom)

/**
 * The panels: 3 narrow rows of controls or more, one below the other. The tree has no
 * element for the panel itself, and a stroke that starts between its controls is lost.
 * A wide row is a toolbar: it goes out first, so it does not connect two panels.
 */
function panelsOf(controls: readonly Control[]): Control[] {
  if (controls.length > MAX_AREAS) return []
  const narrow = (a: Area): boolean => a.right - a.left <= MAX_PANEL_WIDTH
  const rows = groups(controls, (a, b) => gapY(a, b) < 0 && gapX(a, b) <= ROW_GAP)
    .map((row) => row.area)
    .filter(narrow)
  return groups(rows, (a, b) => gapX(a, b) < 0 && gapY(a, b) <= COLUMN_GAP)
    .filter((panel) => panel.count >= MIN_PANEL_ROWS && narrow(panel.area))
    .map(({ area: { left, top, right, bottom } }) => ({ name: "panel", left, top, right, bottom }))
}

/** The different edges in one direction, in sequence, inside the window. */
function edges(from: number, to: number, values: number[]): number[] {
  return [...new Set([from, to, ...values.filter((v) => v > from && v < to)])].sort((a, b) => a - b)
}

/**
 * The largest rectangle of the window with no control. The edges of the controls
 * make a grid, and each row of it gives the largest rectangle that ends there.
 */
function freeArea(window: Area, controls: readonly Area[]): PathStartError["freeArea"] {
  if (controls.length > MAX_AREAS) return undefined
  // A dialog that is outside the window.
  if (window.right <= window.left || window.bottom <= window.top) return undefined
  const xs = edges(
    window.left,
    window.right,
    controls.flatMap((c) => [c.left, c.right]),
  )
  const ys = edges(
    window.top,
    window.bottom,
    controls.flatMap((c) => [c.top, c.bottom]),
  )
  /** For each column, the top of its free part above the present row. */
  const tops = xs.slice(1).map(() => window.top)
  let best: Area | undefined
  let bestSize = 0
  for (const [row, top] of ys.slice(0, -1).entries()) {
    const bottom = ys[row + 1] as number
    for (const c of controls) {
      if (c.top >= bottom || c.bottom <= top) continue
      for (const [col, left] of xs.slice(0, -1).entries())
        if (left >= c.left && left < c.right) tops[col] = bottom
    }
    // The open columns, with the first x that each top can use.
    const open: Array<{ left: number; top: number }> = []
    for (const [col, left] of xs.entries()) {
      // After the last column, a full one closes the others.
      const next = tops[col] ?? bottom
      let from = left
      while (open.length > 0 && (open.at(-1) as { top: number }).top <= next) {
        const o = open.pop() as { left: number; top: number }
        const size = (left - o.left) * (bottom - o.top)
        if (size > bestSize && left - o.left >= MIN_FREE_SIDE && bottom - o.top >= MIN_FREE_SIDE) {
          bestSize = size
          best = { left: o.left, top: o.top, right: left, bottom }
        }
        from = o.left
      }
      open.push({ left: from, top: next })
    }
  }
  return best && [best.left, best.top, best.right - best.left, best.bottom - best.top]
}

/** A snapshot that was read. `complete`: no part of the tree is missing. */
interface Reading {
  trees: Tree[]
  complete: boolean
}

/** The window that the strokes start in, or null when it is not known. It never throws. */
async function readTarget(
  body: Record<string, unknown>,
  socketFetch: SocketFetch,
  signal?: AbortSignal,
): Promise<{ tree: Tree; complete: boolean } | null> {
  const endsAt = performance.now() + ALL_READS_MS
  const timeLimit = (): number =>
    Math.max(1, Math.min(READ_TIMEOUT_MS, Math.floor(endsAt - performance.now())))
  const read = async (target: Record<string, unknown>): Promise<Reading | null> => {
    try {
      const { status, body: got } = await socketFetch(
        "snapshot",
        { ...target, format: "interactive", boxes: true },
        { timeoutMs: timeLimit(), ...(signal ? { signal } : {}) },
      )
      const content = isErrorBody(status, got) ? undefined : compactText(got)
      if (content === undefined) return null
      const complete = (got as { truncated?: unknown }).truncated === false
      return { trees: readTrees(content), complete }
    } catch {
      return null
    }
  }
  /** The tree of a read that has one window only. */
  const only = (r: Reading | null): { tree: Tree; complete: boolean } | null => {
    const tree = r?.trees[0]
    return r && tree && r.trees.length === 1 ? { tree, complete: r.complete } : null
  }

  if (body.windowId !== undefined) return only(await read({ windowId: body.windowId }))
  const app = await read({ pid: body.pid })
  if (!app) return null
  // The input session ends after 3 s with no input, so a batch has this read only.
  const inBatch = body.inputSession !== undefined
  const starts = (body.strokes as number[][]).map((s) => s.slice(0, 2))
  const touched = app.trees.filter((t) =>
    starts.some(([x = 0, y = 0]) => holds(t.window.area, x, y)),
  )
  const tree = touched[0]
  // No other window of the app is at a start, so it does not matter which one is in front.
  if (app.complete && tree && touched.length === 1) return { tree, complete: true }
  if (inBatch) return only(app)
  const front = await frontWindowAt(starts, socketFetch, {
    pid: body.pid,
    timeoutMs: timeLimit(),
    signal,
  })
  return front ? only(await read({ windowId: front.windowId })) : only(app)
}

/** What the check did when it cannot tell that all starts are good, for `startCheck`. */
type SkippedCheck = "did not run" | "saw only a part of the window"

/**
 * Find the strokes that start on a control. It sends one read, or three when windows of
 * the app overlap at a start. It never throws.
 *
 * @param body - The daemon body of the `path`, with its strokes in screen points.
 * @param socketFetch - The transport to the helper.
 * @param signal - The abort signal of the call.
 * @param onSkip - Called when the check could not run, or found nothing in a cut tree.
 * @returns The error body, or null when the path can run.
 */
export async function pathStartError(
  body: Record<string, unknown>,
  socketFetch: SocketFetch,
  signal?: AbortSignal,
  onSkip?: (what: SkippedCheck) => void,
): Promise<PathStartError | null> {
  const target = await readTarget(body, socketFetch, signal)
  if (!target) {
    onSkip?.("did not run")
    return null
  }
  const { tree, complete } = target

  const strokes = body.strokes as number[][]
  const bad: Array<{ index: number; name: string }> = []
  for (const [index, [x = 0, y = 0]] of strokes.entries()) {
    // The deepest dialogs at the start. Two that overlap both count: the front one is not known.
    const inner = tree.dialogs.filter(
      (d) => holds(d.area, x, y) && !d.inner.some((a) => holds(a, x, y)),
    )
    const places: Place[] = inner.length > 0 ? inner : [tree.window]
    const hits = places.flatMap((p) => p.controls).filter((c) => holds(c, x, y))
    // The last line is the deepest one: a button, not the panel around it.
    const hit = hits.at(-1)
    if (hit) bad.push({ index, name: hit.name })
  }
  const first = bad[0]
  if (first === undefined) {
    // The part that is missing can have a control at a start.
    if (!complete) onSkip?.("saw only a part of the window")
    return null
  }

  // A tree with a missing part can have a control in the area. An open dialog can block
  // the page behind it, or be only a cookie banner: the area is in it only when all starts
  // are. With two dialogs the front one is not known.
  const place = tree.dialogs[0] ?? tree.window
  const known =
    complete &&
    tree.dialogs.length < 2 &&
    (place === tree.window || strokes.every(([x = 0, y = 0]) => holds(place.area, x, y)))
  const free = known ? freeArea(inside(place.area, tree.window.area), place.controls) : undefined
  const what =
    bad.length === 1
      ? `stroke ${first.index} starts on or near a ${first.name}`
      : `${bad.length} of ${strokes.length} strokes start on or near a control, first stroke ${first.index} (${first.name})`
  const advice = free
    ? `The largest area with no control is [${free.join(",")}] ([x,y,w,h] in screen points). Move the drawing into it, for example with \`box\` and \`view\`.`
    : "Take a screenshot, find the free canvas, and move the drawing into it."
  return {
    ok: false,
    code: "path_starts_on_control",
    error: `${what}. Nothing was drawn. ${advice} ${WAY_OUT}`,
    completed: 0,
    total: strokes.length,
    strokes: bad.slice(0, MAX_INDEXES).map((b) => b.index),
    ...(free ? { freeArea: free } : {}),
  }
}

/** A transport that does the check of {@link pathStartError} before each `path`. */
export function withPathStart(socketFetch: SocketFetch): SocketFetch {
  return async (route, body, opts) => {
    const isPath = route === "mouse" && body?.op === "path"
    let skipped: SkippedCheck | undefined
    const onSkip = (what: SkippedCheck): void => {
      skipped = what
    }
    const refused = isPath ? await pathStartError(body, socketFetch, opts?.signal, onSkip) : null
    if (refused) return { status: 409, body: refused }
    const res = await socketFetch(route, body, opts)
    if (!skipped || res.body === null || typeof res.body !== "object") return res
    const advice =
      body?.windowId === undefined
        ? "Give `windowId`, and look at a screenshot."
        : "Look at a screenshot."
    const startCheck = `The check for strokes that start on a control ${skipped}. ${advice}`
    return { ...res, body: { ...res.body, startCheck } }
  }
}

export { pathTargetHint } from "./path-target.ts"
