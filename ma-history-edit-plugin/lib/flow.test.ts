import { describe, expect, test } from "bun:test"

import type { SidebandApi } from "@minimal-agent/core/plugin-api/types/sideband"

import { pluginSideband } from "../../tests/support/sideband.ts"

import { copy } from "./copy.ts"
import { World } from "./flow.fixture.ts"
import { at, type Raw, reply, shortSession, user } from "./index.fixture.ts"
import { buildIndex, expectFor } from "./index.ts"
import type { RewindFailureCode } from "./rewind-types.ts"

const SAVED = "3f9a1c2e-backup-01"
const SEND = { kind: "expand", prompt: "a new text" } as const

/** The list, prompt 6 staged, and a new text in the editor. */
async function stagedWorld(draft = "my draft"): Promise<World> {
  const world = new World()
  await world.open(draft)
  await world.keys("ArrowDown", "ArrowDown", "ArrowDown", "Enter")
  await world.type("a new text")
  return world
}

/** A world after a rewind to prompt 6 and one new prompt. */
async function triedWorld(): Promise<World> {
  const world = await stagedWorld()
  await world.press("Enter")
  world.addPrompt("x1", "a new text")
  await world.pass(1000)
  return world
}

/**
 * The rule of core, as a copy: `countTail` in core `src/session/session-rewind.ts`.
 * A plugin cannot import core `src/`.
 */
function countTail(records: readonly Raw[], from: number) {
  const kinds = ["user", "assistant", "tool_result", "compact"]
  const counted = records.slice(from).filter((record) => kinds.includes(String(record.kind)))
  return { tailRecords: counted.length, lastTs: counted.at(-1)?.ts ?? null }
}

describe("a rewind and its undo", () => {
  test("Esc Esc, ↓ 3 times, Enter, a text, Enter: the host gets the act", async () => {
    const world = new World()
    await world.open()
    expect(world.count("records")).toBe(1)
    await world.keys("ArrowDown", "ArrowDown", "ArrowDown", "Enter")
    expect(world.buffer).toStartWith("refactor src/auth/session.ts")
    expect(world.rewinds).toEqual([])
    await world.type("a new text")
    expect(world.view?.title.text).toContain(copy.edited)

    const before = [...world.records]
    await world.press("Enter")
    const from = before.findIndex((record) => record.id === "p6")
    expect(world.rewinds).toHaveLength(1)
    expect(world.rewinds[0]).toMatchObject({
      targetUserId: "p6",
      mode: "send",
      expect: countTail(before, from),
      removed: { counts: { prompts: 4, firstNumber: 6, lastNumber: 9 } },
      note: { firstRemoved: 6, lastRemoved: 9 },
    })
    expect(world.rewinds[0]?.note?.filesThatStay).toContain("docs/atuh.md")
    expect(world.results).toEqual([SEND])
    expect(world.emitted.at(-1)).toEqual([
      "editor.overlay.close",
      { owner: "history-edit", draft: "restore" },
    ])
  })

  test("the marker is in the view before the host call, and its note is the note of the act", async () => {
    const world = await stagedWorld()
    const start = world.log.length
    await world.press("Enter")
    const log = world.log.slice(start)
    expect(log.indexOf("editor.picker.set")).toBeLessThan(log.indexOf("rewind"))
    const views = world.emitted.flatMap(([, payload]) => (payload as Raw).panel ?? [])
    const { marker } = views.at(-1) as { marker: { title: string; note: string } }
    expect(marker.title).toStartWith(copy.rewoundHead)
    expect(marker.note).toContain("The user went back to prompt 6.")
    expect(world.rewinds[0]?.note?.text).toBe(marker.note)
  })

  test("/undo, Enter: restoreRemovedChat gets the id and the counts of the try", async () => {
    const world = await triedWorld()
    expect(await world.command("undo")).toEqual({ kind: "none" })
    expect(world.view?.rows?.[world.view.selected ?? 0]).toMatchObject({ id: SAVED })
    const from = world.records.findLastIndex((record) => record.kind === "history_edit") + 1
    await world.press("Enter")
    expect(world.undos).toHaveLength(1)
    expect(world.undos[0]).toMatchObject({
      removedChatId: SAVED,
      expect: countTail(world.records, from),
    })
    expect(world.undos[0]?.expect.tailRecords).toBe(2)
    expect(world.undos[0]?.note?.text).toContain("The user brought back prompts 6 to 9")
    expect(world.results.at(-1)).toEqual({ kind: "none" })
    expect(world.view).toBeNull()
  })

  test("an undo with no new try does not promise a way back", async () => {
    const world = await stagedWorld()
    await world.press("Enter")
    await world.command("undo")
    await world.press("Enter")
    const views = world.emitted.flatMap(([, payload]) => (payload as Raw).panel ?? [])
    const { marker } = views.at(-1) as { marker: { tail?: string } }
    expect(marker).toBeDefined()
    expect(marker.tail).toBeUndefined()
  })

  test("rewind and stop: mode stop, no prompt, and the draft waits until the editor is empty", async () => {
    const world = new World()
    await world.open()
    await world.keys("ArrowRight", "ArrowDown", "Enter")
    expect(world.rewinds[0]).toMatchObject({ targetUserId: "p9", mode: "stop" })
    expect(world.results).toEqual([{ kind: "none" }])
    expect(world.buffer).toStartWith("run the full suite")
    expect(world.view?.draftRow).toBe("my draft")
    expect(await world.press("a")).toBe(false)
    await world.type("")
    expect(world.view).toBeNull()
    expect(world.emitted.at(-1)?.[1]).toMatchObject({ draft: "restore" })
  })
})

