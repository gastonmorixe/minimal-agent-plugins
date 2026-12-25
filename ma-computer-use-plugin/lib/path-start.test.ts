/**
 * Tests of the check that no stroke of a `path` starts on a control. The tree is
 * the recorded `interactive` snapshot of Excalidraw from 2026-12-24 (run A2),
 * where drawings started on the toolbar and selected a different tool.
 *
 * @module lib/path-start.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { describe, expect, test } from "bun:test"

import { runWithDeps } from "../handlers/computer.ts"

import { executeBatch } from "./batch.ts"
import type { SocketFetch } from "./client.ts"
import { withFakeInputSession } from "./fake-input-session.ts"
import { pathStartError, withPathStart } from "./path-start.ts"
import { validateToolInput } from "./routes.ts"
import type { TUIContext } from "./types.ts"

/**
 * The recorded tree. The window is 112,315,721,592. The side bar comes from a later
 * snapshot of the same window.
 */
const EXCALIDRAW = `app "Chromium" pid=61554
window "Excalidraw Whiteboard - Chromium - Default" [e1] box=112,315,721,592
  button "Back" [e1] disabled box=226,321,34,34
  button "Forward" [e1] disabled box=262,321,34,34
  button "Reload" [e1] box=298,321,34,34
  popupbutton "View site information" [e1] box=346,326,24,24
  textfield "Address and search bar" [e1] value="https://excalidraw.com" box=378,326,204,24
  button "Install Excalidraw" [e1] box=590,326,24,24
  button "Bookmark this tab" [e1] box=622,326,24,24
  popupbutton "Chromium Web Store" [e1] box=667,321,34,34
  popupbutton "Extensions" [e1] box=703,321,34,34
  button "Default" [e1] box=757,321,34,34
  popupbutton "Chromium" [e1] box=793,321,34,34
  group "Selected shape actions Stroke width Stroke style Sloppiness Opacity 100 0 Layers" +22 chars [e1] box=168,362,665,545
  popupbutton [e1] box=184,378,36,36
  dialog [e1] box=196,470,171,34
    button "#1e1e1e" [e1] box=196,476,22,22
    button "#e03131" [e1] box=223,476,22,22
    button "#2f9e44" [e1] box=250,476,22,22
    button "#1971c2" [e1] box=277,476,22,22
    button "#f08c00" [e1] box=304,476,22,22
    popupbutton "Stroke" [e1] box=341,474,26,26
  dialog [e1] box=196,532,171,34
    button "transparent" [e1] box=196,538,22,22
    button "#ffc9c9" [e1] box=223,538,22,22
    button "#b2f2bb" [e1] box=250,538,22,22
    button "#a5d8ff" [e1] box=277,538,22,22
    button "#ffec99" [e1] box=304,538,22,22
    popupbutton "Background" [e1] box=341,536,26,26
  radiobutton "Thin" [e1] unchecked box=207,609,13,13
  radiobutton "Medium" [e1] checked box=247,609,13,13
  radiobutton "Bold" [e1] unchecked box=287,609,13,13
  radiobutton "Solid" [e1] checked box=207,677,13,13
  radiobutton "Dashed" [e1] unchecked box=247,677,13,13
  radiobutton "Dotted" [e1] unchecked box=287,677,13,13
  radiobutton "Architect" [e1] unchecked box=207,745,13,13
  radiobutton "Artist" [e1] checked box=247,745,13,13
  radiobutton "Cartoonist" [e1] unchecked box=287,745,13,13
  slider "Opacity 100 0" [e1] value="100" actions=AXIncrement,AXDecrement box=196,806,171,4
  checkbox "Keep selected tool active after drawing" [e1] checked box=250,382,36,36
  checkbox "Hand (panning tool)" [e1] unchecked box=299,382,36,36
  checkbox "Selection" [e1] unchecked box=339,382,36,36
  checkbox "Rectangle" [e1] unchecked box=379,382,36,36
  checkbox "Ellipse" [e1] checked box=419,382,36,36
  checkbox "Arrow" [e1] unchecked box=459,382,36,36
  checkbox "Draw" [e1] unchecked box=499,382,36,36
  checkbox "Text" [e1] unchecked box=539,382,36,36
  checkbox "Sticky note" [e1] unchecked box=579,382,36,36
  checkbox "Eraser" [e1] unchecked box=619,382,36,36
  popupbutton "More tools" [e1] box=668,382,36,36
  button "Live collaboration..." [e1] box=733,378,36,36
  checkbox "Library" [e1] unchecked box=781,378,36,36
  popupbutton "Zoom: 100%" [e1] box=184,855,60,36
  button "Expand Tabs (⇧⌘L)" [e1] box=124,368,32,32
  popupbutton "Tab groups" [e1] box=126,408,28,28
  popupbutton "Tab search" [e1] box=126,438,28,28
  radiobutton "tab" [e1] unchecked box=124,483,32,30
  radiobutton "tab" [e1] unchecked box=124,515,32,30
  radiobutton "tab" [e1] checked box=124,547,32,30
  button "New tab" [e1] box=124,585,32,32`

