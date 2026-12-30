import { describe, expect, it } from "bun:test"

import { getState, setState } from "../lib/state.ts"

import onExpanded from "./on_expanded.ts"

describe("history.edit.expanded", () => {
  it("accepts a legacy acknowledgement only for a successful matching expansion", () => {
    setState({
      kind: "committing",
      phase: "accepted",
      token: 9,
      draft: "d",
      target: { userId: "u", text: "old" },
      ordinal: 1,
      total: 1,
      backupSid: "b",
      replacement: "new",
    })
    const calls: Array<[string, unknown]> = []
    const emit = (channel: string, payload?: unknown) => {
      calls.push([channel, payload])
    }
    onExpanded({ emit })
    onExpanded({ emit, payload: { prompt: "other" } })
    expect(calls).toEqual([])
    onExpanded({ emit, payload: { prompt: "new" } })
    expect(calls).toEqual([
      ["editor.picker.clear", { owner: "history-edit" }],
      ["editor.overlay.close", { owner: "history-edit" }],
      ["editor.prompt.clear", { owner: "history-edit" }],
      ["editor.footer.set", { owner: "history-edit", source: "history-edit", lines: [] }],
    ])
    expect(getState()).toEqual({ kind: "closed" })
  })
})
