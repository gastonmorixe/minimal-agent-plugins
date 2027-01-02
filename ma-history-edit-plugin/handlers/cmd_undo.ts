import { flowOn, onCommand, type Result } from "../lib/flow.ts"
import type { CommandContext } from "../lib/host-types.ts"

/** `/undo`: open the list on the newest removed chat. */
export default function cmdUndo(ctx: CommandContext): Promise<Result> {
  const more = ctx.argv.trim()
  // Only the command alone is the command. With more text it is a prompt (RW-163).
  if (more) return Promise.resolve({ kind: "expand", prompt: `/undo ${more}` })
  if (flowOn(ctx)) return onCommand(ctx, "undo")
  // The old flow has no undo.
  return Promise.resolve({ kind: "error", message: "/undo is not available in this session" })
}