const FREE = [450, 500, 700, 800]

interface Call {
  route: string
  body: Record<string, unknown> | undefined
}

/** A fake helper that gives `content` for a snapshot. */
function helper(content: unknown, more: Record<string, unknown> = {}) {
  const calls: Call[] = []
  const socketFetch: SocketFetch = async (route, body) => {
    calls.push({ route, body })
    if (route !== "snapshot") return { status: 200, body: { ok: true, completed: 1, total: 1 } }
    return { status: 200, body: { format: "interactive", content, truncated: false, ...more } }
  }
  return { calls, socketFetch }
}

const check = (strokes: number[][], content: unknown = EXCALIDRAW, more = {}) =>
  pathStartError({ op: "path", windowId: 7, strokes }, helper(content, more).socketFetch)

describe("the start of a stroke", () => {
  test("on a tool of the toolbar: the error names the stroke, the control and the free area", async () => {
    const error = await check([FREE, [500, 400, 600, 600]])
    expect(error).toMatchObject({
      ok: false,
      code: "path_starts_on_control",
      completed: 0,
      total: 2,
    })
    expect(error?.strokes).toEqual([1])
    expect(error?.error).toContain("stroke 1 starts on or near a checkbox")
    expect(error?.error).toContain("Nothing was drawn")
    // Right of the left panel, and below the toolbar.
    expect(error?.freeArea).toEqual([375, 426, 458, 481])
    expect(error?.error).toContain("[375,426,458,481]")
  })

  test("on a panel of the web page, or in the small space between two tools", async () => {
    expect((await check([[250, 515, 600, 600]]))?.error).toContain("near a panel")
    expect((await check([[497, 400, 600, 600]]))?.strokes).toEqual([0])
    expect((await check([[400, 338, 600, 600]]))?.error).toContain("near a textfield")
  })

  test("on the empty part of a panel, between its controls (the house of run A4)", async () => {
    for (const [x, y] of [
      [320, 590],
      [228, 650],
      [240, 720],
      [330, 780],
    ] as const)
      expect((await check([[x, y, 600, 600]]))?.strokes, `${x},${y}`).toEqual([0])
  })

  test("a good start near two controls is not refused", async () => {
    for (const [name, x, y] of [
      ["below the toolbar, on the canvas hint text", 480, 432],
      ["below the toolbar, right", 760, 430],
      ["between More tools and Live collaboration", 718, 400],
      ["next to the panel", 384, 600],
      ["at the bottom, right of the zoom button", 400, 880],
      ["in the middle", 600, 650],
    ] as const)
      expect(await check([[x, y, 600, 600]]), name).toBeNull()
    // Two near controls alone are not a panel.
    const two = `window "w" [e1] box=0,0,1000,800
  button "a" [e2] box=400,100,40,40
  button "b" [e3] box=400,180,40,40
  button "c" [e4] box=480,100,40,40`
    expect(await check([[420, 160, 600, 600]], two)).toBeNull()
    expect(await check([[460, 120, 600, 600]], two)).toBeNull()
  })

  test("the space between a long toolbar and a high side bar is not a panel", async () => {
    const page = `window "w" [e1] box=0,0,1000,800
  button "bar" [e2] box=0,0,1000,40
  button "side" [e3] box=0,60,200,700
  button "a" [e4] box=960,760,30,30`
    expect(await check([[400, 300, 600, 600]], page)).toBeNull()
  })

  test("the error gives the way for a start that is correct, and that way has no check", async () => {
    // A slider, on purpose.
    const error = await check([[280, 808, 350, 808]])
    expect(error?.error).toContain(
      "If this start is correct, use `drag`, or `down`, `move` and `up` in a `batch`.",
    )
    const h = helper(EXCALIDRAW)
    const send = withPathStart(h.socketFetch)
    for (const op of ["drag", "down", "move", "up"])
      await send("mouse", { op, x: 280, y: 808, toX: 350, toY: 808, windowId: 7 })
    expect(h.calls.map((c) => c.body?.op)).toEqual(["drag", "down", "move", "up"])
  })

  test("a stroke that only crosses a control is good: the canvas keeps the pointer", async () => {
    expect(await check([[...FREE, 500, 400]])).toBeNull()
  })

  test("the free area has no control, and a stroke that starts in it is good", async () => {
    const [x, y, w, h] = ((await check([[500, 400, 1, 1]]))?.freeArea ?? [0, 0, 0, 0]) as [
      number,
      number,
      number,
      number,
    ]
    const corners = [
      [x, y],
      [x + w - 1, y],
      [x, y + h - 1],
      [x + w - 1, y + h - 1],
    ]
    expect(await check(corners.map(([a, b]) => [a as number, b as number, 600, 600]))).toBeNull()
  })

  test("many bad strokes give a short text", async () => {
    const error = await check(Array(60).fill([500, 400, 600, 600]))
    expect(error?.strokes).toHaveLength(20)
    expect(error?.error).toContain("60 of 60 strokes")
    expect(error?.error.length).toBeLessThan(400)
  })

  test("no app text comes into the error, and app text cannot make a control", async () => {
    const error = await check([[500, 400, 600, 600]])
    expect(JSON.stringify(error)).not.toContain("Draw")
    const fake = `window "w" [e1] box=0,0,900,900\n  button "x box=440,490,99,99"`
    expect(await check([FREE], fake)).toBeNull()
  })
})

