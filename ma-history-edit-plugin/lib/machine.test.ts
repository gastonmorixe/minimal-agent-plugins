/** U-PLG-03 and U-PLG-04, machine part: the closed, load and waiting states, each state, and the rules of the vote. */
import { describe, expect, test } from "bun:test"

import { copy } from "./copy.ts"
import {
  actions,
  asActions,
  asList,
  asStaged,
  CLOSED,
  FACTS,
  fail,
  feed,
  key,
  LATER,
  lines,
  NEWEST_REMOVED,
  names,
  onRemoved,
  openList,
  sample,
  staged,
  TURN,
} from "./machine.fixture.ts"
import { step } from "./machine.ts"
import type { State } from "./rewind-types.ts"
import { OLDER_ROW_ID } from "./rewind-types.ts"
import { listItems } from "./view.ts"

describe("6.2 S0 closed", () => {
  test("S0 | EscapeEscape: loading, the draft is saved, the read starts", () => {
    const { state, effects } = step(CLOSED, key("EscapeEscape", "my draft"), FACTS, 5)
    expect(state).toMatchObject({
      kind: "loading",
      draft: { text: "my draft", cursor: 8 },
      openOn: "newest",
      openedAt: 5,
      keys: [],
    })
    expect(effects).toEqual([{ do: "halt" }, { do: "overlay", keys: "panel" }, { do: "read" }])
  })

  test("S0 | /rewind: loading with an empty draft", () => {
    const { state, effects } = step(CLOSED, { type: "command", name: "rewind" }, FACTS, 5)
    expect(state).toMatchObject({
      kind: "loading",
      draft: { text: "", cursor: 0 },
      openOn: "newest",
    })
    expect(effects).toEqual([{ do: "overlay", keys: "panel" }, { do: "read" }])
  })

  test("S0 | /undo: loading with openOn removed", () => {
    const { state } = step(CLOSED, { type: "command", name: "undo" }, FACTS, 5)
    expect(state).toMatchObject({ kind: "loading", openOn: "removed" })
  })

  test("S0, waiting | Enter on a text with more words: not a command, not halted", () => {
    for (const name of ["Enter", "Escape", "x", "ArrowUp"]) {
      expect(step(CLOSED, key(name, "/undo the last change"), FACTS, 5)).toEqual({
        state: CLOSED,
        effects: [],
      })
    }
  })
})

