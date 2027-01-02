import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import type { CommandInfo } from "../lib/host-types.ts"

import { commandItems, REWIND_UX_DEFAULT } from "./actions.ts"

const SAMPLE: CommandInfo[] = [
  { name: "config", summary: "Edit settings", argHint: "[get <id>]", pluginId: "config" },
  { name: "loop", summary: "Run on repeat", pluginId: "schedule" },
]

describe("commandItems", () => {
  it("maps each registered command to an 'act' item", () => {
    const items = commandItems(SAMPLE)
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      slug: "config",
      description: "Edit settings",
      category: "act",
    })
    expect(items[1]).toMatchObject({ slug: "loop", description: "Run on repeat", category: "act" })
  })

  it("carries actionId + pluginId + argHint in the payload", () => {
    const [config] = commandItems(SAMPLE)
    expect(config!.payload).toMatchObject({
      actionId: "config",
      kind: "command",
      pluginId: "config",
      argHint: "[get <id>]",
    })
  })

  it("omits argHint from payload when absent", () => {
    const [, loop] = commandItems(SAMPLE)
    expect((loop!.payload as Record<string, unknown>).argHint).toBeUndefined()
  })

  it("returns an empty list for no commands", () => {
    expect(commandItems([])).toEqual([])
  })

  it("preserves the host's command order (host already sorts)", () => {
    const items = commandItems(SAMPLE)
    expect(items.map((i) => i.slug)).toEqual(["config", "loop"])
  })
})

describe("the old name of /rewind", () => {
  const command = (name: string): CommandInfo => ({ name, summary: name, pluginId: "history-edit" })
  const slugs = (names: string[], wish?: string) =>
    commandItems(names.map(command), { MINIMAL_AGENT_REWIND_UX: wish }).map((item) => item.slug)

  it("is not in the menu when the new rewind is on", () => {
    expect(slugs(["history-edit", "rewind", "undo"], "1")).toEqual(["rewind", "undo"])
  })

  it("stays in the menu when the new rewind is off", () => {
    expect(slugs(["history-edit", "rewind", "undo"], "0")).toEqual([
      "history-edit",
      "rewind",
      "undo",
    ])
  })

  it("stays when there is no /rewind to take its place", () => {
    expect(slugs(["history-edit"], "1")).toEqual(["history-edit"])
  })

  it("has the same default as the rewind plugin", () => {
    const flag = join(import.meta.dir, "../../ma-history-edit-plugin/lib/flag.ts")
    const value = /REWIND_UX_DEFAULT: boolean = (true|false)/.exec(readFileSync(flag, "utf8"))?.[1]
    expect(value).toBe(String(REWIND_UX_DEFAULT))
  })
})