describe("a web dialog", () => {
  const PAGE = `window "w" [e1] box=0,0,1000,800
  button "behind" [e2] box=20,20,60,30`
  const DIALOG = `${PAGE}
  dialog "Sign" [e3] box=300,200,400,300
    button "Clear" [e4] box=320,450,60,30
    button "OK" [e5] box=620,450,60,30`

  test("a start on its free part is good", async () => {
    expect(await check([[500, 320, 600, 330]], DIALOG)).toBeNull()
    expect((await check([[330, 460, 600, 330]], DIALOG))?.error).toContain("near a button")
  })

  test("the free area is in the open dialog, not on the page behind it", async () => {
    const error = await check([[330, 460, 600, 330]], DIALOG)
    expect(error?.freeArea).toEqual([300, 200, 400, 242])
  })

  test("no free area when the dialog has no space, or when two are open", async () => {
    const full = `${PAGE}
  sheet [e3] box=300,200,150,150
    button "a" [e4] box=350,250,50,50`
    const two = `${DIALOG}\n  dialog [e6] box=50,550,300,200`
    for (const [content, x, y] of [
      [full, 360, 260],
      [two, 330, 460],
    ] as const) {
      const error = await check([[x, y, 600, 330]], content)
      expect(error?.code).toBe("path_starts_on_control")
      expect(error?.freeArea).toBeUndefined()
      expect(error?.error).toContain("Take a screenshot")
    }
  })

  test("a control of the page behind the dialog refuses no start in it", async () => {
    // The tree keeps the page behind a web dialog, before and after its lines.
    const behind = `window "w" [e1] box=0,0,1000,800
  button "before" [e2] box=480,310,60,30
  dialog "Sign" [e3] box=300,200,400,300
    button "Clear" [e4] box=320,450,60,30
    button "OK" [e5] box=620,450,60,30
  button "after" [e6] box=560,310,60,30`
    expect(await check([[500, 320, 600, 330]], behind)).toBeNull()
    expect(await check([[580, 320, 600, 330]], behind)).toBeNull()
    // The controls of the dialog still count, and only they make its free area smaller.
    const error = await check([[330, 460, 600, 330]], behind)
    expect(error?.error).toContain("near a button")
    expect(error?.freeArea).toEqual([300, 200, 400, 242])
  })

  test("a refused start outside an open dialog gets no free area in it", async () => {
    // A cookie banner, and a start on the toolbar.
    const error = await check([[30, 30, 600, 330]], DIALOG)
    expect(error?.strokes).toEqual([0])
    expect(error?.freeArea).toBeUndefined()
    expect(error?.error).toContain("Take a screenshot")
    // The same when only one of two refused starts is in the dialog.
    const both = await check(
      [
        [330, 460, 600, 330],
        [30, 30, 600, 330],
      ],
      DIALOG,
    )
    expect(both?.strokes).toEqual([0, 1])
    expect(both?.freeArea).toBeUndefined()
  })

  test("a good start on the page behind a banner also stops its free area", async () => {
    const banner = `${PAGE}
  dialog "Cookies" [e3] box=0,600,1000,200
    button "Accept" [e4] box=850,680,100,40`
    const starts = [
      [300, 300, 400, 400],
      [900, 700, 950, 750],
    ]
    const error = await check(starts, banner)
    expect(error?.strokes).toEqual([1])
    expect(error?.freeArea).toBeUndefined()
    // With all starts in it, the area is there.
    expect((await check(starts.slice(1), banner))?.freeArea).toEqual([0, 600, 842, 200])
  })

  test("a menu that is open above the dialog counts, before or after it in the tree", async () => {
    const menu = `  menuitem "Copy" [e8] box=450,300,120,30`
    const [first, ...rest] = DIALOG.split("\n")
    for (const content of [`${DIALOG}\n${menu}`, [first, menu, ...rest].join("\n")])
      expect((await check([[500, 315, 600, 330]], content))?.error).toContain("near a menuitem")
  })

  test("nested dialogs use the inner one, and dialogs that overlap use both", async () => {
    const nested = `${DIALOG}
    dialog "Inner" [e6] box=310,430,200,65
    dialog "Inner" [e7] box=310,300,200,190
      button "x" [e8] box=480,310,20,20`
    // "Clear" of the outer dialog is behind the inner one.
    expect(await check([[330, 460, 600, 330]], nested)).toBeNull()
    expect((await check([[490, 320, 600, 330]], nested))?.strokes).toEqual([0])
    const overlap = `${DIALOG}\n  dialog "B" [e6] box=310,300,200,190`
    expect((await check([[330, 460, 600, 330]], overlap))?.strokes).toEqual([0])
  })

  test("the free area of a dialog that is larger than the window stays in the window", async () => {
    const tall = `${PAGE}
  dialog [e3] box=300,200,400,2000
    button "a" [e4] box=300,200,400,50`
    expect((await check([[330, 220, 600, 330]], tall))?.freeArea).toEqual([300, 258, 400, 542])
  })

  test("a dialog with no area ends the dialog before it", async () => {
    const content = `${DIALOG}
  dialog "No area" [e6]
    button "x" [e7] box=480,310,60,30`
    expect(await check([[500, 320, 600, 330]], content)).toBeNull()
  })

  test("a dialog outside the window gives no free area", async () => {
    const out = `${PAGE}
  dialog [e3] box=1200,200,400,300
    button "a" [e4] box=1250,250,60,30`
    const error = await check([[1270, 260, 600, 330]], out)
    expect(error?.strokes).toEqual([0])
    expect(error?.freeArea).toBeUndefined()
  })

  test("the free area is cut at the left, top and right of the window too", async () => {
    const wide = `${PAGE}
  dialog [e3] box=-200,-100,1400,900
    button "a" [e4] box=0,700,1000,50`
    expect((await check([[500, 720, 600, 330]], wide))?.freeArea).toEqual([0, 0, 1000, 692])
  })

  test("the controls of a dialog make panels, and count outside its area", async () => {
    const rows = `${PAGE}
  dialog [e3] box=300,200,400,300
    button "a" [e4] box=320,250,100,20
    button "b" [e5] box=320,300,100,20
    button "c" [e6] box=320,350,100,20
    button "out" [e7] box=750,450,60,30`
    expect((await check([[370, 285, 600, 330]], rows))?.error).toContain("near a panel")
    expect((await check([[770, 460, 600, 330]], rows))?.error).toContain("near a button")
  })

  test("the outer dialog counts beside an inner one, and the second of two that overlap", async () => {
    const nested = `window "w" [e1] box=0,0,1000,800
  button "behind" [e2] box=600,310,60,30
  dialog [e3] box=300,200,400,300
    dialog [e4] box=310,300,200,190`
    expect(await check([[620, 320, 600, 330]], nested)).toBeNull()
    const overlap = `${DIALOG}
  dialog "B" [e6] box=310,300,200,190
    button "x" [e7] box=400,310,20,20`
    expect((await check([[410, 320, 600, 330]], overlap))?.strokes).toEqual([0])
  })

  test("a small group of buttons that is a dialog in the tree does not hide the canvas", async () => {
    // Excalidraw always has two such dialogs, 171 x 34, in its style panel.
    expect((await check([[500, 400, 1, 1]]))?.freeArea).toEqual([375, 426, 458, 481])
  })
})

