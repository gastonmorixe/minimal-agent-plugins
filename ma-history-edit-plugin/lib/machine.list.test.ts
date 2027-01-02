/** U-PLG-03 and U-PLG-07, machine part: the rows of spec 6.2 for the list (S1, S1f, S1r), and its window. */
import { describe, expect, test } from "bun:test"

import {
  actions,
  asActions,
  asCommitting,
  asList,
  asStaged,
  COMPACTING,
  FACTS,
  feed,
  gone,
  key,
  LATER,
  lines,
  onRemoved,
  openList,
  prompt,
  sample,
  staged,
  step,
  TURN,
} from "./machine.fixture.ts"
import { listSize, windowTop } from "./machine.ts"
import type { ListState, State } from "./rewind-types.ts"
import { OLDER_ROW_ID } from "./rewind-types.ts"
import { listItems } from "./view.ts"

describe("6.2 S1 list", () => {
  test("S1, S1f | ↓ ↑ Home End PageUp PageDown: the selection moves and stops at the ends", () => {
    const list = openList()
    const at = (keys: string[]) => asList(feed(list, keys).state).selectedId
    expect(at(["ArrowDown"])).toBe("u8")
    expect(at(["ArrowUp"])).toBe("u9")
    expect(at(["End"])).toBe("u1")
    expect(at(["End", "ArrowDown"])).toBe("u1")
    expect(at(["End", "Home"])).toBe("u9")
    expect(at(["PageDown"])).toBe("u4")
    expect(at(["PageDown", "PageUp"])).toBe("u9")
    expect(feed(list, ["ArrowDown"]).last).toEqual([{ do: "halt" }, { do: "paint" }])
  })

  test("S1 | ↓: jumps over a compaction row", () => {
    const index = { ...sample(), compactions: [{ ts: "2027-01-01T10:18:40Z", beforeEntry: 9 }] }
    const list = openList(index)
    expect(listItems(list).map((row) => row.id)).toEqual([
      "u9",
      null,
      "u8",
      "u7",
      "u6",
      "u5",
      "u4",
      "u3",
      "u2",
      "u1",
    ])
    expect(asList(feed(list, ["ArrowDown"]).state).selectedId).toBe("u8")
    expect(asList(feed(list, ["ArrowDown", "ArrowUp"]).state).selectedId).toBe("u9")
  })

  test("S1 | letter: the filter, with no case difference", () => {
    const { state, last } = feed(openList(), ["a", "u", "t", "h"])
    expect(asList(state)).toMatchObject({ filter: "auth", selectedId: "u3" })
    expect(last).toEqual([{ do: "halt" }, { do: "paint" }])
  })

  test("S1 | digit that is a prompt number: selects it and keeps all rows", () => {
    const list = asList(feed(openList(), ["6"]).state)
    expect(list).toMatchObject({ filter: "6", selectedId: "u6" })
    expect(listItems(list)).toHaveLength(9)
    const none = asList(feed(openList(), ["4", "2"]).state)
    expect(none.filter).toBe("42")
    expect(listItems(none)).toHaveLength(0)
  })

  test("S1 | a space first selects nothing, and a paste gives its first line, 64 characters maximum", () => {
    expect(asList(feed(openList(), [" "]).state).filter).toBe("")
    const pasted = feed(openList(), [key("Paste", "", `Auth\n${"x".repeat(99)}`)]).state
    expect(asList(pasted)).toMatchObject({ filter: "Auth", selectedId: "u3" })
    const long = feed(openList(), [key("Paste", "", "y".repeat(99))]).state
    expect(asList(long).filter).toHaveLength(64)
  })

  test("S1f | Backspace: removes one character, and an empty filter is S1", () => {
    const filtered = feed(openList(), ["a", "u"]).state
    expect(asList(feed(filtered, ["Backspace"]).state).filter).toBe("a")
    const empty = asList(feed(filtered, ["Backspace", "Backspace"]).state)
    expect(empty).toMatchObject({ filter: "", selectedId: "u3" })
    expect(feed(empty, ["Backspace"]).state).toEqual(empty)
  })

  test("S1f | Esc: clears the filter and keeps the selection", () => {
    const { state, last } = feed(openList(), ["a", "u", "Escape"])
    expect(asList(state)).toMatchObject({ kind: "list", filter: "", selectedId: "u3" })
    expect(last).toEqual([{ do: "halt" }, { do: "paint" }])
    expect(asList(feed(openList(), ["6", "Escape"]).state)).toMatchObject({
      filter: "",
      selectedId: "u6",
    })
  })

  test("S1, S1f | Tab: flips showAll and keeps the selection", () => {
    const all = asList(feed(openList(), ["ArrowDown", "Tab"]).state)
    expect(all).toMatchObject({ showAll: true, selectedId: "u8" })
    expect(listItems(all).map((row) => row.id)).toContain("n6")
    const onNote = asList(feed(all, ["ArrowDown", "ArrowDown"]).state)
    expect(onNote.selectedId).toBe("n6")
    expect(asList(feed(onNote, ["Tab"]).state)).toMatchObject({ showAll: false, selectedId: "u6" })
  })

  test("S1, S1r, S2, S3, S3q | Enter | E2: Enter is off", () => {
    const list = openList(sample(9, 3))
    const states: State[] = [
      gone(list),
      gone(onRemoved(3)),
      gone({ ...list, olderOpen: true, selectedId: "s-backup-02" }),
      gone({ ...list, selectedId: OLDER_ROW_ID }),
      { ...actions(), error: "gone" },
      { ...actions(), action: 1, error: "gone" },
      { ...staged(), error: "gone" },
      { ...staged(), error: "gone", question: "same" },
    ]
    for (const state of states) {
      for (const facts of [FACTS, TURN]) {
        expect(step(state, key("Enter", "new text"), facts, LATER)).toEqual({
          state,
          effects: [{ do: "halt" }],
        })
      }
    }
  })

  test("S1, S1f | Enter | a prompt: staged, nothing is removed", () => {
    const { state, last } = feed(openList(), ["ArrowDown", "Enter"])
    expect(asStaged(state)).toMatchObject({
      targetId: "u8",
      original: "prompt 8",
      question: null,
      mode: "send",
    })
    expect(last).toEqual([
      { do: "halt" },
      { do: "overlay", keys: "editor" },
      { do: "buffer", text: "prompt 8" },
      { do: "paint" },
    ])
    const filtered = asStaged(feed(openList(), ["a", "u", "Enter"]).state)
    expect(filtered).toMatchObject({ targetId: "u3", from: { filter: "", selectedId: "u3" } })
  })

  test("S1 | Enter | a not-typed row: staged on that record", () => {
    const { state, all } = feed(openList(), ["Tab", "ArrowDown", "ArrowDown", "ArrowDown", "Enter"])
    expect(asStaged(state)).toMatchObject({ targetId: "n6", original: "report 6" })
    expect(lines(all)).toEqual([])
  })

  test("S1f | Enter | no result row: nothing", () => {
    const none = feed(openList(), ["z", "z"]).state
    expect(step(none, key("Enter"), FACTS, LATER)).toEqual({
      state: none,
      effects: [{ do: "halt" }],
    })
  })

  test("S1 | Enter | the row L8: the group opens on its first row", () => {
    const list = asList(feed(onRemoved(3), ["ArrowDown"]).state)
    expect(list.selectedId).toBe(OLDER_ROW_ID)
    const { state, effects } = step(list, key("Enter"), FACTS, LATER)
    expect(asList(state)).toMatchObject({ olderOpen: true, selectedId: "s-backup-02" })
    expect(effects).toEqual([{ do: "halt" }, { do: "paint" }])
  })

  test("S1, S1r | Enter | a removed chat row, a compaction runs: no call", () => {
    for (const list of [
      onRemoved(),
      { ...onRemoved(3), olderOpen: true, selectedId: "s-backup-02" },
    ]) {
      const { state, effects } = step(list, key("Enter"), COMPACTING, LATER)
      expect(state.kind).toBe("list")
      expect(effects).toEqual([{ do: "halt" }, { do: "paint" }])
    }
  })

  test("S1, S1r | Enter | a removed chat row, no turn: the undo of that row", () => {
    const { state, effects } = step(onRemoved(), key("Enter"), FACTS, LATER)
    expect(asCommitting(state)).toMatchObject({ act: "undo", token: LATER, stopping: false })
    expect(effects).toEqual([
      { do: "halt" },
      { do: "paint" },
      { do: "run", line: "/history-edit undo 1000 s-backup-01" },
    ])
    const group = feed(onRemoved(3), ["ArrowDown", "Enter", "ArrowDown", "Enter"])
    expect(lines(group.all)).toEqual(["/history-edit undo 1000 s-backup-01"])
  })

  test("S1, S1r | Enter | a removed chat row, a turn runs: one question, then stop-turn", () => {
    const asked = step(onRemoved(), key("Enter"), TURN, LATER)
    expect(asList(asked.state).question).toBe("undo-turn")
    expect(lines(asked.effects)).toEqual([])
    const done = step(asked.state, key("Enter"), TURN, LATER)
    expect(asCommitting(done.state)).toMatchObject({ act: "undo", stopping: true })
    expect(lines(done.effects)).toEqual(["/history-edit undo 1000 s-backup-01 stop-turn"])
    for (const name of ["Escape", "x", "ArrowDown"]) {
      const back = step(asked.state, key(name), TURN, LATER)
      expect(asList(back.state)).toMatchObject({
        question: null,
        selectedId: "s-backup-01",
        filter: "",
      })
      expect(lines(back.effects)).toEqual([])
    }
  })

  test("S1r | ↓ ↑ Home End: the selection moves in the group", () => {
    const group = asList(feed(onRemoved(3), ["ArrowDown", "Enter"]).state)
    const at = (keys: string[]) => asList(feed(group, keys).state).selectedId
    expect(at(["ArrowDown"])).toBe("s-backup-01")
    expect(at(["ArrowDown", "ArrowDown"])).toBe("s-backup-01")
    expect(at(["ArrowDown", "ArrowUp", "ArrowUp"])).toBe("s-backup-02")
    expect(at(["End"])).toBe("s-backup-01")
    expect(at(["End", "Home"])).toBe("s-backup-02")
  })

  test("S1r | Esc, ←: back to the row L8, also under 250 ms", () => {
    const group = asList(feed(onRemoved(3), ["ArrowDown", "Enter"]).state)
    for (const name of ["Escape", "ArrowLeft"]) {
      const { state, effects } = step(group, key(name), FACTS, 100)
      expect(asList(state)).toMatchObject({ olderOpen: false, selectedId: OLDER_ROW_ID })
      expect(effects).toEqual([{ do: "halt" }, { do: "paint" }])
    }
  })

  test("S1r | letter, digit, space, paste, Tab, →: nothing", () => {
    const group = asList(feed(onRemoved(3), ["ArrowDown", "Enter"]).state)
    for (const event of ["a", "6", " ", "Tab", "ArrowRight", key("Paste", "", "auth")]) {
      expect(feed(group, [event])).toMatchObject({ state: group, last: [{ do: "halt" }] })
    }
  })

  test("S1, S1f | → | a prompt: the actions, A0 first", () => {
    const { state, last } = feed(openList(), ["ArrowDown", "ArrowRight"])
    expect(asActions(state)).toMatchObject({
      action: 0,
      question: null,
      error: null,
      from: { selectedId: "u8" },
    })
    expect(last).toEqual([{ do: "halt" }, { do: "paint" }])
    expect(asActions(feed(openList(), ["a", "u", "ArrowRight"]).state).from).toMatchObject({
      filter: "",
      selectedId: "u3",
    })
  })

  test("S1 | → | a not-typed row, a removed chat row or the row L8: nothing", () => {
    const onNote = feed(openList(), ["Tab", "ArrowDown", "ArrowDown", "ArrowDown"]).state
    const onOlder = feed(onRemoved(3), ["ArrowDown"]).state
    for (const state of [onNote, onRemoved(), onOlder]) {
      expect(step(state, key("ArrowRight"), FACTS, LATER)).toEqual({
        state,
        effects: [{ do: "halt" }],
      })
    }
  })

  test("S1, S1r, S2, S3 with E2 | Esc: a new read, and the staged text goes to kept", () => {
    const list = openList()
    const group: ListState = {
      ...openList(sample(9, 3)),
      olderOpen: true,
      selectedId: "s-backup-02",
    }
    for (const state of [gone(list), gone(group), { ...actions(), error: "gone" as const }]) {
      const done = step(state, key("Escape"), FACTS, LATER)
      expect(done.state).toMatchObject({
        kind: "loading",
        openOn: "newest",
        keys: [],
        draft: { text: "my draft" },
      })
      expect(done.effects).toEqual([{ do: "halt" }, { do: "read" }, { do: "paint" }])
    }
    const done = step({ ...staged(), error: "gone" }, key("Escape", "my new text"), FACTS, LATER)
    // The target is gone, so the text stays as the draft (RW-117).
    expect(done.state).toMatchObject({ kind: "loading", draft: { text: "my new text\nmy draft" } })
    expect(done.state.kind === "loading" && done.state.kept.get("u9")).toBe("my new text")
    expect(done.effects).toEqual([
      { do: "halt" },
      { do: "close", draft: "keep" },
      { do: "buffer", text: "my new text\nmy draft" },
      { do: "overlay", keys: "panel" },
      { do: "read" },
      { do: "paint" },
    ])
  })

  test("S1 | Esc | no question: S0, the draft is back, kept stays", () => {
    const kept = new Map([["u3", "an edit"]])
    const { state, effects } = step({ ...openList(), kept }, key("Escape"), FACTS, LATER)
    expect(state).toEqual({ kind: "closed", kept })
    expect(effects).toEqual([{ do: "halt" }, { do: "close", draft: "restore" }])
  })
})