test("must 3: the plugin count is the rule of core, for each rewind and for an undo", () => {
  const records = [
    ...shortSession(),
    { kind: "note", ts: at("11:18"), text: "no" },
    { kind: "compact", ts: at("11:19") },
  ]
  const index = buildIndex(records, [])
  for (const { id } of index.entries) {
    const from = records.findIndex((record) => record.id === id)
    expect(expectFor(index, id)).toEqual(countTail(records, from) as never)
  }
  const removed = { removedChatId: SAVED, backupSid: SAVED, backupOfSid: "s", by: "rewind", at: "" }
  const counts = { prompts: 1, replies: 1, toolCalls: 0, firstTs: "", lastTs: "" }
  const chats = [{ ...removed, ...counts, by: "rewind" as const, firstNumber: 1, lastNumber: 1 }]
  const edit = { kind: "history_edit", ts: at("11:20"), backupSid: SAVED, targetUserId: "p1" }
  for (const tail of [[], [reply("one"), { kind: "target_switch", ts: at("11:30") }]]) {
    const cut = [...records, edit, ...tail]
    expect(expectFor(buildIndex(cut, chats), SAVED)).toEqual(
      countTail(cut, records.length + 1) as never,
    )
  }
  expect(expectFor(buildIndex(records, chats), SAVED)).toEqual(countTail(records, 0) as never)
})

describe("must 1: the text of the staged editor", () => {
  test("a new text clears the question, and the same text does nothing", async () => {
    const world = new World()
    await world.open()
    await world.keys("Enter", "Enter")
    expect(world.view?.keyRow.question).toBe(copy.askSame)
    const sent = world.emitted.length
    await world.type(world.buffer)
    expect(world.emitted).toHaveLength(sent)
    await world.type(`${world.buffer}!`)
    expect(world.view?.keyRow.question).toBeUndefined()
    expect(world.rewinds).toEqual([])
  })

  test("with the flow closed, a new text emits nothing after the first Esc text", async () => {
    const world = new World()
    await world.type("h")
    world.emitted.length = 0
    await world.type("hello")
    expect(world.emitted).toEqual([])
  })
})

