import { onTurnEnd } from "../lib/flow.ts"
import type { HookContext } from "../lib/host-types.ts"

/** `turn.didEnd` and `turn.aborted`: the chat has new records. Nothing occurs with no open panel. */
export default function onTurn(_payload: unknown, ctx: HookContext): Promise<void> {
  return onTurnEnd(ctx)
}
