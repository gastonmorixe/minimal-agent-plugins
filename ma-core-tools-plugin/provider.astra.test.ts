/**
 * The 2 astra-task kinds of the core-tools synthetic provider:
 * `tool_output.input_repaired` and `tool_output.repeated_error`. They have
 * no old core text, so `parity.test.ts` has no fixture row. This file pins
 * their bytes.
 */

import { describe, expect, test } from "bun:test"

import { createCoreToolsSyntheticProvider } from "./synthetic-text.ts"

const p = createCoreToolsSyntheticProvider()

describe("tool_output.input_repaired", () => {
  test("names the field and the value that the harness used", () => {
    expect(p.text("tool_output.input_repaired", { field: "id", to: "1a" })).toBe(
      "Your `id` value had extra characters. The harness used `1a`. Write IDs exactly as the board shows them.",
    )
  })
  test("never echoes a raw Cf character", () => {
    const out = p.text("tool_output.input_repaired", { field: "i\u200Bd", to: "1a\uFEFF" })
    expect(out).not.toMatch(/\p{Cf}/u)
    expect(out).toContain("iU+200Bd")
    expect(out).toContain("1aU+FEFF")
  })
  test("throws on a missing fact", () => {
    expect(() => p.text("tool_output.input_repaired", { field: "id" })).toThrow(/to/)
  })
})

describe("tool_output.repeated_error", () => {
  test("names the tool and the count", () => {
    expect(p.text("tool_output.repeated_error", { tool: "Task", count: 2 })).toBe(
      "The same Task call failed 2 times with the same error. Do not send it again. Change the input or the approach.",
    )
  })
  test("throws on a count that is not a number", () => {
    expect(() => p.text("tool_output.repeated_error", { tool: "Task", count: "2" })).toThrow(
      /count/,
    )
  })
})
