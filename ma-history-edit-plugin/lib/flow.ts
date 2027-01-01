/**
 * The new rewind flow: the only place with host calls and emits.
 *
 * Wave 0: all functions are stubs, and `flowOn` is false, so each handler runs
 * the old flow. WP-P4 writes the code.
 */
import type { CommandContext, EditorKeyPayload, HookContext } from "./host-types.ts"

/** The context of one `editor.key` event, with its payload. */
export interface KeyContext extends HookContext {
  payload: EditorKeyPayload
}

/** The result of a command handler. */
export type Result =
  | { kind: "none" }
  | { kind: "error"; message: string }
  | { kind: "expand"; prompt: string }

/** Tell if the new flow runs. Wave 0 stub: false. */
export function flowOn(_ctx: { host?: unknown }): boolean {
  return false
}

/** Act on one key. Wave 0 stub: nothing. */
export function onKey(_ctx: KeyContext): void {}

/** Run one command of this plugin. Wave 0 stub: nothing. */
export function onCommand(
  _ctx: CommandContext,
  _name: "rewind" | "undo" | "history-edit",
): Promise<Result> {
  return Promise.resolve({ kind: "none" })
}
