import { expect, test } from "bun:test"

import {
  closePanel,
  openPanel,
  paintHint,
  paintPanel,
  runLine,
  setEditorText,
  setEscHint,
} from "./paint.ts"
import type { RewindPanelView } from "./panel-types.ts"

const owner = "history-edit"

test("each emit has the payload of contract 2.1", () => {
  const sent: [string, unknown][] = []
  const emit = (channel: string, payload?: unknown) => sent.push([channel, payload])
  const panel: RewindPanelView = {
    title: { text: "Rewind", tone: "normal" },
    strip: [],
    keyRow: { pairs: [] },
  }
  openPanel(emit, "panel")
  openPanel(emit, "none")
  closePanel(emit, "keep")
  paintPanel(emit, panel)
  setEditorText(emit, "text")
  runLine(emit, "/history-edit commit 1")
  paintHint(emit, "Nothing to undo.")
  paintHint(emit, "")
  setEscHint(emit, "Esc again to rewind")
  expect(sent).toEqual([
    ["editor.overlay.open", { owner, mode: "panel", keys: "panel" }],
    ["editor.overlay.open", { owner, mode: "panel", keys: "none" }],
    ["editor.overlay.close", { owner, draft: "keep" }],
    ["editor.picker.set", { owner, panel }],
    ["editor.buffer.set", { text: "text" }],
    ["command.run", { line: "/history-edit commit 1" }],
    ["editor.footer.set", { owner, source: owner, lines: ["Nothing to undo."] }],
    ["editor.footer.set", { owner, source: owner, lines: [] }],
    ["editor.footer.set", { owner, source: owner, lines: [], escHint: "Esc again to rewind" }],
  ])
})
