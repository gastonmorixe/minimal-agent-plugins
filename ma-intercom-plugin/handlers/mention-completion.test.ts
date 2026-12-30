import { afterEach, expect, it } from "bun:test"

import type { Completion } from "../../ma-autocomplete-kit/src/completion.ts"
import type { EventHandlerContext, HookHandlerContext } from "../lib/host-types.ts"
import { _resetForTests, getFsmState, setPeers } from "../lib/mention/state.ts"
import type { PeerCandidate } from "../lib/mention/types.ts"

import onBufferChanged from "./on_buffer_changed.ts"
import onKey from "./on_key.ts"

afterEach(_resetForTests)

function peer(name: string, short: string): PeerCandidate {
  return {
    name,
    sid: `${short}-full-id`,
    short,
    pid: 1,
    model: "model",
    cwd: "/private/work/project",
    liveness: { status: "online", phase: "active", pid: 1, since: "", ageMs: 0 },
  }
}

const alice = peer("Alice", "aaa11111")
const anna = peer("Anna", "aaa22222")
const buffer = "first\nask @A, please"
const cursor = { row: 1, col: 6 }
const clear = { source: "intercom", lines: [] }

function editor() {
  setPeers([alice, anna])
  const footers: { source: string; lines: string[]; completion?: Completion }[] = []
  const styles: unknown[] = []
  function emit(channel: string, payload?: unknown): void {
    if (channel === "editor.footer.set") footers.push(payload as (typeof footers)[number])
    else if (channel === "editor.buffer.styles") styles.push(payload)
    else throw new Error(`Unexpected channel: ${channel}`)
  }
  function change(
    text = buffer,
    suppressCompletions = false,
    at = text === buffer ? cursor : undefined,
  ) {
    const payload = { text, cursor: at, suppressCompletions }
    return onBufferChanged({ payload, emit } as EventHandlerContext)
  }
  function press(key: string, options = {}) {
    const result = {}
    onKey({ key, buffer, cursor, result, ...options }, { emit } as HookHandlerContext)
    return result
  }
  return { change, press, footers, styles, view: () => footers.at(-1)?.completion }
}

it("paints scoped rows, legacy lines and accurate actions on buffer and arrow events", async () => {
  const { change, press, footers, view, styles } = editor()
  await change()
  expect(footers[0]?.source).toBe("intercom")
  expect(footers[0]?.lines.length).toBeGreaterThan(0)
  expect(styles[0]).toMatchObject({ source: "intercom" })
  expect(view()).toMatchObject({
    title: "Mentions",
    selected: 0,
    rows: [
      { id: alice.sid, label: "@Alice", hint: "online · aaa11111 · model · project" },
      { id: anna.sid, label: "@Anna", hint: "online · aaa22222 · model · project" },
    ],
    actions: [
      { key: "Enter", verb: "mention + send" },
      { key: "Esc", verb: "close" },
      { key: "Tab", verb: "complete" },
      { key: "↑↓", verb: "select" },
    ],
  })
  expect(view()?.maxRows).toBeGreaterThan(0)
  expect(press("ArrowDown")).toEqual({ halt: true })
  expect(footers.at(-1)?.source).toBe("intercom")
  expect(view()?.selected).toBe(1)
  expect(press("ArrowUp")).toEqual({ halt: true })
  expect(view()?.selected).toBe(0)
  await change("plain")
  expect(footers.at(-1)).toEqual(clear)
})

it.each(["Enter", "Tab"])("%s accepts the same session after reranking", async (key) => {
  const { change, press, footers, view } = editor()
  await change()
  press("ArrowDown")
  setPeers([alice, { ...anna, name: "Ada" }])
  await change()
  expect(view()?.selected).toBe(0)
  expect(view()?.rows[0]?.id).toBe(anna.sid)
  const tab = key === "Tab"
  expect(press(key)).toEqual({
    buffer: `first\nask @Ada${tab ? " " : ""}, please`,
    cursor: { row: 1, col: tab ? 9 : 8 },
    ...(tab ? { halt: true } : {}),
  })
  expect(footers.at(-1)).toEqual(clear)
  expect(getFsmState().kind).toBe("closed")
})

it("clamps focus after removal and keeps equal labels distinct", async () => {
  const { change, press, view } = editor()
  setPeers([alice, { ...anna, name: alice.name }])
  await change()
  expect(view()?.rows.map((row) => row.id)).toEqual([alice.sid, anna.sid])
  press("ArrowDown")
  setPeers([alice])
  await change()
  expect(view()?.selected).toBe(0)
  expect(press("Tab")).toMatchObject({ buffer: "first\nask @Alice , please" })
})

it("keeps empty results dismissible without claiming other keys", async () => {
  const { change, press, view, footers } = editor()
  await change("@zzz")
  expect(view()).toMatchObject({
    rows: [],
    selected: 0,
    empty: "No matches",
    actions: [{ key: "Esc", verb: "close" }],
  })
  for (const key of ["Enter", "Tab", "ArrowUp", "ArrowDown"]) {
    expect(press(key, { buffer: "@zzz", cursor: { row: 0, col: 4 } })).toEqual({})
  }
  expect(press("Escape")).toEqual({ halt: true })
  expect(footers.at(-1)).toEqual(clear)
  setPeers([])
  await change("@")
  expect(view()?.empty).toBe("No peers available")
})

it.each([0, 1])("uses code point columns around astral text on row %i", async (row) => {
  const { change, press, view } = editor()
  const prefix = `${row ? "first\n" : ""}${String.fromCodePoint(0x1f680)} `
  const text = `${prefix}@An, please`
  const at = { row, col: 5 }
  await change(text, false, at)
  expect(view()?.rows.map((item) => item.id)).toEqual([anna.sid])
  expect(press("Tab", { buffer: text, cursor: at })).toEqual({
    halt: true,
    buffer: `${prefix}@Anna , please`,
    cursor: { row, col: 8 },
  })
})

it("uses absolute code point offsets for style spans", async () => {
  const { change, styles } = editor()
  const symbol = String.fromCodePoint(0x1f680)
  await change(`${symbol} @An\n${symbol} @Al`)
  expect(styles[0]).toMatchObject({
    source: "intercom",
    spans: [
      { start: 2, end: 5 },
      { start: 8, end: 11 },
    ],
  })
})

it.each(["key", "buffer"])("retires mentions on rewind %s events", async (event) => {
  const { change, press, footers, styles } = editor()
  await change()
  if (event === "key") expect(press("Enter", { suppressCompletions: true })).toEqual({})
  else await change(buffer, true)
  expect(styles.at(-1)).toEqual({ source: "intercom", spans: [] })
  expect(getFsmState().kind).toBe("closed")
  expect(footers.at(-1)).toEqual(clear)
  await change(buffer, true)
  expect(press("Tab")).toEqual({})
  expect(footers).toHaveLength(2)
})

it("does not rewrite a stale token or an unrelated cursor location", async () => {
  const { change, press, footers } = editor()
  for (const edit of [{ buffer: "first\nask @B, please" }, { cursor: { row: 0, col: 0 } }]) {
    await change()
    expect(press("Tab", edit)).toEqual({})
    expect(footers.at(-1)).toEqual(clear)
  }
})