describe("no false refusal", () => {
  test("a control that fills much of the window is the canvas", async () => {
    const page = `window "w" [e1] box=0,0,900,900\n  textarea [e2] box=0,50,900,850`
    expect(await check([FREE], page)).toBeNull()
  })

  test("a native dialog or two windows give no check of a wrong window", async () => {
    const one = `window "a" [e1] box=0,0,900,900\n  button "b" [e2] box=440,490,40,40`
    expect(await check([FREE], one)).not.toBeNull()
    expect(await check([FREE], `${one}\nwindow "c" [e3] box=0,0,900,900`)).toBeNull()
  })

  test("with no good snapshot, the path runs", async () => {
    for (const content of ["", 5, null, "... (no operable elements found)"])
      expect(await check([[500, 400, 600, 600]], content)).toBeNull()
    const failed: SocketFetch = async () => {
      throw new Error("no answer")
    }
    expect(await pathStartError({ strokes: [FREE], pid: 1 }, failed)).toBeNull()
    const refused: SocketFetch = async () => ({ status: 409, body: { error: "x" } })
    expect(await pathStartError({ strokes: [FREE], pid: 1 }, refused)).toBeNull()
  })

  test("a tree that is not complete gives no free area", async () => {
    const error = await check([[500, 400, 600, 600]], EXCALIDRAW, { truncated: true })
    expect(error?.freeArea).toBeUndefined()
    expect(error?.error).toContain("screenshot")
  })
})

