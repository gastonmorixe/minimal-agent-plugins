import { flowOn, onCommand } from "../lib/flow.ts"
import type { CommandContext } from "../lib/host-types.ts"
import { close, OWNER, openPicker, paintEditing, paintPicker } from "../lib/runtime.ts"
import {
  getState,
  type PromptRow,
  type State,
  setCachedRows,
  setState,
  takeToken,
} from "../lib/state.ts"

import { restoreEdit } from "./restore_edit.ts"

type Result =
  | { kind: "none" }
  | { kind: "error"; message: string }
  | { kind: "expand"; prompt: string }

function failure(message: string): Result {
  return { kind: "error", message }
}

async function commit(ctx: CommandContext, token: number): Promise<Result> {
  const state = getState()
  if (state.kind !== "committing" || state.token !== token || state.phase !== "queued") {
    return failure("history edit commit is not ready")
  }
  const pending = { ...state, phase: "running" as const }
  setState(pending)
  try {
    if (!ctx.agent?.sessionId || !ctx.host?.sessionsWrite) {
      throw new Error("history editing requires an active writable session")
    }
    const committed = await ctx.host.sessionsWrite.commitHistoryEdit({
      targetUserId: state.target.userId,
      backupSid: state.backupSid,
    })
    if (getState() !== pending) return { kind: "none" }
    if (!committed.ok) {
      restoreEdit(ctx.emit, state)
      return failure(committed.message)
    }
    setState({ ...pending, phase: "accepted" })
    return { kind: "expand", prompt: state.replacement }
  } catch (error) {
    if (getState() === pending) restoreEdit(ctx.emit, state)
    return failure(error instanceof Error ? error.message : "history edit commit failed")
  }
}

async function stage(ctx: CommandContext, userId: string, token: number): Promise<Result> {
  const state = getState()
  if (
    state.kind !== "staging" ||
    state.started ||
    state.token !== token ||
    state.target.userId !== userId
  ) {
    return failure("history edit selection expired")
  }
  const pending = { ...state, started: true }
  setState(pending)
  try {
    if (!ctx.agent?.sessionId || !ctx.host?.sessionsWrite) {
      throw new Error("history editing requires an active writable session")
    }
    const begun = await ctx.host.sessionsWrite.beginHistoryEdit({ targetUserId: userId })
    if (getState() !== pending) return { kind: "none" }
    if (!begun.ok) throw new Error(begun.message)
    paintEditing(
      ctx.emit,
      state.draft,
      state.target,
      begun.userPromptOrdinal,
      begun.totalUserPrompts,
      begun.backupSid,
    )
    return { kind: "none" }
  } catch (error) {
    if (getState() !== pending) return { kind: "none" }
    const { draft, rows, selected } = state
    const picking = { kind: "picking" as const, draft, rows, selected }
    setState(picking)
    paintPicker(ctx.emit, picking)
    return failure(error instanceof Error ? error.message : "history edit selection failed")
  }
}

async function discover(
  ctx: CommandContext,
  opening: Extract<State, { kind: "opening" }>,
): Promise<Result> {
  const pending = { ...opening, started: true }
  setState(pending)
  try {
    const sid = ctx.agent?.sessionId
    if (!sid || !ctx.host?.sessions) throw new Error("history editing requires an active session")
    // A tail can contain only tool records. Read older pages until exhausted.
    const rows: PromptRow[] = []
    let offset = 0
    while (true) {
      const window = await ctx.host.sessions.window(sid, { anchor: "end", offset, limit: 100 })
      if (getState() !== pending) return { kind: "none" }
      if (!window) throw new Error("current session history is unavailable")
      for (const item of [...window.items].reverse()) {
        if (item.kind !== "user" || item.userId === null) continue
        const text = item.parts
          .filter((p) => p.kind === "text")
          .map((p) => p.text)
          .join("\n")
        rows.push({ userId: item.userId, text })
      }
      offset += window.items.length
      if (window.items.length === 0 || offset >= window.total) break
    }
    if (rows.length === 0) throw new Error("no earlier prompts in this session")
    setCachedRows(rows)
    openPicker(ctx.emit, opening.draft, rows)
    return { kind: "none" }
  } catch (error) {
    if (getState() !== pending) return { kind: "none" }
    close(ctx.emit, opening.draft)
    return failure(error instanceof Error ? error.message : "history read failed")
  }
}

/** Accept only the request issued by the current modal, or a new direct open. */
export default async function cmdHistoryEdit(ctx: CommandContext): Promise<Result> {
  if (flowOn(ctx)) return onCommand(ctx, "history-edit")
  const action = ctx.argv.trim()
  const send = action.match(/^commit\s+(\d+)$/)
  if (send) return commit(ctx, Number(send[1]))
  const select = action.match(/^stage\s+(\S+)\s+(\d+)$/)
  if (select) return stage(ctx, select[1], Number(select[2]))
  const state = getState()
  const open = action.match(/^open\s+(\d+)$/)
  if (open) {
    if (state.kind !== "opening" || state.started || state.token !== Number(open[1]))
      return { kind: "none" }
    return discover(ctx, state)
  }
  if (action !== "" || state.kind !== "closed") return failure("history edit request is not ready")
  const opening = { kind: "opening" as const, token: takeToken(), draft: "" }
  setState(opening)
  ctx.emit("editor.overlay.open", { owner: OWNER })
  return discover(ctx, opening)
}
