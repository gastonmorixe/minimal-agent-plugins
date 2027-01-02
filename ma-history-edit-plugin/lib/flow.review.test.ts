/** The cases of the final review: false counts after an undo, lost text, and a failed read. */
import { describe, expect, test } from "bun:test"

import { copy } from "./copy.ts"
import { World } from "./flow.fixture.ts"
import { at, type Raw, shortSession } from "./index.fixture.ts"
import type { RewindMarkerData } from "./panel-types.ts"
import type { RemovedChatInfo } from "./rewind-types.ts"

const SAVED = "3f9a1c2e-backup-01"

/** The chat that "Rewind and stop" at prompt 6 removed. */
const removedRow: RemovedChatInfo = {
  removedChatId: SAVED,
  by: "rewind",
  at: at("11:18"),
  prompts: 4,
  replies: 4,
  toolCalls: 61,
  firstTs: at("10:15"),
  lastTs: at("11:12"),
  firstNumber: 6,
  lastNumber: 9,
  backupSid: SAVED,
  backupOfSid: "3f9a1c2e",
}

/** After "Rewind and stop" and `/undo`: core hides the row of the empty try. */
function undoneWorld(): World {
  const restore = {
    kind: "history_restore",
    ts: at("11:19"),
    restoredFrom: SAVED,
    savedAs: "3f9a1c2e-backup-02",
  }
  const world = new World([...shortSession(), restore])
  world.removed = [removedRow]
  return world
}

const stripText = (world: World): string =>
  (world.view?.strip ?? [])
    .map((row) => `${row.label ?? ""} ${row.parts.map((part) => part.text).join(" · ")}`)
    .join("\n")

const lastMarker = (world: World): RewindMarkerData => {
  const views = world.emitted.flatMap(([, payload]) => (payload as Raw).panel ?? [])
  return (views.at(-1) as { marker: RewindMarkerData }).marker
}

describe("the counts after Rewind and stop and an undo", () => {
  test("nothing came after the undo: the strip, the marker and the note say so", async () => {
    const world = undoneWorld()
    await world.command("undo")
    expect(stripText(world)).toContain("nothing. You sent no prompt after the undo.")
    expect(stripText(world)).toContain("all files, as they are now")
    expect(stripText(world)).not.toMatch(/9 prompts|9 replies|85 tool calls|edited after/)

    await world.press("Enter")
    expect(world.undos).toHaveLength(1)
    const [input] = world.undos
    // The rule of core: the tail after the last audit record.
    expect(input?.expect).toEqual({ tailRecords: 0, lastTs: null })
    expect(input?.removed?.counts).toMatchObject({ prompts: 0, replies: 0, toolCalls: 0 })
    expect(input?.note?.filesThatStay).toEqual([])
    expect(input?.note?.text).not.toContain("These files")
    const marker = lastMarker(world)
    expect(marker.rows[1]?.text).toBe("nothing. You sent no prompt after the undo.")
    expect(marker.tail).toBeUndefined()
  })

  test("one prompt came after the undo: only that prompt goes away", async () => {
    const world = undoneWorld()
    world.addPrompt("x1", "one more")
    await world.command("undo")
    expect(stripText(world)).toContain(": 1 prompt · 1 reply. It is saved first.")
    await world.press("Enter")
    expect(world.undos[0]?.expect).toEqual({ tailRecords: 2, lastTs: at("11:21") })
    expect(world.undos[0]?.removed?.counts).toMatchObject({
      prompts: 1,
      replies: 1,
      firstNumber: 10,
      lastNumber: 10,
    })
  })

  test("the restored chat in the group of older chats: not the full chat", async () => {
    const world = undoneWorld()
    const id = "3f9a1c2e-backup-02"
    world.removed = [{ ...removedRow, removedChatId: id, backupSid: id, by: "undo" }, removedRow]
    world.addPrompt("x1", "one more")
    await world.command("undo")
    await world.keys("ArrowDown", "Enter")
    expect(world.view?.rows?.[world.view.selected ?? 0]).toMatchObject({ id: SAVED })
    expect(stripText(world)).toContain("your try of ")
    expect(stripText(world)).toContain(": 1 prompt · 1 reply")
    expect(stripText(world)).not.toContain(copy.yourChatNow)
  })
})

