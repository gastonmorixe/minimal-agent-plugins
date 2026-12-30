import { afterEach, expect, it } from "bun:test"

import type { UiSetupContext } from "@minimal-agent/core/plugin-api/types/plugin"
import { createStyleSlots } from "@minimal-agent/core/plugin-api/utils/style-slots"

import type { EventHandlerContext, HookHandlerContext } from "../lib/host-types.ts"
import { _resetForTests, setPeers } from "../lib/mention/state.ts"
import type { PeerCandidate } from "../lib/mention/types.ts"
import setup from "../ui/setup.ts"

import onBufferChanged from "./on_buffer_changed.ts"
import onKey from "./on_key.ts"

afterEach(_resetForTests)

it("uses the plain mention width before setup and reads the live width on each paint", async () => {
  setPeers(
    ["Alice", "Anna"].map<PeerCandidate>((name, pid) => ({
      name,
      sid: name,
      short: name,
      pid,
      model: "m",
      cwd: ".",
      liveness: { status: "online", phase: "active", pid, since: "", ageMs: 0 },
    })),
  )
  let lines: string[] = []
  function emit(channel: string, payload: { lines: string[] }): void {
    if (channel === "editor.footer.set") lines = payload.lines
  }
  const change = (text: string) =>
    onBufferChanged({ payload: { text }, emit } as EventHandlerContext)
  await change("@")
  expect(lines.at(-2)).toHaveLength(99)

  let columns = 51
  const tui: UiSetupContext["tui"] = {
    capability: "ui.terminal",
    paletteJson: "{}",
    kit: createStyleSlots(),
    get columns() {
      return columns
    },
  }
  try {
    setup({ tui, pluginId: "intercom", packageDir: "." })
    await change("@A")
    expect(lines.at(-2)).toHaveLength(50)
    columns = 76
    onKey({ key: "ArrowDown", buffer: "@A", result: {} }, { emit } as HookHandlerContext)
    expect(lines.at(-2)).toHaveLength(75)
  } finally {
    setup({} as UiSetupContext)
  }
  await change("@")
  expect(lines.at(-2)).toHaveLength(99)
})
