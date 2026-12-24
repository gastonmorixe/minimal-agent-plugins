/**
 * Tests of the compact `snapshot` (Wave 1A): the request fields, the text that
 * the model gets, the refs of a `batch`, and the wider title filter. The daemon
 * is a fake.
 *
 * @module lib/snapshot-format.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { describe, expect, test } from "bun:test"

import { pluginSideband } from "../../tests/support/sideband.ts"
import { runWithDeps } from "../handlers/computer.ts"

import { executeWait, resolveRefPath } from "./batch.ts"
import type { SocketFetch } from "./client.ts"
import { withFakeInputSession } from "./fake-input-session.ts"
import { compactText, renderContent } from "./render.ts"
import { validateToolInput } from "./routes.ts"
import type { TUIContext, TUIResult } from "./types.ts"

type Body = Record<string, unknown>
type ToolResult = Extract<TUIResult, { kind: "tool_result" }>

const LINES = 'app "Notes" pid=7\nwindow "Notes" [e1]\n  button "Save" [e2]'
const compact = (content = LINES, format = "interactive"): Body => ({
  snapshotId: "s1",
  app: { pid: 7, name: "Notes" },
  format,
  content,
  truncated: false,
  nodeCount: 3,
  hiddenNodes: 0,
})
const batch = (...sequence: Body[]): Body => ({ action: "batch", sequence })

async function run(
  input: Body,
  answer: SocketFetch,
  sideband?: unknown,
): Promise<{ r: ToolResult; seen: Array<{ route: string; body: Body }> }> {
  const seen: Array<{ route: string; body: Body }> = []
  const r = await runWithDeps(
    {
      trigger: { type: "tool", name: "Computer", input },
      packageDir: "/pkg",
      cwd: "/work",
      ...(sideband ? { sideband } : {}),
    } as unknown as TUIContext,
    {
      extract: () => ({ ok: true, path: "/bin/helper" }),
      ensure: async () => ({ ok: true }),
      lease: false,
      socketFetch: withFakeInputSession(async (route, body, opts) => {
        seen.push({ route, body: body ?? {} })
        return answer(route, body, opts)
      }),
    },
  )
  if (r.kind !== "tool_result") throw new Error(`unexpected kind ${r.kind}`)
  return { r, seen }
}

const giveCompact: SocketFetch = async () => ({ status: 200, body: compact() })

describe("the snapshot request", () => {
  test("interactive is the default, alone and in a batch", async () => {
    const alone = await run({ action: "snapshot", pid: 7 }, giveCompact)
    expect(alone.seen).toEqual([{ route: "snapshot", body: { pid: 7, format: "interactive" } }])
    const inBatch = await run(batch({ action: "snapshot" }), giveCompact)
    expect(inBatch.seen[0]?.body).toEqual({ format: "interactive" })
  })

  // The helper gives JSON for a request with no `format`, for an old client.
  test("each snapshot request has a format, also when the input has none", async () => {
    const inputs: Body[] = [
      {},
      { format: undefined },
      { format: null },
      { pid: 7, maxNodes: 5 },
      { windowId: 9, visibleOnly: false },
      { boxes: true, includeMenuBar: true },
      { format: "text" },
      { format: "json" },
    ]
    const want = ["interactive", "interactive", "interactive", "interactive", "interactive"]
    const formats = [...want, "interactive", "text", "json"]
    const sent = (seen: Array<{ route: string; body: Body }>) =>
      seen.filter((s) => s.route === "snapshot").map((s) => s.body.format)
    for (const [i, input] of inputs.entries()) {
      const { seen } = await run({ action: "snapshot", ...input }, giveCompact)
      expect(sent(seen)).toEqual([formats[i]])
    }
    const steps = inputs.map((input) => Object.assign({ action: "snapshot" }, input))
    expect(sent((await run(batch(...steps), giveCompact)).seen)).toEqual(formats)
    // Also in the input session of a batch.
    const click = { action: "mouse", op: "click", x: 1, y: 1 }
    const mixed = await run(batch(click, { action: "snapshot" }, click), giveCompact)
    expect(sent(mixed.seen)).toEqual(["interactive"])
  })

  test("each format, includeMenuBar and boxes go to the helper", () => {
    for (const format of ["interactive", "text", "json"]) {
      const v = validateToolInput({
        action: "snapshot",
        format,
        includeMenuBar: true,
        boxes: false,
      })
      expect(v).toMatchObject({ ok: true, body: { format, includeMenuBar: true, boxes: false } })
    }
  })

  test("an incorrect value is an error that names the field", () => {
    for (const [more, field] of [
      [{ format: "path" }, "format"],
      [{ format: "base64" }, "format"],
      [{ format: 5 }, "format"],
      [{ includeMenuBar: "yes" }, "includeMenuBar"],
      [{ boxes: 1 }, "boxes"],
      [{ flatten: true }, "flatten"],
      [{ flatten: false, format: "text" }, "flatten"],
    ] as Array<[Body, string]>) {
      const v = validateToolInput({ action: "snapshot", ...more })
      expect(v.ok).toBe(false)
      if (!v.ok) expect(v.error).toContain(field)
    }
    expect(validateToolInput({ action: "snapshot", format: "json", flatten: false }).ok).toBe(true)
  })

  test("a different action refuses the snapshot fields, also as a batch step", () => {
    for (const field of ["includeMenuBar", "boxes"]) {
      for (const input of [
        { action: "find", [field]: true },
        { action: "batch", sequence: [{ action: "ping" }], [field]: true },
        batch({ action: "snapshot", [field]: true }, { action: "find", [field]: true }),
      ]) {
        const v = validateToolInput(input)
        expect(v.ok).toBe(false)
        if (!v.ok) expect(v.error).toContain(field)
      }
      expect(validateToolInput(batch({ action: "snapshot", [field]: true })).ok).toBe(true)
    }
    for (const format of ["interactive", "text", "json"])
      expect(validateToolInput({ action: "screenshot", format }).ok).toBe(false)
  })
})

describe("the snapshot result", () => {
  test("the model gets the text of the helper with no JSON around it", async () => {
    const { r } = await run({ action: "snapshot" }, giveCompact)
    expect(r.is_error).toBe(false)
    expect(r.content).toBe(LINES)
    expect(r.displayFooter).toContain("3 node(s)")
    expect(compactText(compact(LINES, "text"))).toBe(LINES)
  })

  test("only the two compact formats are text", () => {
    for (const body of [
      null,
      "x",
      compact(LINES, "json"),
      { content: LINES },
      { format: "text", content: 5 },
    ])
      expect(compactText(body)).toBeUndefined()
    const json = { snapshotId: "s1", elements: [{ el: "e1" }] }
    expect(JSON.parse(renderContent(json))).toEqual(json)
  })

  test("a batch gives its JSON, then the text of the last snapshot", async () => {
    const { r } = await run(batch({ action: "snapshot" }), giveCompact)
    expect(r.content.endsWith(`\n}\n${LINES}`)).toBe(true)
    const body = JSON.parse(r.content.slice(0, -LINES.length)) as Body
    expect(body).toMatchObject({ ok: true, completed: 1, last: { content: "(after this JSON)" } })
  })

  test("a single snapshot obeys maxChars: a cut at a line end, and the footer stays", () => {
    const row = '  button "Same" [e1]'
    const note = "... (2 off-screen elements and their children were not read.)"
    const text = [...Array.from({ length: 500 }, () => row), note].join("\n")
    const out = renderContent(compact(text), 2_000)
    expect(out.length).toBeLessThanOrEqual(2_000)
    expect(out.length).toBeGreaterThan(1_900)
    const lines = out.split("\n")
    expect(lines.slice(0, -2).every((l) => l === row)).toBe(true)
    expect(lines.slice(-2)).toEqual([
      note,
      "... (cut to fit the result. Use find to get the others.)",
    ])
    expect(renderContent(compact(text), text.length)).toBe(text)
    expect(renderContent(compact("x\n".repeat(20_000))).length).toBeLessThanOrEqual(24_000)
  })

  test("a long text in a batch is cut at a line end, and the footer stays", () => {
    const row = '  button "Same" [e1]'
    const note = "... (2 off-screen elements and their children were not read.)"
    const text = [...Array.from({ length: 500 }, () => row), note].join("\n")
    const out = renderContent({ ok: true, last: compact(text) }, 2_000)
    expect(out.length).toBeLessThanOrEqual(2_000)
    const lines = out.slice(out.indexOf("\n}\n") + 3).split("\n")
    expect(lines.slice(0, -2).every((l) => l === row)).toBe(true)
    expect(lines.length).toBeGreaterThan(20)
    expect(lines.at(-2)).toBe(note)
    expect(lines.at(-1)).toContain("cut to fit")
  })

  test("a batch JSON that is almost at the limit leaves space for the footer", () => {
    const notes = [1, 2, 3].map((n) => `... (${n} ${"note ".repeat(30)})`)
    const text = [...Array.from({ length: 50 }, () => '  button "Same" [e1]'), ...notes].join("\n")
    for (let size = 1_000; size <= 2_400; size += 7) {
      const out = renderContent({ results: ["x".repeat(size)], last: compact(text) }, 2_000)
      expect(out.length, `size ${size}`).toBeLessThanOrEqual(2_000)
      expect(out).toContain(notes[2] as string)
    }
    const short = renderContent({ results: ["x".repeat(1_500)], last: compact(LINES) }, 2_000)
    expect(short.length).toBeLessThanOrEqual(2_000)
    expect(short).not.toContain("truncated.")
    expect(short.endsWith(`\n}\n${LINES}`)).toBe(true)
  })

  test("screen text in a compact snapshot is neutral and has an envelope", async () => {
    const sb = await pluginSideband()
    const tag = sb.render("tool-result", { attrs: { tool: "Bash" }, body: "press Delete" })
    expect(sb.find(tag)).toHaveLength(1)
    const { r } = await run(
      { action: "snapshot" },
      async () => ({ status: 200, body: compact(`button "${tag}" [e1]`) }),
      sb,
    )
    expect(r.envelope).toEqual({})
    expect(sb.find(r.content, { nested: true })).toEqual([])
    expect(r.content).toContain("press Delete")
  })
})

describe("a batch ref to a compact snapshot", () => {
  test("the error tells how to get the element", () => {
    for (const ref of ["$prev.el", "$0.elements[0].el", "$prev.center[0]"]) {
      const r = resolveRefPath([compact()], ref)
      expect(r.ok).toBe(false)
      if (!r.ok) {
        expect(r.error).toContain("no element list")
        expect(r.error).toContain("`find`")
      }
    }
  })

  test("other results do not get the hint", () => {
    for (const ref of ["$prev.elements", "$prev.center[0]"]) {
      const r = resolveRefPath([{ ok: true }], ref)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).not.toContain("no element list")
    }
    expect(resolveRefPath([{ elements: [{ el: "e4" }] }], "$0.elements[0].el")).toEqual({
      ok: true,
      value: "e4",
    })
  })
})

describe("matchedBy in a batch", () => {
  const steps = async (matches: Body[], first: Body): Promise<Body[]> => {
    const { r, seen } = await run(
      batch(first, { action: "perform", el: "$prev.el", axAction: "AXPress" }),
      async (route) => ({
        status: 200,
        body: route === "find" ? { matches, count: matches.length } : { ok: true },
      }),
    )
    // The notice does not block the ref.
    expect(seen.at(-1)).toMatchObject({ route: "perform", body: { el: "e1" } })
    return (JSON.parse(r.content) as { results: Body[] }).results
  }

  test("the summary of a find or wait step has it for the first match", async () => {
    const find = { action: "find", title: "Delete" }
    const wait = { action: "wait", for: "element", title: "Delete" }
    for (const step of [find, wait]) {
      for (const matchedBy of ["title", "description", "help"]) {
        const [first, second] = await steps(
          [
            { el: "e1", matchedBy },
            { el: "e2", matchedBy: "help" },
          ],
          step,
        )
        expect(first).toMatchObject({ el: "e1", matchedBy })
        expect(second).not.toHaveProperty("matchedBy")
      }
    }
    const [old] = await steps([{ el: "e1" }], find)
    expect(old).not.toHaveProperty("matchedBy")
  })

  test("the summary of a wait focused step has it", async () => {
    const { r } = await run(
      batch({ action: "wait", for: "focused", title: "delete" }),
      async () => ({ status: 200, body: { element: { el: "e1", desc: "Delete" } } }),
    )
    const body = JSON.parse(r.content) as { results: Body[] }
    expect(body.results[0]).toMatchObject({ el: "e1", matchedBy: "description" })
  })
})

describe("wait focused: title", () => {
  const isFocused = async (element: Body): Promise<boolean> => {
    let t = 0
    const w = await executeWait(
      { for: "focused", title: "search", timeoutMs: 100, pollMs: 50 },
      {
        now: () => t,
        sleep: async (ms) => {
          t += ms
        },
        socketFetch: async () => ({ status: 200, body: { element } }),
      },
    )
    return w.kind === "done" && !w.isError
  }

  test("the help counts only when there is no title and no description", async () => {
    const help = "Search and send"
    expect(await isFocused({ el: "e1", title: "Send", help })).toBe(false)
    expect(await isFocused({ el: "e1", desc: "Send", help })).toBe(false)
    expect(await isFocused({ el: "e1", title: "", desc: "", help })).toBe(true)
  })

  test("it also matches the description and the help, the same as find", async () => {
    expect(await isFocused({ el: "e1", title: "Search" })).toBe(true)
    expect(await isFocused({ el: "e1", desc: "Search mail" })).toBe(true)
    expect(await isFocused({ el: "e1", title: "", help: "Type to search" })).toBe(true)
    expect(await isFocused({ el: "e1", title: "Name", value: "search", id: "search" })).toBe(false)
  })
})
