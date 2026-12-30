import type { EmitFn } from "../lib/host-types.ts"
import { clearRewind } from "../lib/runtime.ts"
import { completeCommittedEdit, getState } from "../lib/state.ts"

/** Clear only the accepted replacement, after the host enqueues it. */
export default function onExpanded(ctx: {
  emit: EmitFn
  payload?: { prompt?: unknown; token?: unknown }
}): void {
  const state = getState()
  if (state.kind !== "committing" || state.phase !== "accepted") return
  // Older hosts acknowledge only the expanded text.
  if (ctx.payload?.prompt !== state.replacement) return
  if (ctx.payload.token !== undefined && ctx.payload.token !== state.token) return
  clearRewind(ctx.emit)
  completeCommittedEdit()
}