describe("a path with only a pid, in an app with two windows", () => {
  const SMALL = `window "small" [e1] box=600,600,150,150
  button "x" [e2] box=640,640,30,30`
  const TWO = `${EXCALIDRAW}\n${SMALL}`
  const win = (windowId: number, bbox: number[]) => ({ windowId, pid: 5, bbox })
  const BIG_WIN = win(7, [112, 315, 721, 592])
  const SMALL_WIN = win(8, [600, 600, 150, 150])

  /** A fake helper with two windows, and the bodies that it got. */
  function two(windows: unknown, snapshot = TWO, truncated = false) {
    const calls: Call[] = []
    const socketFetch: SocketFetch = async (route, body) => {
      calls.push({ route, body })
      if (route === "targets") return { status: 200, body: { windows } }
      if (route !== "snapshot") return { status: 200, body: { ok: true } }
      const content = { 7: EXCALIDRAW, 8: SMALL }[body?.windowId as number] ?? snapshot
      return { status: 200, body: { format: "interactive", content, truncated } }
    }
    return { calls, raw: socketFetch, send: withPathStart(socketFetch) }
  }
  const path = (...strokes: number[][]) => ({ op: "path", pid: 5, strokes })

  test("run A4: the start on a tool is refused, with one read", async () => {
    const h = two([BIG_WIN, SMALL_WIN])
    const r = await h.send("mouse", path([500, 400, 600, 500], FREE))
    expect(r.body).toMatchObject({ code: "path_starts_on_control", strokes: [0] })
    // The free area is in the window of the strokes.
    expect((r.body as { freeArea?: number[] }).freeArea?.[0]).toBe(375)
    expect(h.calls.map((c) => c.route)).toEqual(["snapshot"])
  })

  test("where the windows overlap, the front one counts", async () => {
    const on = [655, 655, 700, 700]
    const front = two([SMALL_WIN, BIG_WIN])
    expect((await front.send("mouse", path(on))).body).toMatchObject({ strokes: [0] })
    expect(front.calls.map((c) => [c.route, c.body?.pid, c.body?.windowId])).toEqual([
      ["snapshot", 5, undefined],
      ["targets", 5, undefined],
      ["snapshot", undefined, 8],
    ])
    const behind = two([BIG_WIN, SMALL_WIN])
    expect((await behind.send("mouse", path(on))).body).toEqual({ ok: true })
  })

  test("the helper still gets only the pid: the check does not change the target", async () => {
    const h = two([BIG_WIN, SMALL_WIN])
    const r = await h.send("mouse", path(FREE))
    expect(r.body).toEqual({ ok: true })
    expect(h.calls.at(-1)).toEqual({ route: "mouse", body: path(FREE) })
  })

  test("a tree that is not complete can miss a window, so the front one is read", async () => {
    const h = two([BIG_WIN], EXCALIDRAW, true)
    await h.send("mouse", path(FREE))
    expect(h.calls.map((c) => c.route)).toEqual(["snapshot", "targets", "snapshot", "mouse"])
  })

  test("in a batch: one read of 1 s, with no session id, also when windows overlap", async () => {
    const opts: Array<number | undefined> = []
    const h = two([SMALL_WIN, BIG_WIN])
    const send = withPathStart(async (route, body, o) => {
      if (route !== "mouse") opts.push(o?.timeoutMs)
      return h.raw(route, body, o)
    })
    const body = { ...path([655, 655, 700, 700]), inputSession: "s1" }
    const r = await send("mouse", body)
    expect(r.body).toMatchObject({ ok: true, startCheck: expect.stringContaining("did not run") })
    expect(h.calls.map((c) => c.route)).toEqual(["snapshot", "mouse"])
    expect(h.calls[0]?.body).toEqual({ pid: 5, format: "interactive", boxes: true })
    expect(h.calls[1]?.body).toEqual(body)
    expect(opts).toEqual([1000])
    // A start in one window only has its full check.
    const bad = { ...path([500, 400, 600, 500]), inputSession: "s1" }
    expect((await send("mouse", bad)).body).toMatchObject({ strokes: [0] })
  })

  test("starts in two windows: the path runs, and the result tells it", async () => {
    const h = two([BIG_WIN, SMALL_WIN], `window "a" [e1] box=0,0,9,9\nwindow "b" [e2] box=20,0,9,9`)
    const r = await h.send("mouse", path([1, 1, 2, 2], [21, 1, 22, 2]))
    expect(r.body).toMatchObject({ ok: true, startCheck: expect.stringContaining("did not run") })
  })
})

