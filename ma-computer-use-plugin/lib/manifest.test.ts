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

import {
  isRoute,
  ROUTES,
  SCREENSHOT_FORMATS,
  SNAPSHOT_FORMATS,
  validateToolInput,
} from "./routes.ts"
import { MAX_PATH_STROKES, PATH_ONLY_FIELDS } from "./strokes.ts"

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
      // Only a `snapshot` step accepts these two.
      const step = key === "includeMenuBar" || key === "boxes" ? "snapshot" : "ping"
      const r = validateToolInput({
        action: "batch",
        sequence: [{ action: step, [key]: "ping" }],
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
    expect(props.format?.enum).toEqual([...SNAPSHOT_FORMATS, ...SCREENSHOT_FORMATS])
    for (const name of ["format", "includeMenuBar", "boxes", "flatten"])
      expect(text(name)).toContain("`snapshot`")
    expect(text("format")).toContain("`interactive` (default)")
    expect(text("flatten")).toContain("`json`")
    expect(text("el")).toContain("`[e7]`")
    expect(text("el")).toContain("`boxes`")
    expect(text("title")).toContain("description or help")
    expect(text("title")).toContain("`matchedBy`")
    expect(text("title")).toContain("A `batch` that uses the result must also give `role`.")
    expect(text("format")).toContain("messages (`text=`)")
    expect(text("format")).toContain("Read a message before you push its buttons.")
    expect(text("timeoutMs")).toContain("Less than 30000 can stop after 5 s with no change.")
    expect(text("action")).toContain("It gives `pid` and usually `windowId`.")
    expect(text("windowId")).toContain("For `open`, `ok:true` can have `front:false`")
    expect(text("url")).toContain('`page:"new"` shows only a UI change')
    // A drawing: the free canvas, the pen, the full scene in large calls, then a look.
    expect(tool.description).toContain("To draw, obey the steps in `op`.")
    expect(text("op")).toContain(
      "Then make a `screenshot`, and find the free canvas between each toolbar and panel",
    )
    expect(text("op")).toContain("1. Push the key of the pen")
    expect(text("op")).toContain("one object in each `path`, with 10 to 30 lines")
    expect(text("op")).toContain("Do not open a color menu or a panel")
    expect(text("op")).toContain(
      "Examine a `screenshot` after each `path`, then draw the next object.",
    )
    expect(props.op?.enum).toContain("path")
    expect(text("strokes")).toContain(`1 to ${MAX_PATH_STROKES} lines`)
    expect(text("strokes")).toContain("`completed`")
    for (const name of PATH_ONLY_FIELDS) expect(text(name)).toContain("For `path`")
    // Facts that a shorter text must not lose.
    expect(text("action")).toContain("`yielded_to_human`")
    expect(text("sequence")).toContain("`yielded_to_human`")
    expect(text("op")).toContain("`down` only in a `batch`")
    expect(text("text")).toContain("`[redacted]`")
    expect(text("text")).toContain("the user must type passwords")
    expect(text("text")).toContain("`text_too_long_for_time`")
    expect(text("pane")).toContain("The `input` permission is necessary")
    expect(tool.description).toContain("The tool has no sandbox.")
    expect(tool.description).toContain("Do not start a flow that ends a login")
  })
})
