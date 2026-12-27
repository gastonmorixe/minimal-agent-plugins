/**
 * `runtime.output_runaway`: the `output-runaway` tag line, then the turn note
 * of the one retry after a stream guard stopped output that repeats.
 */

import { describe, expect, test } from "bun:test"

import { pluginSideband } from "../tests/support/sideband.ts"

import { createTurnRecoveryProvider } from "./provider.ts"

const p = createTurnRecoveryProvider()
const sb = await pluginSideband()
const K = "runtime.output_runaway"

const LOOP = { where: "text", rule: "loop", limit: 8192, tool: "", field: "" }
const SPACE = { where: "text", rule: "space", limit: 4096, tool: "", field: "" }
const INPUT = { where: "tool_input", rule: "loop", limit: 32_768, tool: "Bash", field: "command" }

const LOOP_NOTE =
  "The harness stopped the previous response: it wrote the same short text again and again for 8192 characters in a row. Its tools did not run. Continue the task, and do not write text in a loop."
const SPACE_NOTE =
  "The harness stopped the previous response: it wrote only whitespace for 4096 characters in a row. Its tools did not run. Continue the task."
const INPUT_NOTE =
  "The harness stopped the previous response: `Bash.command` had the same short text again and again for 32768 characters in a row, which is the limit. Write the value again without the loop. If the loop is necessary, do not send all its text. Write the file with the `Write` tool, or make the text with a command."

const CASES = [
  ["text, loop", LOOP, LOOP_NOTE],
  ["thinking, loop", { ...LOOP, where: "thinking" }, LOOP_NOTE],
  ["text, space", SPACE, SPACE_NOTE],
  ["thinking, space", { ...SPACE, where: "thinking" }, SPACE_NOTE],
  ["tool_input", INPUT, INPUT_NOTE],
] as const

describe("runtime.output_runaway", () => {
  test("is an owned kind", () => {
    expect(p.kinds).toContain(K)
  })

  for (const [name, facts, note] of CASES) {
    test(`${name}: no sideband gives the turn note only`, () => {
      expect(p.text(K, facts)).toBe(note)
    })

    test(`${name}: with a sideband, the tag line, then the note`, () => {
      const out = p.text(K, facts, sb)
      // The codec renders the expected line, so this file holds no raw tag.
      expect(out).toBe(`${sb.render("output-runaway", { attrs: facts })}\n${note}`)
      const nodes = sb.find(out)
      expect(nodes).toHaveLength(1)
      const [node] = nodes
      expect(node?.kind).toBe("output-runaway")
      expect(node?.selfClosing).toBe(true)
      expect(node?.span.start).toBe(0)
      if (node === undefined) return
      // Typed read: each value is valid for the manifest declaration. The codec omits "".
      const shown = Object.fromEntries(Object.entries(facts).filter(([, v]) => v !== ""))
      expect(sb.attrs(node)).toEqual(shown)
    })
  }

  test("the tag has turn placement", () => {
    expect(sb.kindInfo("output-runaway")).toEqual({ direction: "to-model", placement: "turn" })
  })

  test("an empty field shows as `input`, and an empty tool as `tool`", () => {
    expect(p.text(K, { ...INPUT, field: "" })).toContain("`Bash.input`")
    expect(p.text(K, { ...INPUT, tool: "", field: "" })).toContain("`tool.input`")
  })

  test("a fact never puts a raw Cf character in the text", () => {
    const out = p.text(K, { ...INPUT, tool: "Ba\u200Bsh", field: "com\uFEFFmand" }, sb)
    expect(out).not.toMatch(/[\p{Cf}]/u)
    expect(out).toContain("`BaU+200Bsh.comU+FEFFmand`")
  })

  test("throws on a missing or bad fact", () => {
    for (const key of ["where", "rule", "limit", "tool", "field"]) {
      expect(() => p.text(K, { ...INPUT, [key]: undefined })).toThrow(key)
      expect(() => p.text(K, { ...INPUT, [key]: true })).toThrow(key)
    }
    expect(() => p.text(K, { ...LOOP, where: "refusal" })).toThrow(/unknown where/)
    expect(() => p.text(K, { ...LOOP, rule: "bytes" })).toThrow(/unknown rule/)
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      expect(() => p.text(K, { ...LOOP, limit })).toThrow(/limit/)
    }
  })
})