describe("must 2: the file changed", () => {
  test("a turn end reads again and shows the new prompt", async () => {
    const world = new World()
    await world.open()
    world.addPrompt("p10", "one more")
    await world.turnEnd()
    expect(JSON.stringify(world.view?.rows)).toContain("one more")
  })

  test("with no open panel, a turn end reads nothing", async () => {
    const world = new World()
    await world.turnEnd()
    expect(world.count("records")).toBe(0)
  })

  test("a turn runs: one read each second, and none after the close", async () => {
    const world = new World()
    world.facts.turnRunning = true
    await world.open()
    await world.pass(1000)
    await world.pass(1000)
    expect(world.count("records")).toBe(3)
    await world.press("Escape")
    await world.pass(5000)
    expect(world.count("records")).toBe(3)
  })

  test("stop-turn: the act reads again and sends the new counts with a new marker", async () => {
    const world = await stagedWorld()
    world.facts.turnRunning = true
    world.beforeAct = () => void world.records.push(reply("late", { ts: at("11:25") }))
    await world.press("Enter")
    expect(world.view?.keyRow.question).toBe(copy.askStop)
    const reads = world.count("records")
    await world.press("Enter")
    expect(world.count("records")).toBe(reads + 1)
    expect(world.rewinds[0]?.expect.lastTs).toBe(at("11:25"))
    expect(world.results).toEqual([SEND])
  })

  test("a turn end during the act: the view stays in the act, and the act goes on", async () => {
    const world = await stagedWorld()
    world.dropLines = true
    await world.press("Enter")
    const reads = world.count("records")
    world.records.push(reply("late", { ts: at("11:25") }))
    await world.turnEnd()
    expect(world.count("records")).toBe(reads + 1)
    expect(world.view?.marker).toBeDefined()
    const argv = `commit ${world.now}`
    expect(await world.flow.onCommand({ ...world.ctx, argv }, "history-edit")).toEqual(SEND)
    // The user did not see the late reply, so the counts are the ones of the Enter.
    expect(world.rewinds[0]?.expect.lastTs).toBe(at("11:12"))
  })

  test("stop-turn: a typed prompt that the user did not see refuses the act", async () => {
    const world = await stagedWorld()
    world.facts.turnRunning = true
    world.beforeAct = () => world.addPrompt("p10", "typed in another window")
    await world.keys("Enter", "Enter")
    expect(world.rewinds).toEqual([])
    expect(world.view?.title.text).toBe(copy.errorChanged("rewind"))
  })

  test("changed: the next Enter sends the counts of now", async () => {
    const world = await stagedWorld()
    world.refuse = "changed"
    world.beforeAct = () => void world.records.push(reply("late", { ts: at("11:25") }))
    await world.press("Enter")
    expect(world.view?.title.text).toBe(copy.errorChanged("rewind"))
    expect(world.buffer).toBe("a new text")
    world.refuse = null
    world.beforeAct = null
    await world.press("Enter")
    expect(world.rewinds.map((input) => input.expect.lastTs)).toEqual([at("11:12"), at("11:25")])
    expect(world.results.at(-1)).toEqual(SEND)
  })
})

describe("must 10: no failure keeps the keys", () => {
  const errors: Record<RewindFailureCode | "throws" | "strange", string> = {
    busy: copy.errorBusy("rewind"),
    locked: copy.errorBusy("rewind"),
    handler_unavailable: copy.errorBusy("rewind"),
    invalid_input: copy.errorBusy("rewind"),
    throws: copy.errorBusy("rewind"),
    strange: copy.errorBusy("rewind"),
    changed: copy.errorChanged("rewind"),
    save_failed: copy.errorSave("rewind"),
    write_failed: copy.errorSave("rewind"),
    target_not_found: copy.errorGone(6),
    copy_missing: copy.errorGone(6),
    not_found: copy.errorGone(6),
    compacting: "",
  }
  for (const [code, title] of Object.entries(errors)) {
    test(`${code}: the text stays, and Esc goes back`, async () => {
      const world = await stagedWorld()
      world.refuse = code as RewindFailureCode
      await world.press("Enter")
      expect(world.results).toEqual([{ kind: "none" }])
      expect(world.buffer).toBe("a new text")
      if (title) expect(world.view?.title.text).toBe(title)
      else expect(world.view?.keyRow.question ?? world.view?.keyRow.busy).toBe(copy.compacting)
      await world.press("Escape")
      await world.pass(300)
      await world.press("Escape")
      expect(world.view).toBeNull()
    })
  }

  test("copy_missing for an undo: the error shows and the list stays open", async () => {
    const world = await triedWorld()
    await world.command("undo")
    world.refuse = "copy_missing"
    await world.press("Enter")
    expect(world.view?.title.text).toBe(copy.errorGoneUndo)
    expect(world.view?.rows?.length).toBeGreaterThan(0)
  })

  test("an undo of a chat that the host does not have is refused with no call", async () => {
    const world = await triedWorld()
    await world.command("undo")
    world.removed = []
    await world.press("Enter")
    expect(world.undos).toEqual([])
    expect(world.view).not.toBeNull()
  })

  test("the CLI drops the act line: the keys work again after the limit", async () => {
    const world = await stagedWorld()
    world.dropLines = true
    await world.press("Enter")
    await world.pass(15_000)
    expect(world.view?.title.text).toBe(copy.errorBusy("rewind"))
    expect(world.rewinds).toEqual([])
  })

  test("a bug in a step: the panel closes, the draft comes back, and the reason is in the log", async () => {
    const world = new World()
    world.removed = [null as never]
    await world.open()
    expect(world.emitted.at(-1)?.[1]).toMatchObject({ draft: "restore" })
    expect(world.warnings[0]).toStartWith("step failed: ")
    world.removed = []
    await world.open()
    expect(world.view?.rows?.length).toBeGreaterThan(0)
  })

  test("an old token, another act or a bad line does nothing", async () => {
    const world = await stagedWorld()
    world.dropLines = true
    await world.press("Enter")
    for (const argv of ["commit 1", `undo ${world.now}`, `commit ${world.now} now`, "open 3"]) {
      const result = await world.flow.onCommand({ ...world.ctx, argv }, "history-edit")
      expect(result).toEqual({ kind: "none" })
    }
    expect(world.rewinds).toEqual([])
  })

  test("the read fails: the panel closes with the true reason, for 2 seconds", async () => {
    const world = new World()
    world.failRead = true
    await world.open()
    expect(world.view).toBeNull()
    expect(world.hint).toBe("The chat could not be read.")
    expect(world.warnings).toEqual(["records failed: no file"])
    await world.pass(2000)
    expect(world.hint).toBe("")
  })
})

