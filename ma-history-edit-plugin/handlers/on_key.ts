import { onKey as flowKey, flowOn, noteKey } from "../lib/flow.ts"
import type { EditorKeyPayload, HookContext } from "../lib/host-types.ts"
import { close, OWNER, paintCommitting, paintPicker, paintReview } from "../lib/runtime.ts"
import { getState, type State, setState, takeToken } from "../lib/state.ts"

import { restoreEdit } from "./restore_edit.ts"

function payload(v: unknown): v is EditorKeyPayload {
  return !!v && typeof v === "object" && typeof (v as EditorKeyPayload).key === "string"
}

function reviewKey(key: string, ctx: HookContext, state: Extract<State, { kind: "review" }>): void {
  if (key === "ArrowUp" || key === "ArrowDown") {
    const next = { ...state, selected: key === "ArrowUp" ? (0 as const) : (1 as const) }
    setState(next)
    paintReview(ctx.emit, next)
    return
  }
  if (key !== "Enter") return
  if (state.selected === 0) {
    restoreEdit(ctx.emit, state)
    return
  }
  const token = takeToken()
  setState({ ...state, kind: "committing", token, phase: "queued" })
  paintCommitting(ctx.emit)
  ctx.emit("command.run", { line: `/history-edit commit ${token}` })
}

/** Claim modal keys before the asynchronous command bridge runs. */
export default function onKey(raw: unknown, ctx: HookContext): void {
  if (!payload(raw)) return
  noteKey(raw)
  if (flowOn(ctx)) {
    flowKey({ ...ctx, payload: raw })
    return
  }
  if (raw.result.halt) return
  const state = getState()
  const { key } = raw
  if (state.kind === "closed") {
    if (key !== "EscapeEscape") return
    raw.result.halt = true
    const token = takeToken()
    setState({ kind: "opening", token, draft: raw.buffer })
    ctx.emit("editor.overlay.open", { owner: OWNER })
    ctx.emit("command.run", { line: `/history-edit open ${token}` })
    return
  }

  const cancel = key === "Escape" || key === "EscapeEscape"
  if (state.kind === "editing" && !cancel && key !== "Enter") return
  raw.result.halt = true
  // A disk write cannot be canceled. Keep the modal until failure or acknowledgement.
  if (state.kind === "committing") return
  if (cancel) {
    close(ctx.emit, state.draft)
    return
  }
  if (state.kind === "opening" || state.kind === "staging") return
  if (state.kind === "review") {
    reviewKey(key, ctx, state)
    return
  }
  if (state.kind === "editing") {
    if (!raw.buffer.trim()) return
    const review = {
      ...state,
      kind: "review" as const,
      replacement: raw.buffer,
      selected: 0 as const,
    }
    setState(review)
    paintReview(ctx.emit, review)
    return
  }

  const delta = key === "ArrowUp" ? -1 : key === "ArrowDown" ? 1 : 0
  if (delta !== 0) {
    const selected = Math.max(0, Math.min(state.rows.length - 1, state.selected + delta))
    const next = { ...state, selected }
    setState(next)
    paintPicker(ctx.emit, next)
    return
  }
  if (key !== "Enter") return
  const target = state.rows[state.selected]
  if (!target) return
  const token = takeToken()
  setState({ ...state, kind: "staging", target, token })
  ctx.emit("command.run", { line: `/history-edit stage ${target.userId} ${token}` })
}
