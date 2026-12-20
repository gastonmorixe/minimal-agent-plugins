/**
 * `runtime.tool_args_runaway` (astra-task, SPEC phase 2 and 5): the
 * `tool-args-runaway` tag line, then the turn note of the one retry.
 */

import { describe, expect, test } from "bun:test"

import { pluginSideband } from "../tests/support/sideband.ts"

import { createTurnRecoveryProvider } from "./provider.ts"

const p = createTurnRecoveryProvider()
const sb = await pluginSideband()
const K = "runtime.tool_args_runaway"
const NOTE =
  "The previous response wrote characters that do not show in `Task.id` many times, and the harness stopped it. Write the value again, with only the necessary characters."

describe("runtime.tool_args_runaway", () => {
  test("is an owned kind", () => {
    expect(p.kinds).toContain(K)
  })

  test("no sideband: the turn note only", () => {
    expect(p.text(K, { tool: "Task", field: "id", bytes: 4096 })).toBe(NOTE)
  })

  test("with a sideband: the tag line, then the note", () => {
    const out = p.text(K, { tool: "Task", field: "id", bytes: 4096 }, sb)
    // The codec renders the expected line, so this file holds no raw tag.
    const line = sb.render("tool-args-runaway", {
      attrs: { tool: "Task", field: "id", bytes: "4096" },
    })
    expect(out).toBe(`${line}\n${NOTE}`)
    const nodes = sb.find(out)
    expect(nodes).toHaveLength(1)
    const [node] = nodes
    expect(node?.kind).toBe("tool-args-runaway")
    expect(node?.selfClosing).toBe(true)
    expect(node?.span.start).toBe(0)
    expect(node?.attrs).toEqual({ tool: "Task", field: "id", bytes: "4096" })
  })

  test("an empty field shows as `input`", () => {
    expect(p.text(K, { tool: "Task", field: "", bytes: 1 })).toContain("`Task.input`")
    expect(p.text(K, { tool: "Task", bytes: 1 })).toContain("`Task.input`")
  })

  test("a fact never puts a raw Cf character in the text", () => {
    const out = p.text(K, { tool: "Ta\u200Bsk", field: "i\uFEFFd", bytes: 1 }, sb)
    expect(out).not.toMatch(/[\p{Cf}]/u)
    expect(out).toContain("TaU+200Bsk")
    expect(out).toContain("iU+FEFFd")
  })

  test("throws on a missing or bad fact", () => {
    expect(() => p.text(K, { field: "id", bytes: 1 })).toThrow()
    expect(() => p.text(K, { tool: "Task", field: "id" })).toThrow()
    expect(() => p.text(K, { tool: "Task", field: 3, bytes: 1 })).toThrow(/field/)
  })
})
