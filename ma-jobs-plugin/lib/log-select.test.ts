import { describe, expect, test } from "bun:test"

import { clipMarker } from "./log.ts"
import {
  fitMiddle,
  readSelected,
  renderLines,
  selectLines,
  splitLines,
  streamBytes,
  textSince,
} from "./log-select.ts"

describe("selectLines", () => {
  const text = "a\nb\nc\nd\ne\n"

  test("splitLines drops the empty last line", () => {
    expect(splitLines("")).toEqual([])
    expect(splitLines("a\n")).toEqual(["a"])
    expect(splitLines("a\n\n")).toEqual(["a", ""])
  })

  test("default is the end, tail and head and range are exact", () => {
    expect(selectLines(text, { maxBytes: 100 }).lines).toEqual(["a", "b", "c", "d", "e"])
    expect(selectLines(text, { maxBytes: 4 }).lines).toEqual(["d", "e"])
    expect(selectLines(text, { tail: 2, maxBytes: 100 })).toMatchObject({
      lines: ["d", "e"],
      firstLine: 4,
    })
    expect(selectLines(text, { head: 2, maxBytes: 100 }).lines).toEqual(["a", "b"])
    expect(selectLines(text, { offset: 1, limit: 2, maxBytes: 100 }).lines).toEqual(["b", "c"])
    expect(selectLines(text, { offset: 9, maxBytes: 100 }).lines).toEqual([])
  })

  test("grep runs before tail", () => {
    const r = selectLines("x1\ny\nx2\ny\nx3\n", { grep: /x/, tail: 2, maxBytes: 100 })
    expect(r.lines).toEqual(["x2", "x3"])
    expect(r.matched).toBe(3)
    expect(r.firstLine).toBeUndefined()
  })

  test("the byte budget cuts a single long line", () => {
    const r = selectLines(`${"z".repeat(100)}\n`, { maxBytes: 11 })
    expect(r.lines).toEqual(["z".repeat(10)])
    expect(r.clippedByBytes).toBe(true)
  })

  test("a global grep regex does not skip lines", () => {
    expect(selectLines("a\na\na\n", { grep: /a/g, maxBytes: 100 }).lines).toHaveLength(3)
  })
})

describe("clip markers and cursors", () => {
  const marker = clipMarker(900).replace(/^\n/, "")

  test("renderLines turns a marker into plain text with no codec", () => {
    expect(renderLines(["a", marker.trim(), "b"])).toBe("a\n(900 bytes clipped)\nb")
  })

  test("streamBytes counts the clipped bytes, textSince starts at the right place", () => {
    const text = `0123456789\n${marker}tail line\n`
    expect(streamBytes(text)).toBe(11 + 900 + 10)
    expect(textSince(text, 0)).toBe(text)
    expect(textSince(text, 5)).toBe(`56789\n${marker}tail line\n`)
    expect(textSince(text, 500)).toBe(`${marker}tail line\n`)
    expect(textSince(text, 11 + 900 + 5)).toBe("line\n")
    expect(textSince(text, 10_000)).toBe("")
  })

  test("readSelected and fitMiddle", () => {
    expect(readSelected("a\nb\nc\n", { tail: 1, maxBytes: 100 })).toBe("c")
    expect(fitMiddle("short", 100)).toBe("short")
    const cut = fitMiddle(`A${"m".repeat(5_000)}Z`, 400)
    expect(cut.startsWith("A")).toBe(true)
    expect(cut.endsWith("Z")).toBe(true)
    expect(cut).toMatch(/\(\d+ bytes clipped\)/)
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(400)
  })
})
