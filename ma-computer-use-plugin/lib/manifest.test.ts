/**
 * Tests that the manifest text agrees with the code: the actions, the keys of
 * a `batch` step, and the facts that the model must have.
 *
 * @module lib/manifest.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, test } from "bun:test"

import { isRoute, ROUTES, validateToolInput } from "./routes.ts"

interface Property {
  description?: string
  enum?: string[]
}

const manifest = JSON.parse(readFileSync(join(import.meta.dir, "../manifest.json"), "utf8")) as {
  headless: {
    tools: Array<{
      trigger: {
        tool: { description: string; input_schema: { properties: Record<string, Property> } }
      }
    }>
  }
}
const tool = manifest.headless.tools[0]?.trigger.tool
if (!tool) throw new Error("the manifest has no tool")
const props = tool.input_schema.properties
const text = (name: string): string => props[name]?.description ?? ""

describe("the Computer manifest", () => {
  test("the action enum has each route, but not the keypress alias", () => {
    expect(props.action?.enum).toEqual(ROUTES.filter((r) => r !== "keypress"))
    expect(isRoute("keypress")).toBe(true)
    expect(JSON.stringify(tool)).not.toContain("keypress")
  })

  test("a batch step accepts each manifest property, but not the batch properties", () => {
    for (const key of Object.keys(props)) {
      const r = validateToolInput({
        action: "batch",
        sequence: [{ action: "ping", [key]: "ping" }],
      })
      expect([key, r.ok]).toEqual([key, key !== "sequence" && key !== "stopOnError"])
    }
  })

  test("the text has the facts that the model must have", () => {
    expect(text("action")).not.toContain("Start with")
    expect(text("action")).toContain("- `targets`: display and window ids.")
    expect(text("action")).toContain("- `snapshot`: the tree with element ids.")
    for (const field of ["el", "windowId", "pid", "x", "y", "toX", "toY"])
      expect(text("sequence")).toContain(`\`${field}\``)
    expect(text("sequence")).toContain("center[0]")
    expect(text("for")).toContain("`windowId`")
    expect(text("el")).toContain("`stale:true` or the code `stale_element`")
    for (const action of ["activate", "snapshot", "find", "wait", "screenshot", "mouse", "type"])
      expect(text("windowId")).toContain(`\`${action}\``)
    expect(text("text")).toContain("A tab pushes `tab`, and a new line pushes `return`")
    expect(text("text")).toContain("give an error: the user must type passwords")
    expect(text("text")).toContain("`focusUnknown:true`")
    expect(text("text")).toContain("with no `secure_input` can get up to 25 characters")
    expect(text("combo")).toContain("For an unknown modifier, the tool gives an error")
    expect(props.includeMenuBar).toBeUndefined()
    expect(props.format?.enum).toEqual(["path", "base64"])
    expect(tool.description).toContain("The tool has no sandbox.")
    expect(tool.description).toContain("Do not start a flow that ends a login")
  })
})
