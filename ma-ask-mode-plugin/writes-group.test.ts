/**
 * The shipped ASK mode on the real core mode manager: the group `@writes`
 * and its refusal text.
 *
 * @module ma-ask-mode-plugin/writes-group.test
 */

import { describe, expect, test } from "bun:test"

import { ModeManager } from "@minimal-agent/core/host-kit/modes"
import type { ManifestMode, ToolPermission } from "@minimal-agent/core/plugin-api/types/plugin"

import manifest from "./manifest.json" with { type: "json" }

const ASK = manifest.headless.modes[0] as unknown as ManifestMode
const group = (ASK.permissions as ToolPermission[]).find?.((r) => r.tool === "@writes")

describe("the shipped ASK mode", () => {
  const allowed = (tool: string, readOnly?: boolean) =>
    new ModeManager([ASK], "ask").isToolAllowed(tool, {}, readOnly).allowed

  test("refuses Edit, Write and each tool that declares readOnly: false", () => {
    expect([allowed("Edit"), allowed("Write"), allowed("NotesAdd", false)]).toEqual([
      false,
      false,
      false,
    ])
  })

  test("lets a read-only tool and a tool with no value run", () => {
    expect([allowed("NotesList", true), allowed("Bash"), allowed("Read")]).toEqual([
      true,
      true,
      true,
    ])
  })
})

describe("the refusal text of the group", () => {
  const hint = group?.refusalHint ?? ""

  test("says that the refusal is final and that no other tool may do it", () => {
    expect(hint).toContain("Do not get the same effect with Bash or another tool.")
    expect(hint).toContain("final")
    expect(hint).not.toContain("diff -u")
  })

  test("names no key, no CLI flag and no host: a mode is a policy", () => {
    expect(hint).not.toMatch(/\b(shift|ctrl|alt|cmd|tab|key|press|terminal|screen)\b/i)
    expect(hint).not.toMatch(/(^|\s)--?[a-z]/i)
  })
})
