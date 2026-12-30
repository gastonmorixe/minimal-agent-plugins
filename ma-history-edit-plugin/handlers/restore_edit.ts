import type { EmitFn } from "../lib/host-types.ts"
import { paintEditing } from "../lib/runtime.ts"
import type { State } from "../lib/state.ts"

/** Return to the exact replacement, not the original prompt or the normal draft. */
export function restoreEdit(
  emit: EmitFn,
  state: Extract<State, { kind: "review" | "committing" }>,
): void {
  paintEditing(
    emit,
    state.draft,
    { ...state.target, text: state.replacement },
    state.ordinal,
    state.total,
    state.backupSid,
  )
}
