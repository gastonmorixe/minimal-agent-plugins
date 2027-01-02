import { flowOn, onCommand, type Result } from "../lib/flow.ts"
import type { CommandContext } from "../lib/host-types.ts"

import cmdHistoryEdit from "./cmd_history_edit.ts"

/** `/rewind`: open the list on the newest prompt. */
export default function cmdRewind(ctx: CommandContext): Promise<Result> {
  const more = ctx.argv.trim()
  // Only the command alone is the command. With more text it is a prompt (RW-163).
  if (more) return Promise.resolve({ kind: "expand", prompt: `/rewind ${more}` })
  return flowOn(ctx) ? onCommand(ctx, "rewind") : cmdHistoryEdit(ctx)
}
