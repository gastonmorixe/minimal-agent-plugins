import { describe, expect, it } from "bun:test"

import type { CommandContext, EditorKeyPayload } from "../lib/host-types.ts"
import { getState, setState } from "../lib/state.ts"

import command from "./cmd_history_edit.ts"
import onExpanded from "./on_expanded.ts"
import onKey from "./on_key.ts"

function fixture() {
  setState({ kind: "closed" })
  const commands: string[] = []
  const buffers: string[] = []
  let begins = 0
  let commits = 0
  const ctx: CommandContext = {
    agent: { sessionId: "synthetic" },
    argv: "",
    emit(channel, data) {
      if (channel === "command.run") commands.push((data as { line: string }).line)
      if (channel === "editor.buffer.set") buffers.push((data as { text: string }).text)
    },
    host: {
      sessions: {
        async window() {
          return {
            items: [
              {
                index: 1,
                kind: "user",
                userId: "u1",
                parts: [{ kind: "text", text: "old", toolName: null }],
              },
            ],
            total: 1,
          }
        },
      },
      sessionsWrite: {
        async beginHistoryEdit() {
          begins++
          return {
            ok: true,
            backupSid: "b",
            selectedText: "old",
            userPromptOrdinal: 1,
            totalUserPrompts: 1,
          }
        },
        async commitHistoryEdit() {
          commits++
          return { ok: true, droppedRecordCount: 1 }
        },
      },
    },
  }
  function key(name: string, buffer = "") {
    const p: EditorKeyPayload = { key: name, result: {}, buffer }
    onKey(p, ctx)
    return p.result
  }
  function run(line = commands.shift()) {
    if (!line) throw new Error("No pending command")
    return command({ ...ctx, argv: line.slice("/history-edit".length).trim() })
  }
  async function edit(draft = "draft") {
    key("EscapeEscape", draft)
    await run()
    key("Enter")
    await run()
    expect(getState().kind).toBe("editing")
    expect(buffers.at(-1)).toBe("old")
  }
  function confirm(text: string) {
    key("Enter", text)
    key("ArrowDown")
    key("Enter")
  }
  return {
    key,
    edit,
    confirm,
    commands,
    buffers,
    run,
    ctx,
    begins: () => begins,
    commits: () => commits,
  }
}

describe("history edit review", () => {
  it("never sends on repeated Enter and keeps the exact replacement on Back", async () => {
    const f = fixture()
    await f.edit()
    const replacement = "  first\nsecond  "
    expect(f.key("Enter", replacement).halt).toBe(true)
    expect(getState()).toMatchObject({ kind: "review", selected: 0, replacement })
    f.key("Enter")
    expect(getState().kind).toBe("editing")
    expect(f.buffers.at(-1)).toBe(replacement)
    expect(f.commands).toEqual([])
    f.key("Enter", "  \n")
    expect(getState().kind).toBe("editing")
    expect(f.commands).toEqual([])
  })

  it("ignores other keys and restores the empty draft on cancel even with Send selected", async () => {
    const f = fixture()
    await f.edit("")
    f.key("Enter", "new")
    f.key("ArrowDown")
    for (const key of ["y", "Tab", "Alt+Enter", " ", "Ctrl+J"]) expect(f.key(key).halt).toBe(true)
    expect(getState()).toMatchObject({ kind: "review", selected: 1 })
    f.key("ArrowUp")
    expect(getState()).toMatchObject({ selected: 0 })
    f.key("ArrowDown")
    f.key("Escape")
    expect(f.buffers.at(-1)).toBe("")
    expect(f.commands).toEqual([])
    expect(getState().kind).toBe("closed")
  })

  it("accepts only one commit and ignores keys through the matching acknowledgement", async () => {
    const f = fixture()
    await f.edit()
    f.confirm("changed")
    expect(f.commands).toEqual([expect.stringMatching(/^\/history-edit commit \d+$/)])
    const [line] = f.commands
    const token = Number(line.split(" ").at(-1))
    const pending = f.run()
    for (const key of ["Enter", "Escape", "EscapeEscape", "x"]) expect(f.key(key).halt).toBe(true)
    expect(f.commands).toEqual([])
    onExpanded({ emit: f.ctx.emit, payload: { prompt: "changed", token } })
    expect(getState().kind).toBe("committing")
    await f.run(line)
    expect(await pending).toEqual({ kind: "expand", prompt: "changed" })
    expect(f.commits()).toBe(1)
    onExpanded({ emit: f.ctx.emit, payload: { prompt: "unrelated", token } })
    onExpanded({ emit: f.ctx.emit, payload: { prompt: "changed", token: token + 1 } })
    expect(getState().kind).toBe("committing")
    onExpanded({ emit: f.ctx.emit, payload: { prompt: "changed", token } })
    expect(getState().kind).toBe("closed")
  })

  it("restores the replacement on host error and invalidates the old commit request", async () => {
    const f = fixture()
    await f.edit()
    f.confirm("retry me")
    const writes = f.ctx.host?.sessionsWrite
    if (!writes) throw new Error("Missing writes")
    writes.commitHistoryEdit = async () => {
      throw new Error("unavailable")
    }
    const [old] = f.commands
    expect(await f.run()).toMatchObject({ kind: "error" })
    expect(getState().kind).toBe("editing")
    expect(f.buffers.at(-1)).toBe("retry me")
    f.confirm("second attempt")
    expect(await f.run(old)).toMatchObject({ kind: "error" })
    expect(getState()).toMatchObject({ kind: "committing", replacement: "second attempt" })
  })

  it("cancels during discovery and ignores delayed opens", async () => {
    const f = fixture()
    f.key("EscapeEscape", "first")
    f.key("EscapeEscape", "second")
    expect(f.commands).toHaveLength(1)
    const pending = f.run()
    f.key("Escape")
    await pending
    expect(getState().kind).toBe("closed")
    expect(f.buffers.at(-1)).toBe("first")
  })

  it("does not start a second backup for a replayed stage command", async () => {
    const f = fixture()
    await f.run("/history-edit")
    f.key("Enter")
    const [stage] = f.commands
    const pending = f.run()
    await f.run(stage)
    await pending
    expect(f.begins()).toBe(1)
    expect(getState().kind).toBe("editing")
    onExpanded({ emit: f.ctx.emit, payload: { prompt: "old" } })
    expect(getState().kind).toBe("editing")
  })
})
