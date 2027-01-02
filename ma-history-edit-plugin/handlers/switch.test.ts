/** The handlers with the switch of the new flow on and off, and the manifest. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import type { EditorKeyPayload, HistoryEditHost } from "../lib/host-types.ts"
import { shortSession } from "../lib/index.fixture.ts"
import { getState, setState } from "../lib/state.ts"
import manifest from "../manifest.json"

import cmdHistoryEdit from "./cmd_history_edit.ts"
import cmdRewind from "./cmd_rewind.ts"
import cmdUndo from "./cmd_undo.ts"
import onChanged from "./on_buffer_changed.ts"
import onKey from "./on_key.ts"
import onTurn from "./on_turn.ts"

const wish = process.env.MINIMAL_AGENT_REWIND_UX
const unused = (): Promise<never> => Promise.reject(new Error("not used"))

function setup() {
  const sent: [string, unknown][] = []
  let reads = 0
  const host: HistoryEditHost = {
    sessions: {
      window: () => {
        const parts = [{ kind: "text", text: "old", toolName: null }]
        return Promise.resolve({
          items: [{ index: 0, kind: "user", userId: "u", parts }],
          total: 1,
        })
      },
      records: (sid) => {
        reads++
        return Promise.resolve({ sid, meta: null, records: shortSession(), messages: [] } as never)
      },
    },
    sessionsWrite: {
      beginHistoryEdit: unused,
      commitHistoryEdit: unused,
      rewind: unused,
      restoreRemovedChat: unused,
      removedChats: () => Promise.resolve([]),
    },
  }
  const ctx = {
    emit: (channel: string, payload?: unknown) => void sent.push([channel, payload]),
    agent: { sessionId: "s" },
    host,
  }
  const press = (key: string, buffer = "") => {
    const raw: EditorKeyPayload = { key, buffer, result: {}, panel: 1 }
    onKey(raw, ctx)
    return raw.result.halt === true
  }
  const modes = () =>
    sent.flatMap(([channel, payload]) =>
      channel === "editor.overlay.open" ? [(payload as { mode?: string }).mode] : [],
    )
  return { sent, ctx, press, modes, reads: () => reads }
}

// The old state is one for the process, so another test file can leave it open.
beforeEach(() => setState({ kind: "closed" }))
afterEach(() => {
  setState({ kind: "closed" })
  if (wish === undefined) delete process.env.MINIMAL_AGENT_REWIND_UX
  else process.env.MINIMAL_AGENT_REWIND_UX = wish
})

describe("the switch is off", () => {
  test("the keys and /rewind run the old flow, and the new hooks do nothing", async () => {
    process.env.MINIMAL_AGENT_REWIND_UX = "0"
    const { sent, ctx, press, modes, reads } = setup()
    onChanged({ text: "draft" }, ctx)
    await onTurn({ ok: true }, ctx)
    expect(sent).toEqual([])
    expect(press("EscapeEscape", "draft")).toBe(true)
    expect(getState()).toMatchObject({ kind: "opening", draft: "draft" })
    press("Escape")
    expect(getState()).toEqual({ kind: "closed" })
    expect(await cmdRewind({ ...ctx, argv: "" })).toEqual({ kind: "none" })
    expect(getState().kind).toBe("picking")
    expect(modes()).toEqual([undefined, undefined, undefined])
    expect(reads()).toBe(0)
    expect((await cmdUndo({ ...ctx, argv: "" })).kind).toBe("error")
  })
})

describe("the switch is on", () => {
  test("the keys, the commands and the hooks share one new flow", async () => {
    process.env.MINIMAL_AGENT_REWIND_UX = "1"
    const { sent, ctx, press, modes, reads } = setup()
    expect(press("a")).toBe(false)
    await cmdRewind({ ...ctx, argv: "" })
    expect(getState()).toEqual({ kind: "closed" })
    expect(modes()).toEqual(["panel"])
    await onTurn({ ok: true }, ctx)
    expect(reads()).toBe(2)
    expect(press("Enter")).toBe(true)
    const paints = sent.length
    onChanged({ text: "another text" }, ctx)
    expect(sent.length).toBe(paints + 1)
    expect(await cmdHistoryEdit({ ...ctx, argv: "commit 1" })).toEqual({ kind: "none" })
    press("Escape")
    await Bun.sleep(260)
    press("Escape")
    expect(sent.at(-1)?.[0]).toBe("editor.overlay.close")
    await cmdUndo({ ...ctx, argv: "" })
    expect(JSON.stringify(sent.at(-1))).toContain("Nothing to undo.")
  })
})

test("a command with more text is a prompt", async () => {
  const { ctx } = setup()
  const prompt = async (run: typeof cmdUndo) => run({ ...ctx, argv: " the last change " })
  expect(await prompt(cmdUndo)).toEqual({ kind: "expand", prompt: "/undo the last change" })
  expect(await prompt(cmdRewind)).toEqual({ kind: "expand", prompt: "/rewind the last change" })
})

test("the manifest has the permission of each hook, and the host where a hook reads", () => {
  const { hooks, commands } = manifest.headless
  for (const hook of hooks) expect(manifest.permissions).toContain(`hooks:${hook.channel}`)
  const withHost = hooks.filter((hook) => hook.host === true).map((hook) => hook.channel)
  expect(withHost).toEqual(["editor.key", "turn.didEnd", "turn.aborted"])
  expect(commands.map((command) => command.name)).toEqual(["history-edit", "rewind", "undo"])
})