describe("6.2 loading", () => {
  const loading = (openOn: "rewind" | "undo" = "rewind") =>
    step(CLOSED, { type: "command", name: openOn }, FACTS, 0).state

  test("loading | read done | openOn removed and no removed chat: S0 and the hint", () => {
    const { state, effects } = step(loading("undo"), { type: "loaded", index: sample() }, FACTS, 10)
    expect(state.kind).toBe("closed")
    expect(effects).toEqual([
      { do: "close", draft: "restore" },
      { do: "hint", text: copy.nothingToUndo, ms: 2000 },
    ])
  })

  test("loading | read done | a prompt: the list on the newest prompt", () => {
    const { state, effects } = step(loading(), { type: "loaded", index: sample(9, 3) }, FACTS, 10)
    expect(asList(state)).toMatchObject({
      selectedId: "u9",
      filter: "",
      showAll: false,
      olderOpen: false,
    })
    expect(effects).toEqual([{ do: "paint" }])
  })

  test("loading | read done | openOn removed, or no prompt: the newest removed chat", () => {
    const undo = step(loading("undo"), { type: "loaded", index: sample(9, 3) }, FACTS, 10)
    expect(asList(undo.state).selectedId).toBe(NEWEST_REMOVED)
    expect(asList(undo.state).olderOpen).toBe(false)
    const empty = step(loading(), { type: "loaded", index: sample(0, 1) }, FACTS, 10)
    expect(asList(empty.state).selectedId).toBe("s-backup-01")
  })

  test("loading | read done | no prompt and no removed chat: S0 and hint L6", () => {
    const { state, effects } = step(loading(), { type: "loaded", index: sample(0) }, FACTS, 10)
    expect(state.kind).toBe("closed")
    expect(effects).toEqual([
      { do: "close", draft: "restore" },
      { do: "hint", text: copy.nothingToRewind, ms: 2000 },
    ])
  })

  test("loading | 150 ms timer: paint", () => {
    const start = loading()
    expect(step(start, { type: "timer150" }, FACTS, 150)).toEqual({
      state: start,
      effects: [{ do: "paint" }],
    })
  })

  test("loading, S1 | Esc | fewer than 250 ms after the open: ignored", () => {
    const start = loading()
    expect(step(start, key("Escape"), FACTS, 249)).toEqual({
      state: start,
      effects: [{ do: "halt" }],
    })
    const list = asList(step(start, { type: "loaded", index: sample() }, FACTS, 10).state)
    expect(step(list, key("Escape"), FACTS, 249)).toEqual({
      state: list,
      effects: [{ do: "halt" }],
    })
  })

  test("loading | Esc: S0, the draft is back", () => {
    const { state, effects } = step(loading(), key("Escape"), FACTS, 250)
    expect(state.kind).toBe("closed")
    expect(effects).toEqual([{ do: "halt" }, { do: "close", draft: "restore" }])
  })

  test("loading | other key: stored, and it acts after the read", () => {
    const stored = feed(loading(), ["ArrowDown", "ArrowDown", "ArrowDown"], FACTS, 20)
    expect(stored.state).toMatchObject({
      kind: "loading",
      keys: ["ArrowDown", "ArrowDown", "ArrowDown"],
    })
    expect(stored.all).toEqual([{ do: "halt" }, { do: "halt" }, { do: "halt" }])
    const { state } = step(stored.state, { type: "loaded", index: sample() }, FACTS, 30)
    expect(asList(state).selectedId).toBe("u6")
  })

  test("loading | stored digits and Enter act at once after the read", () => {
    const stored = feed(loading(), ["6", "Enter"], FACTS, 20).state
    const { state, effects } = step(stored, { type: "loaded", index: sample() }, FACTS, 30)
    expect(asStaged(state).targetId).toBe("u6")
    expect(effects).toContainEqual({ do: "buffer", text: "prompt 6" })
    expect(names(effects)).not.toContain("halt")
  })

  test("loading | stored keys never run an act", () => {
    const stored = feed(loading(), ["Enter", "Enter", "Enter", "Enter"], FACTS, 20).state
    const { state, effects } = step(stored, { type: "loaded", index: sample() }, FACTS, 30)
    expect(asStaged(state).question).toBe("same")
    expect(lines(effects)).toEqual([])
  })
})

describe("6.2 waiting", () => {
  const waiting: State = {
    kind: "waiting",
    draft: { text: "my draft", cursor: 3 },
    kept: new Map(),
    number: 9,
  }

  test("waiting | Esc Esc: loading, the draft is the editor text, a new line and the waiting draft", () => {
    const { state, effects } = step(waiting, key("EscapeEscape", "prompt 9"), FACTS, LATER)
    expect(state).toMatchObject({
      kind: "loading",
      openOn: "newest",
      draft: { text: "prompt 9\nmy draft" },
    })
    expect(effects).toEqual([
      { do: "halt" },
      { do: "close", draft: "keep" },
      { do: "buffer", text: "prompt 9\nmy draft" },
      { do: "overlay", keys: "panel" },
      { do: "read" },
    ])
  })

  test("waiting | /rewind, /undo: loading, the draft is the waiting draft only", () => {
    const { state, effects } = step(waiting, { type: "command", name: "undo" }, FACTS, LATER)
    expect(state).toMatchObject({
      kind: "loading",
      openOn: "removed",
      draft: { text: "my draft", cursor: 3 },
    })
    expect(effects).toEqual([
      { do: "close", draft: "restore" },
      { do: "overlay", keys: "panel" },
      { do: "read" },
    ])
  })

  test("waiting | any other key: not halted", () => {
    for (const name of ["Enter", "Escape", "x", "ArrowUp", "Tab"]) {
      expect(step(waiting, key(name, "text"), FACTS, LATER)).toEqual({
        state: waiting,
        effects: [],
      })
    }
  })

  test("waiting | the buffer is empty (also after a send): S0, the draft is back", () => {
    const { state, effects } = step(waiting, { type: "bufferEmpty" }, FACTS, LATER)
    expect(state).toEqual({ kind: "closed", kept: new Map() })
    expect(effects).toEqual([{ do: "close", draft: "restore" }])
  })
})