test("a check that did not run is in the result", async () => {
  const two = `window "a" [e1] box=0,0,900,900\nwindow "b" [e2] box=0,0,900,900`
  const send = withPathStart(helper(two).socketFetch)
  const r = await send("mouse", { op: "path", pid: 5, strokes: [FREE] })
  expect(r.body).toMatchObject({ ok: true, startCheck: expect.stringContaining("did not run") })
})

describe("the text of startCheck", () => {
  const path = (target: Record<string, unknown>) => ({ op: "path", strokes: [FREE], ...target })
  const textOf = async (socketFetch: SocketFetch, target: Record<string, unknown>) => {
    const r = await withPathStart(socketFetch)("mouse", path(target))
    return (r.body as { startCheck?: string }).startCheck
  }
  const failed: SocketFetch = async (route) => {
    if (route === "snapshot") throw new Error("no answer")
    return { status: 200, body: { ok: true } }
  }

  test("a cut tree with no bad start tells that the check saw only a part", async () => {
    const cut = helper(EXCALIDRAW, { truncated: true })
    expect(await textOf(cut.socketFetch, { windowId: 7 })).toContain("only a part of the window")
    expect(cut.calls.map((c) => c.route)).toEqual(["snapshot", "mouse"])
    // A full tree gives no text, and a bad start in a cut tree is still refused.
    expect(await textOf(helper(EXCALIDRAW).socketFetch, { windowId: 7 })).toBeUndefined()
    expect(await check([[500, 400, 600, 600]], EXCALIDRAW, { truncated: true })).not.toBeNull()
  })

  test("it asks for windowId only when the call has none", async () => {
    expect(await textOf(failed, { pid: 5 })).toContain("Give `windowId`")
    const text = await textOf(failed, { windowId: 7 })
    expect(text).toContain("did not run")
    expect(text).toContain("screenshot")
    expect(text).not.toContain("windowId")
  })
})