describe("text typed while a running turn stops", () => {
  /** A changed text on prompt 9, and the 2 `Enter` with a running turn. The act does not start. */
  async function stopping(): Promise<World> {
    const world = new World()
    world.facts.turnRunning = true
    await world.open()
    await world.press("Enter")
    await world.type("a new text")
    world.dropLines = true
    await world.keys("Enter", "Enter")
    expect(world.view?.keyRow.busy).toBe(copy.stopping)
    return world
  }

  test("the keys are off during the act, so no letter goes into the editor", async () => {
    const world = await stopping()
    expect(world.keysMode).toBe("panel")
    expect(await world.press("x")).toBe(true)
  })

  test("after a failure, the editor has the keys and the text again", async () => {
    const world = await stopping()
    await world.pass(15_000)
    expect(world.view?.title.text).toBe(copy.errorBusy("rewind"))
    expect(world.keysMode).toBe("editor")
    expect(world.buffer).toBe("a new text")
    world.dropLines = false
    await world.keys("Enter", "Enter")
    expect(world.results).toEqual([{ kind: "expand", prompt: "a new text" }])
  })
})

describe("the removed chats cannot be read", () => {
  const UNREAD = "⚠ The removed chats could not be read. Try /undo again."

  test("a throw: /undo says it, and the list stays open on the newest prompt", async () => {
    const world = new World()
    world.host.sessionsWrite.removedChats = () => Promise.reject(new Error("no sidecar"))
    await world.command("undo")
    expect(world.view?.title).toEqual({ text: UNREAD, tone: "warn" })
    expect(world.view?.rows?.[world.view.selected ?? 0]).toMatchObject({ id: "p9" })
    expect(world.hint).toBe("")
    expect(world.warnings).toEqual(["removedChats failed: no sidecar"])
    // The next key shows the normal title, and an Enter only puts the prompt in the editor.
    await world.press("ArrowDown")
    expect(world.view?.title.text).toStartWith("Rewind · 8/9")
    await world.press("Enter")
    expect(world.undos).toEqual([])
    expect(world.rewinds).toEqual([])
  })

  test("a later read that is good shows the removed chat and the normal title", async () => {
    const world = new World()
    world.removed = [removedRow]
    const { removedChats } = world.host.sessionsWrite
    world.host.sessionsWrite.removedChats = () => Promise.reject(new Error("no sidecar"))
    await world.command("undo")
    expect(world.view?.title.text).toBe(UNREAD)
    world.host.sessionsWrite.removedChats = removedChats
    await world.turnEnd()
    expect(world.view?.title.text).toStartWith("Rewind · 9/9")
    await world.press("ArrowUp")
    expect(world.view?.rows?.[world.view.selected ?? 0]).toMatchObject({ id: SAVED })
  })

  test("a late read: the list opens after 2 seconds with the same text", async () => {
    const world = new World()
    world.host.sessionsWrite.removedChats = () => new Promise(() => {})
    const open = world.command("undo")
    await world.pass(1999)
    expect(world.view?.title.text).toContain(copy.loading)
    await world.pass(1)
    await open
    expect(world.view?.title.text).toBe(UNREAD)
  })

  test("no prompt and no list: the hint has the true reason", async () => {
    const world = new World([])
    world.host.sessionsWrite.removedChats = () => Promise.reject(new Error("no sidecar"))
    await world.command("undo")
    expect(world.view).toBeNull()
    expect(world.hint).toBe(UNREAD)
  })

  test("Esc Esc shows the prompts with the normal title", async () => {
    const world = new World()
    world.host.sessionsWrite.removedChats = () => Promise.reject(new Error("no sidecar"))
    await world.open()
    expect(world.view?.title.text).toStartWith("Rewind · 9/9")
  })

  test("a failed read during an undo does not say that the chat is gone", async () => {
    const world = new World()
    world.removed = [removedRow]
    world.facts.turnRunning = true
    await world.press("a")
    await world.command("undo")
    world.beforeAct = () => {
      world.host.sessionsWrite.removedChats = () => Promise.reject(new Error("no sidecar"))
    }
    await world.keys("Enter", "Enter")
    // Core reads its own list and has the last word.
    expect(world.undos).toMatchObject([{ removedChatId: SAVED }])
    expect(world.emitted.some(([, sent]) => JSON.stringify(sent).includes("is not there"))).toBe(
      false,
    )
  })
})