describe("the open", () => {
  test("/undo with no removed chat: the hint, and no panel", async () => {
    const world = new World()
    await world.command("undo")
    expect(world.hint).toBe(copy.nothingToUndo)
    expect(world.view).toBeNull()
  })

  test("the load text shows after 150 ms", async () => {
    const world = new World()
    const read = Promise.withResolvers<never>()
    const { sessions } = world.host
    if (sessions) sessions.records = () => read.promise
    const open = world.press("EscapeEscape")
    expect(world.view).toBeNull()
    await world.pass(150)
    expect(world.view?.title.text).toContain(copy.loading)
    read.reject(new Error("stop"))
    await open
  })

  const ESC_TEXT = [
    "editor.footer.set",
    { owner: "history-edit", source: "history-edit", lines: [], escHint: copy.escAgain },
  ] as const

  test("the first key gives the CLI the text for the first Esc, one time", async () => {
    const world = new World()
    await world.keys("a", "b")
    expect(world.emitted).toEqual([[...ESC_TEXT]])
  })

  test("the first editor text gives it too: a letter is not a key of the hook", async () => {
    const world = new World()
    await world.type("a draft")
    expect(world.emitted).toEqual([[...ESC_TEXT]])
    await world.press("Enter")
    expect(world.emitted).toHaveLength(1)
  })

  test("with the switch off, the first editor text gives nothing", async () => {
    const world = new World()
    world.wish = "0"
    world.flow.onBufferChanged(world.ctx, "a draft")
    expect(world.emitted).toEqual([])
  })

  test("must 7: a strip text has 400 characters at most", async () => {
    const world = new World([...shortSession(), reply("y".repeat(5000), { ts: at("11:15") })])
    await world.open()
    const texts = world.view?.strip.flatMap((row) => row.parts.map((part) => part.text.length))
    expect(Math.max(...(texts ?? []))).toBe(400)
  })
})

describe("a harness block of an old session, with no mark and no origin", () => {
  const openList = async (sideband?: SidebandApi) => {
    const tags = await pluginSideband()
    const world = new World([...shortSession(), user("old", tags.render("turn-aborted"))])
    const ctx = { ...world.ctx, argv: "", ...(sideband && { sideband }) }
    await world.flow.onCommand(ctx, "rewind")
    // The next calls have no `sideband`: the flow keeps the one of the command.
    await world.turnEnd()
    const ids = world.view?.rows?.map((row) => ("id" in row ? row.id : row.kind))
    return { ids, warnings: world.warnings }
  }

  test("with the sideband API it is not a typed row", async () => {
    const { ids, warnings } = await openList(await pluginSideband())
    expect(ids).toContain("p9")
    expect(ids).not.toContain("old")
    expect(warnings).toEqual([])
  })

  test("with no sideband API the list still opens, and it is a typed row", async () => {
    const { ids, warnings } = await openList()
    expect(ids).toContain("old")
    expect(warnings).toEqual([])
  })
})

describe("must 5: the model window", () => {
  const usage = { input_tokens: 50_000, output_tokens: 0 }
  const records = [
    ...shortSession(),
    { kind: "compact", ts: at("11:13"), replacementMessages: [] },
    reply("after", { ts: at("11:14"), usage }),
  ]
  records.splice(
    1,
    0,
    reply("first", { ts: at("09:00"), usage: { ...usage, input_tokens: 80_000 } }),
  )

  test("the host knows the model: the percents show", async () => {
    const world = new World(records)
    const asked: string[][] = []
    world.host.models = {
      find: () => undefined,
      findForProvider: (model: string, provider: string) => {
        asked.push([model, provider])
        return { capabilities: { contextWindow: 100_000 } } as never
      },
    }
    await world.open()
    expect(asked).toEqual([["sample", "test"]])
    expect(JSON.stringify(world.view?.strip)).toContain("context goes up: 50% to")
  })

  test("no model source: no percent", async () => {
    const world = new World(records)
    await world.open()
    expect(JSON.stringify(world.view?.strip)).not.toContain("%")
  })
})