describe("the calls to the helper", () => {
  const INPUT = { action: "mouse", op: "path", windowId: 7, strokes: [[500, 400, 600, 600]] }

  async function run(input: Record<string, unknown>, socketFetch: SocketFetch) {
    const ctx = {
      trigger: { type: "tool", id: "t", name: "Computer", input },
      packageDir: "/pkg",
      cwd: "/work",
    } as unknown as TUIContext
    const r = await runWithDeps(ctx, {
      socketFetch,
      lease: false,
      ensure: async () => ({ ok: true }),
    })
    if (r.kind !== "tool_result") throw new Error("no tool result")
    return r
  }

  test("a bad path sends one read and no mouse input", async () => {
    const h = helper(EXCALIDRAW)
    const r = await run(INPUT, h.socketFetch)
    expect(r.is_error).toBe(true)
    expect(r.content).toContain("path_starts_on_control")
    expect(h.calls).toEqual([
      { route: "snapshot", body: { windowId: 7, format: "interactive", boxes: true } },
    ])
  })

  test("a good path sends one read for all its strokes, then the path", async () => {
    const h = helper(EXCALIDRAW)
    const r = await run({ ...INPUT, strokes: Array(50).fill(FREE) }, h.socketFetch)
    expect(r.is_error).toBe(false)
    expect(h.calls.map((c) => c.route)).toEqual(["snapshot", "mouse"])
  })

  test("a different mouse operation sends no snapshot", async () => {
    const h = helper(EXCALIDRAW)
    await run({ action: "mouse", op: "click", x: 500, y: 400 }, h.socketFetch)
    expect(h.calls.map((c) => c.route)).toEqual(["mouse"])
  })

  test("in a batch, the bad path stops the batch before its strokes", async () => {
    const h = helper(EXCALIDRAW)
    const v = validateToolInput({
      action: "batch",
      sequence: [{ action: "key", key: "p" }, INPUT, { action: "screenshot" }],
    })
    if (!v.ok) throw new Error(v.error)
    const out = await executeBatch(v.body, {
      socketFetch: withPathStart(withFakeInputSession(h.socketFetch)),
      endInputSession: async () => {},
    })
    expect(out).toMatchObject({
      kind: "done",
      isError: true,
      body: { completed: 2, last: { code: "path_starts_on_control" } },
    })
    expect(h.calls.map((c) => c.route)).toEqual(["key", "snapshot"])
  })

  test("the handler does the check in a batch too, and sends no stroke", async () => {
    const h = helper(EXCALIDRAW)
    const sequence = [{ action: "key", key: "p" }, INPUT, { action: "apps" }]
    const r = await run({ action: "batch", sequence }, withFakeInputSession(h.socketFetch))
    expect(r.is_error).toBe(true)
    expect(r.content).toContain("path_starts_on_control")
    expect(h.calls.map((c) => c.route)).toEqual(["key", "snapshot"])
  })
})

test("in a batch, the step summary keeps the text of a check that did not run", async () => {
  const failed: SocketFetch = async (route) => {
    if (route === "snapshot") throw new Error("no answer")
    return { status: 200, body: { ok: true, completed: 1, total: 1 } }
  }
  const v = validateToolInput({
    action: "batch",
    sequence: [{ action: "mouse", op: "path", windowId: 7, strokes: [FREE] }, { action: "apps" }],
  })
  if (!v.ok) throw new Error(v.error)
  const out = await executeBatch(v.body, {
    socketFetch: withPathStart(withFakeInputSession(failed)),
    endInputSession: async () => {},
  })
  expect(out).toMatchObject({
    kind: "done",
    isError: false,
    body: { results: [{ startCheck: expect.stringContaining("did not run") }, {}] },
  })
})