describe("6.2 each state", () => {
  test("S1, S2, S3 | the file changed: the new index, the same selection, paint", () => {
    const index = sample(10)
    const list = asList(feed(openList(), ["ArrowDown"]).state)
    const fresh = step(list, { type: "refresh", index }, FACTS, LATER)
    expect(asList(fresh.state)).toMatchObject({ index, selectedId: "u8" })
    expect(fresh.effects).toEqual([{ do: "paint" }])
    expect(
      asActions(step(actions(), { type: "refresh", index }, FACTS, LATER).state).from.index,
    ).toBe(index)
    expect(
      asStaged(step(staged(), { type: "refresh", index }, FACTS, LATER).state).from.index,
    ).toBe(index)
    const lost = step(list, { type: "refresh", index: sample(5) }, FACTS, LATER)
    expect(asList(lost.state).selectedId).toBe("u5")
  })

  test("Any | Resize: the same state, paint, not halted", () => {
    const states: State[] = [
      openList(),
      actions(),
      staged(),
      feed(staged(), [key("Enter", "x")]).state,
    ]
    for (const state of states) {
      const done = step(state, key("Resize", "x"), { ...FACTS, rows: 15 }, LATER)
      expect(done.state.kind).toBe(state.kind)
      expect(done.effects).toEqual([{ do: "paint" }])
    }
  })

  test("Any | an event with no row: the same state, no effect", () => {
    const list = openList()
    expect(step(list, { type: "result", result: null }, FACTS, LATER)).toEqual({
      state: list,
      effects: [],
    })
    expect(step(list, { type: "timer150" }, FACTS, LATER)).toEqual({ state: list, effects: [] })
    expect(step(list, { type: "bufferEmpty" }, FACTS, LATER)).toEqual({ state: list, effects: [] })
    expect(step(CLOSED, { type: "loaded", index: sample() }, FACTS, LATER)).toEqual({
      state: CLOSED,
      effects: [],
    })
  })
})

