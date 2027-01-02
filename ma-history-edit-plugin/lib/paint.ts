/**
 * The emits of the new rewind flow: one function for each channel payload of
 * contract 2.1. No state and no host call.
 *
 * The CLI drops a view when no overlay of this owner is open. So the flow calls
 * {@link openPanel} before {@link paintPanel}.
 */
import type { EmitFn } from "./host-types.ts"
import type { RewindPanelView } from "./panel-types.ts"
import { OWNER } from "./runtime.ts"

/** Open the panel, or change who gets the keys. */
export function openPanel(emit: EmitFn, keys: "panel" | "editor" | "none"): void {
  emit("editor.overlay.open", { owner: OWNER, mode: "panel", keys })
}

/** Close the panel. `restore` puts the saved draft back. `keep` leaves the editor text. */
export function closePanel(emit: EmitFn, draft: "restore" | "keep"): void {
  emit("editor.overlay.close", { owner: OWNER, draft })
}

/** Send the full view. */
export function paintPanel(emit: EmitFn, panel: RewindPanelView): void {
  emit("editor.picker.set", { owner: OWNER, panel })
}

/** Replace the text of the editor. */
export function setEditorText(emit: EmitFn, text: string): void {
  emit("editor.buffer.set", { text })
}

/** Run one command line of this plugin. */
export function runLine(emit: EmitFn, line: string): void {
  emit("command.run", { line })
}

/** Show one short text under the editor. An empty text removes it. */
export function paintHint(emit: EmitFn, text: string): void {
  emit("editor.footer.set", { owner: OWNER, source: OWNER, lines: text ? [text] : [] })
}

/** Give the CLI the text that it shows after the first `Esc`. */
export function setEscHint(emit: EmitFn, escHint: string): void {
  emit("editor.footer.set", { owner: OWNER, source: OWNER, lines: [], escHint })
}