describe("must 8: a text that starts with /", () => {
  test("an unknown /word text is a prompt when the host gives the names", async () => {
    const world = await stagedWorld()
    world.commands = ["model", "undo"]
    await world.type("/deploy to staging")
    expect(await world.press("Enter")).toBe(true)
    expect(world.results).toEqual([{ kind: "expand", prompt: "/deploy to staging" }])
  })

  test("a registered command goes to the CLI, and nothing is removed", async () => {
    const world = await stagedWorld()
    world.commands = ["model", "undo"]
    await world.type("/model")
    expect(await world.press("Enter")).toBe(false)
    expect(world.rewinds).toEqual([])
  })
})

describe("a command typed in the editor of the flow", () => {
  /** The CLI gets the Enter, clears the editor, tells the new text and runs the command. */
  async function send(world: World, name: "rewind" | "undo"): Promise<void> {
    await world.type(`/${name}`)
    expect(await world.press("Enter")).toBe(false)
    await world.type("")
    await world.command(name)
  }

  test("staged: the stage is dropped, the list opens, and the draft is the draft of the list", async () => {
    const world = await stagedWorld()
    await send(world, "rewind")
    expect(world.view?.rows?.length).toBeGreaterThan(0)
    await world.pass(300)
    await world.press("Enter")
    expect(world.view?.draftRow).toBe("my draft")
    expect(world.rewinds).toEqual([])
  })

  test("waiting: the draft comes back, and /undo opens on the removed chat with it", async () => {
    const world = new World()
    await world.open()
    await world.keys("ArrowRight", "ArrowDown", "Enter")
    await send(world, "undo")
    expect(world.view?.rows?.[world.view.selected ?? 0]).toMatchObject({ kind: "removed" })
    await world.keys("ArrowDown", "Enter")
    expect(world.view?.draftRow).toBe("my draft")
  })

  /** The slash menu takes the Enter and runs the command. The text stays in the editor. */
  async function pick(world: World, text: string, name: "rewind" | "undo"): Promise<void> {
    await world.type(text)
    await world.press("Enter")
    await world.command(name)
  }

  test("from the slash menu, closed: the command text goes before the panel saves the draft", async () => {
    const world = new World()
    await pick(world, "/rew", "rewind")
    expect(world.buffer).toBe("")
    const channels = world.channels()
    const cleared = channels.indexOf("editor.buffer.set")
    expect(cleared).toBeGreaterThan(-1)
    expect(cleared).toBeLessThan(channels.indexOf("editor.overlay.open"))
  })

  test("from the slash menu, waiting: the command text does not go into the draft", async () => {
    const world = new World()
    await world.open()
    await world.keys("ArrowRight", "ArrowDown", "Enter")
    await pick(world, "/undo", "undo")
    expect(world.buffer).toBe("")
    expect(world.view?.rows?.[world.view.selected ?? 0]).toMatchObject({ kind: "removed" })
    await world.keys("ArrowDown", "Enter")
    expect(world.view?.draftRow).toBe("my draft")
  })

  test("closed: the text of the command is not a draft", async () => {
    const world = new World()
    await send(world, "rewind")
    await world.press("Enter")
    expect(world.view?.draftRow).toBeUndefined()
  })
})

describe("must 9: the 3 facts", () => {
  test("each fact alone turns the flow off", async () => {
    const world = new World()
    expect(world.flow.flowOn(world.ctx)).toBe(false)
    await world.press("a")
    expect(world.flow.flowOn(world.ctx)).toBe(true)
    world.wish = "0"
    expect(world.flow.flowOn(world.ctx)).toBe(false)
    world.wish = "1"
    const { rewind: _, ...old } = world.host.sessionsWrite
    expect(world.flow.flowOn({ host: { sessionsWrite: old } })).toBe(false)
    expect(world.flow.flowOn({})).toBe(false)
    delete world.facts.panel
    await world.press("a")
    expect(world.flow.flowOn(world.ctx)).toBe(false)
  })
})