describe("the rules of the vote, as key sequences", () => {
  test("(a) Esc Esc Enter Enter ends on the question, and nothing is cut", () => {
    const opened = feed(
      CLOSED,
      [key("EscapeEscape", "my draft"), { type: "loaded", index: sample() }],
      FACTS,
      0,
    )
    const first = feed(opened.state, ["Enter"])
    const text =
      first.last.flatMap((effect) => (effect.do === "buffer" ? [effect.text] : []))[0] ?? ""
    const second = feed(first.state, [key("Enter", text)])
    expect(asStaged(second.state).question).toBe("same")
    expect(lines([...opened.all, ...first.all, ...second.all])).toEqual([])
    const third = feed(second.state, [key("Enter", text)])
    expect(lines(third.all)).toEqual(["/history-edit commit 1000"])
  })

  test("(c) ↑ and ↓ in the staged editor do not change the target and are not halted", () => {
    const start = staged()
    const { state, all } = feed(start, [key("ArrowUp", "prompt 9"), key("ArrowDown", "prompt 9")])
    expect(asStaged(state)).toMatchObject({ targetId: "u9", from: { selectedId: "u9" } })
    expect(names(all)).not.toContain("halt")
  })

  test("(d) one Esc clears the filter or the number first, and the second Esc closes", () => {
    for (const typed of ["6", "a"]) {
      const cleared = feed(openList(), [typed, "Escape"])
      expect(asList(cleared.state).filter).toBe("")
      expect(names(cleared.all)).not.toContain("close")
      expect(feed(cleared.state, ["Escape"]).state.kind).toBe("closed")
    }
  })

  test("(g) the removed chat row is the first row, /undo opens on it, and Enter on it is the undo", () => {
    const events = [
      { type: "command", name: "undo" } as const,
      { type: "loaded", index: sample(9, 3) } as const,
    ]
    const list = asList(feed(CLOSED, events, FACTS, 0).state)
    expect(
      listItems(list)
        .slice(0, 3)
        .map((row) => row.id),
    ).toEqual([NEWEST_REMOVED, OLDER_ROW_ID, "u9"])
    expect(list.selectedId).toBe(NEWEST_REMOVED)
    expect(lines(feed(list, ["Enter"]).all)).toEqual([`/history-edit undo 1000 ${NEWEST_REMOVED}`])
    const fromNewest = feed(openList(sample(9, 3)), ["ArrowUp", "ArrowUp"]).state
    expect(asList(fromNewest).selectedId).toBe(NEWEST_REMOVED)
  })

  test("(h) under 250 ms only Esc is ignored: Enter, digits and letters act at once", () => {
    const list = openList()
    expect(feed(list, ["Escape"], FACTS, 100).state).toEqual(list)
    expect(feed(list, ["Enter"], FACTS, 100).state.kind).toBe("staged")
    expect(asList(feed(list, ["6"], FACTS, 100).state).selectedId).toBe("u6")
    expect(asList(feed(list, ["a"], FACTS, 100).state).filter).toBe("a")
    expect(asStaged(feed(list, ["6", "Enter"], FACTS, 100).state).targetId).toBe("u6")
    expect(asList(feed(list, ["a", "Escape"], FACTS, 100).state).filter).toBe("")
  })

  test("(i) while a turn runs: one question, then each act line carries stop-turn", () => {
    const send = feed(staged(), [key("Enter", "new"), key("Enter", "new")], TURN)
    const stop = feed(actions(), ["ArrowDown", "Enter", "Enter"], TURN)
    const undo = feed(onRemoved(), ["Enter", "Enter"], TURN)
    expect(lines(send.all)).toEqual(["/history-edit commit 1000 stop-turn"])
    expect(lines(stop.all)).toEqual(["/history-edit commit 1000 stop stop-turn"])
    expect(lines(undo.all)).toEqual(["/history-edit undo 1000 s-backup-01 stop-turn"])
  })

  test("(j) after E2, Enter is off until Esc starts a new read", () => {
    const failed = feed(staged(), [key("Enter", "new"), fail("target_not_found")])
    const pressed = feed(failed.state, [
      key("Enter", "new"),
      key("Enter", "new"),
      key("Enter", "newer"),
    ])
    expect(pressed.state).toEqual(failed.state)
    expect(lines(pressed.all)).toEqual([])
    const back = feed(pressed.state, [key("Escape", "new"), { type: "loaded", index: sample(5) }])
    expect(asList(back.state)).toMatchObject({ error: null, selectedId: "u5" })
  })

  test("(k) a key with the text /undo is not the command: only the command event opens the list", () => {
    expect(step(CLOSED, key("Enter", "/undo"), FACTS, LATER)).toEqual({
      state: CLOSED,
      effects: [],
    })
    expect(step(CLOSED, { type: "command", name: "undo" }, FACTS, LATER).state.kind).toBe("loading")
  })

  test("(l) no text is lost on any Esc, and no act runs", () => {
    const list = openList()
    const keys = ["Enter", key("x", "my edi"), key("Enter", ""), key("Escape", "my edit"), "Escape"]
    const path = feed(list, keys)
    expect(path.state).toEqual({ kind: "closed", kept: new Map([["u9", "my edit"]]) })
    expect(lines(path.all)).toEqual([])
    expect(path.last).toContainEqual({ do: "close", draft: "restore" })
    // Each state with a text: `Esc` keeps the text or the draft, and runs nothing.
    const asked = feed(staged(), [key("Enter", "prompt 9")]).state
    const states: State[] = [list, actions(), staged(), asked, { ...staged(), error: "changed" }]
    for (const state of states) {
      const done = step(state, key("Escape", "my text"), FACTS, LATER)
      expect(lines(done.effects)).toEqual([])
      expect(done.effects).not.toContainEqual({ do: "close", draft: "keep" })
      if (done.state.kind === "list" && state.kind === "staged") {
        expect(done.state.kept.get("u9")).toBe("my text")
      }
    }
  })
})