describe("the list window (6.2 note 4)", () => {
  test("the list has 5 rows, and 3 under 20 terminal rows", () => {
    expect(listSize(FACTS)).toBe(5)
    expect(listSize({ ...FACTS, rows: 20 })).toBe(5)
    expect(listSize({ ...FACTS, rows: 19 })).toBe(3)
  })

  test("the window moves only when the selection would leave its context row", () => {
    expect(windowTop(0, 0, 9, 5)).toBe(0)
    expect(windowTop(0, 3, 9, 5)).toBe(0)
    expect(windowTop(0, 4, 9, 5)).toBe(1)
    expect(windowTop(4, 8, 9, 5)).toBe(4)
    expect(windowTop(4, 4, 9, 5)).toBe(3)
    expect(windowTop(4, 0, 9, 5)).toBe(0)
    expect(windowTop(2, 1, 3, 5)).toBe(0)
  })

  test("the machine keeps top: it scrolls with the selection", () => {
    const tops = (keys: string[]) => asList(feed(openList(), keys).state).top
    expect(tops([])).toBe(0)
    expect(tops(["ArrowDown", "ArrowDown", "ArrowDown"])).toBe(0)
    expect(tops(["ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown"])).toBe(1)
    expect(tops(["End"])).toBe(4)
    expect(tops(["End", "ArrowUp", "ArrowUp", "ArrowUp"])).toBe(4)
    expect(tops(["End", "ArrowUp", "ArrowUp", "ArrowUp", "ArrowUp"])).toBe(3)
  })

  test("a number jump puts the row in the middle, and Esc keeps it on the same screen row", () => {
    const jump = asList(feed(openList(), ["5"]).state)
    expect(jump).toMatchObject({ selectedId: "u5", top: 2 })
    expect(asList(feed(jump, ["Escape"]).state)).toMatchObject({
      selectedId: "u5",
      top: 2,
      filter: "",
    })
    const short = asList(
      feed(openList(sample(), "", { ...FACTS, rows: 15 }), ["5"], { ...FACTS, rows: 15 }).state,
    )
    expect(short.top).toBe(3)
  })

  test("Esc in a text filter keeps the prompt on its screen row when possible, else in the middle", () => {
    const index = {
      ...sample(),
      entries: sample().entries.map((e) => (e.id === "u5" ? prompt(5, "auth again") : e)),
    }
    const cleared = asList(feed(openList(index), ["a", "u", "ArrowDown", "Escape"]).state)
    expect(cleared).toMatchObject({ selectedId: "u3", filter: "", top: 4 })
    const first = asList(feed(openList(index), ["a", "u", "Escape"]).state)
    expect(first).toMatchObject({ selectedId: "u5", top: 2 })
  })
})
