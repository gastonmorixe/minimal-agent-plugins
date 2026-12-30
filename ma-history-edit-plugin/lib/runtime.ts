import type { EmitFn } from "./host-types.ts"
import { type PromptRow, type State, setState } from "./state.ts"

export const OWNER = "history-edit"

/** Keep prompt data intact. The host resolves paste chips on display. */
function preview(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").trim()
}

/** Open the host-owned modal picker from stable prompt rows. */
export function openPicker(emit: EmitFn, draft: string, rows: readonly PromptRow[]): void {
  const picking = { kind: "picking" as const, draft, rows, selected: 0 }
  setState(picking)
  emit("editor.overlay.open", { owner: OWNER })
  paintPicker(emit, picking)
}

/** Render the current picker state through the host-owned picker protocol. */
export function paintPicker(emit: EmitFn, state: Extract<State, { kind: "picking" }>): void {
  emit("editor.picker.set", {
    owner: OWNER,
    title: "Rewind",
    rows: state.rows.map((row, index) => ({
      id: row.userId,
      label: `${state.rows.length - index} · ${preview(row.text)}`,
    })),
    selected: state.selected,
    footer: state.error ?? "Edit saves a chat backup. Nothing sent.",
    actions: [
      { key: "Enter", verb: "edit" },
      { key: "Esc", verb: "cancel" },
      { key: "↑↓", verb: "select" },
    ],
  })
}

/** Release the modal and prompt without replacing the host's current input. */
export function clearRewind(emit: EmitFn): void {
  emit("editor.picker.clear", { owner: OWNER })
  emit("editor.overlay.close", { owner: OWNER })
  emit("editor.prompt.clear", { owner: OWNER })
  emit("editor.footer.set", { owner: OWNER, source: OWNER, lines: [] })
}

/** Cancel and restore the original draft, including an empty draft. */
export function close(emit: EmitFn, draft: string): void {
  clearRewind(emit)
  setState({ kind: "closed" })
  emit("editor.buffer.set", { text: draft })
}

/** Move the selected prompt into the ordinary editor with REWIND decoration. */
export function paintEditing(
  emit: EmitFn,
  draft: string,
  target: PromptRow,
  ordinal: number,
  total: number,
  backupSid: string,
): void {
  // Claim the prompt while the modal still owns it, then show the editor.
  emit("editor.prompt.set", {
    owner: OWNER,
    prompt: "↶ REWIND ❯ ",
    continuationPrompt: "  ",
    suppressCompletions: true,
  })
  emit("editor.picker.clear", { owner: OWNER })
  emit("editor.overlay.close", { owner: OWNER })
  emit("editor.footer.set", {
    owner: OWNER,
    source: OWNER,
    lines: ["Enter review", "Esc cancel", `Prompt ${ordinal} of ${total}`],
  })
  emit("editor.buffer.set", { text: target.text })
  setState({ kind: "editing", draft, target, ordinal, total, backupSid })
}

/** The host must show the full send action and warning before approval. */
export function paintReview(emit: EmitFn, state: Extract<State, { kind: "review" }>): void {
  emit("editor.overlay.open", { owner: OWNER })
  emit("editor.picker.set", {
    owner: OWNER,
    title: `Rewind prompt ${state.ordinal} of ${state.total}?`,
    rows: [
      { id: "back", label: "Back to edit" },
      { id: "send", label: "Rewind and send", hint: preview(state.replacement), confirm: true },
    ],
    selected: state.selected,
    footer: "Drops later chat and queue. Files stay.",
    actions: [
      { key: "Enter", verb: state.selected === 0 ? "edit" : "send" },
      { key: "Esc", verb: "cancel" },
      { key: "↑↓", verb: "select" },
    ],
  })
}

/** Keep the review modal until the host acknowledges or rejects the edit. */
export function paintCommitting(emit: EmitFn): void {
  emit("editor.picker.set", {
    owner: OWNER,
    title: "Rewind",
    rows: [{ id: "pending", label: "Rewinding..." }],
    selected: 0,
    actions: [],
  })
}
