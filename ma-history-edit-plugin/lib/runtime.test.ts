import { describe, expect, it } from "bun:test"

import {
  clearRewind,
  close,
  openPicker,
  paintCommitting,
  paintEditing,
  paintReview,
} from "./runtime.ts"
import { getState, setState } from "./state.ts"

function recorder(): {
  emit: (channel: string, payload?: unknown) => void
  calls: Array<[string, unknown]>
} {
  const calls: Array<[string, unknown]> = []
  return { calls, emit: (channel, payload) => calls.push([channel, payload]) }
}

describe("history-edit runtime", () => {
  it("opens a host-owned picker with stable row ids", () => {
    const r = recorder()
    openPicker(r.emit, "draft", [
      { userId: "u1", text: "older" },
      { userId: "u2", text: "newer" },
    ])
    expect(getState()).toMatchObject({ kind: "picking", draft: "draft", selected: 0 })
    expect(r.calls).toEqual([
      ["editor.overlay.open", { owner: "history-edit" }],
      [
        "editor.picker.set",
        expect.objectContaining({ owner: "history-edit", selected: 0, rows: expect.any(Array) }),
      ],
    ])
  })

  it("releases overlay then stages the selected prompt in the shared buffer", () => {
    const r = recorder()
    paintEditing(r.emit, "saved draft", { userId: "u1", text: "old prompt" }, 2, 4, "backup-01")
    expect(getState()).toMatchObject({
      kind: "editing",
      draft: "saved draft",
      target: { userId: "u1" },
    })
    expect(r.calls.map(([channel]) => channel)).toEqual([
      "editor.prompt.set",
      "editor.picker.clear",
      "editor.overlay.close",
      "editor.footer.set",
      "editor.buffer.set",
    ])
  })

  it("shows only available keys and keeps the prompt ordinal on one line", () => {
    const r = recorder()
    const row = { userId: "u3", text: "first\nsecond\tpart" }
    openPicker(r.emit, "", [row])
    expect(r.calls.at(-1)?.[1]).toMatchObject({
      title: "Rewind",
      rows: [{ id: "u3", label: "1 · first second part" }],
      actions: [
        { key: "Enter", verb: "edit" },
        { key: "Esc", verb: "cancel" },
        { key: "↑↓", verb: "select" },
      ],
    })
    expect(JSON.stringify(r.calls)).not.toContain("PgUp")
    expect(row.text).toBe("first\nsecond\tpart")
  })

  it("shows the same consequences before selecting the explicit send action", () => {
    const r = recorder()
    const review = {
      kind: "review" as const,
      target: { userId: "u3", text: "original" },
      ordinal: 3,
      total: 5,
      backupSid: "copy",
      draft: "draft",
      replacement: "send\nthis",
    }
    for (const selected of [0, 1] as const) {
      paintReview(r.emit, { ...review, selected })
      expect(r.calls.at(-1)?.[1]).toMatchObject({
        owner: "history-edit",
        selected,
        title: "Rewind prompt 3 of 5?",
        rows: [
          { id: "back", label: "Back to edit" },
          { id: "send", label: "Rewind and send", hint: "send this", confirm: true },
        ],
        footer: "Drops later chat and queue. Files stay.",
      })
    }
    expect(r.calls[0]?.[0]).toBe("editor.overlay.open")
    expect(r.calls.some(([channel]) => channel === "command.run")).toBe(false)
  })

  it("keeps the pending modal until cleanup and never resets the acknowledged buffer", () => {
    const r = recorder()
    paintCommitting(r.emit)
    expect(r.calls.at(-1)?.[1]).toMatchObject({
      rows: [{ id: "pending", label: "Rewinding..." }],
      actions: [],
    })
    expect(r.calls.some(([channel]) => channel === "editor.overlay.close")).toBe(false)
    clearRewind(r.emit)
    expect(r.calls.slice(-4).map(([channel]) => channel)).toEqual([
      "editor.picker.clear",
      "editor.overlay.close",
      "editor.prompt.clear",
      "editor.footer.set",
    ])
    expect(r.calls.some(([channel]) => channel === "editor.buffer.set")).toBe(false)
  })

  it("keeps review and cancel on separate lines before the optional prompt number", () => {
    const r = recorder()
    paintEditing(r.emit, "", { userId: "u3", text: "original" }, 3, 5, "copy")
    expect(r.calls[0]?.[1]).toMatchObject({
      prompt: "↶ REWIND ❯ ",
      suppressCompletions: true,
    })
    expect(r.calls[3]).toEqual([
      "editor.footer.set",
      {
        owner: "history-edit",
        source: "history-edit",
        lines: ["Enter review", "Esc cancel", "Prompt 3 of 5"],
      },
    ])
  })

  it("Escape restores an empty draft instead of leaving the replacement", () => {
    const r = recorder()
    close(r.emit, "")
    expect(r.calls.at(-1)).toEqual(["editor.buffer.set", { text: "" }])
  })

  it("Escape cancellation restores the original draft", () => {
    const r = recorder()
    setState({
      kind: "editing",
      draft: "before",
      target: { userId: "u1", text: "edited" },
      ordinal: 1,
      total: 1,
      backupSid: "b",
    })
    close(r.emit, "before")
    expect(getState()).toEqual({ kind: "closed" })
    expect(r.calls).toContainEqual(["editor.buffer.set", { text: "before" }])
  })
})
