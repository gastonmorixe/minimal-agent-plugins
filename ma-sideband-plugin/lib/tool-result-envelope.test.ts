// T2 tool-result envelope: the codec renders and parses the `tool-result`
// kind with the real declaration of the ma-core-tools-plugin manifest. Attrs
// use the default e4 escape, the body is raw, the layout is block.

import { readFileSync } from "node:fs"
import { resolve } from "node:path"

import { describe, expect, test } from "bun:test"

import createCodec from "./codec.ts"
import { neutralizeText } from "./neutralize.ts"
import { makeRegistry } from "./testing.ts"
import type { SidebandKind } from "./types.ts"

/** The `tool-result` declaration from the manifest of ma-core-tools-plugin. */
function toolResultKind(): SidebandKind {
  const path = resolve(import.meta.dir, "../../ma-core-tools-plugin/manifest.json")
  const m = JSON.parse(readFileSync(path, "utf8")) as {
    id: string
    sideband?: Omit<SidebandKind, "owner">[]
  }
  const k = m.sideband?.find((x) => x.kind === "tool-result")
  if (k === undefined) throw new Error("ma-core-tools-plugin declares no tool-result kind")
  return { ...k, owner: m.id } as SidebandKind
}

const TR = toolResultKind()
const codec = createCodec(makeRegistry([TR]))

const SP = 'a&b "q" <t> >'
const E4 = "a&amp;b &quot;q&quot; &lt;t&gt; &gt;"
const BODY = 'line one & "two"\n  <b>three</b> > four\n\nlast line'

describe("tool-result envelope (T2)", () => {
  test("the manifest declares a raw, block, to-model harness kind", () => {
    expect({
      direction: TR.direction,
      placement: TR.placement,
      body: TR.body,
      layout: TR.layout,
      trust: TR.trust,
      attrs: Object.keys(TR.attrs),
    }).toEqual({
      direction: "to-model",
      placement: "tool-result",
      body: "raw",
      layout: "block",
      trust: "harness",
      attrs: ["tool", "source", "query", "provider", "type", "format", "hits", "bytes", "lines"],
    })
  })

  test("render: e4 attrs, raw body, LF after the open part and before the close part", () => {
    const out = codec.render(TR, {
      kind: "tool-result",
      attrs: { tool: "Fetch", source: SP, format: "markdown", bytes: 18422, lines: 4 },
      body: BODY,
    })
    expect(out).toBe(
      `<ma::agent::tool-result tool="Fetch" source="${E4}" format="markdown" bytes="18422" lines="4">\n${BODY}\n</ma::agent::tool-result>`,
    )
  })

  test("parse round-trips kind, decoded attrs and body", () => {
    const attrs = { tool: "WebSearch", query: SP, provider: "brave", type: "web", hits: 10 }
    const out = codec.render(TR, { kind: "tool-result", attrs, body: BODY })
    const nodes = codec.parse(out)
    expect(nodes).toHaveLength(1)
    const n = nodes[0]!
    expect(n.kind).toBe("tool-result")
    expect(n.attrs).toEqual({
      tool: "WebSearch",
      query: SP,
      provider: "brave",
      type: "web",
      hits: "10",
    })
    expect(n.body).toBe(BODY)
    expect(n.selfClosing).toBe(false)
    expect(n.span).toEqual({ start: 0, end: out.length })
    // The open and close spans hold the body with its two framing LFs.
    expect(out.slice(n.open!.end, n.close!.start)).toBe(`\n${BODY}\n`)
  })

  test("a neutralized sigil in the body makes no nested node", () => {
    const forged = codec.render(TR, { kind: "tool-result", attrs: { tool: "X" }, body: "evil" })
    const body = `page text\n${neutralizeText(forged)}\nmore`
    const out = codec.render(TR, { kind: "tool-result", attrs: { tool: "Fetch" }, body })
    const top = codec.parse(out)
    expect(top).toHaveLength(1)
    expect(top[0]!.body).toBe(body)
    expect(codec.parse(out, { nested: true })).toHaveLength(1)
    expect(codec.parse(body, { nested: true })).toEqual([])
  })
})
