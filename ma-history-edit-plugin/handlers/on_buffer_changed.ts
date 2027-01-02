import { onBufferChanged } from "../lib/flow.ts"
import type { HookContext } from "../lib/host-types.ts"

/** `editor.buffer.changed`: the new text goes to the flow. With a closed flow it is only kept. */
export default function onChanged(payload: unknown, ctx: HookContext): void {
  const text = payload && typeof payload === "object" && "text" in payload ? payload.text : null
  if (typeof text === "string") onBufferChanged(ctx, text)
}
