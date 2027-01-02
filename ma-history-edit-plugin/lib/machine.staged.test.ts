/** U-PLG-03 and U-PLG-04, machine part: the rows of spec 6.2 for the actions, the staged editor and the act. */
import { describe, expect, test } from "bun:test"

import {
  actions,
  asActions,
  asCommitting,
  asList,
  asStaged,
  COMPACTING,
  FACTS,
  fail,
  feed,
  key,
  LATER,
  lines,
  names,
  OK,
  onRemoved,
  openList,
  sample,
  staged,
  step,
  TURN,
} from "./machine.fixture.ts"
import type { State } from "./rewind-types.ts"

describe("6.2 S2 actions", () => {
  test("S2 | ↓ ↑: selects an action, A1 is the last one in this build", () => {
    const at = (keys: string[]) => asActions(feed(actions(), keys).state).action
    expect(at(["ArrowDown"])).toBe(1)
    expect(at(["ArrowDown", "ArrowDown"])).toBe(1)
    expect(at(["ArrowDown", "ArrowUp", "ArrowUp"])).toBe(0)
    expect(feed(actions(), ["ArrowDown"]).last).toEqual([{ do: "halt" }, { do: "paint" }])
  })

  test("S2 | Enter on A0: staged, as Enter in S1", () => {
    const { state, effects } = step(actions(), key("Enter"), FACTS, LATER)
    expect(asStaged(state)).toMatchObject({ targetId: "u9", original: "prompt 9", mode: "send" })
    expect(effects).toEqual([
      { do: "halt" },
      { do: "overlay", keys: "editor" },
      { do: "buffer", text: "prompt 9" },
      { do: "paint" },
    ])
  })

  test("S2 | Enter on A1 | a compaction runs: no call", () => {
    const stop = feed(actions(), ["ArrowDown"]).state
    const { state, effects } = step(stop, key("Enter"), COMPACTING, LATER)
    expect(state).toEqual(stop)
    expect(effects).toEqual([{ do: "halt" }, { do: "paint" }])
  })

  test("S2 | Enter on A1 | the question many: the second Enter runs the stop, Esc clears it", () => {
    const asked: State = { ...actions(), action: 1, question: "many" }
    const done = step(asked, key("Enter"), FACTS, LATER)
    expect(lines(done.effects)).toEqual(["/history-edit commit 1000 stop"])
    expect(asActions(step(asked, key("Escape"), FACTS, LATER).state).question).toBeNull()
  })

  test("S2 | Enter on A1 | no turn: commit stop", () => {
    const { state, all } = feed(actions(), ["ArrowDown", "Enter"])
    expect(asCommitting(state)).toMatchObject({
      act: "stop",
      token: LATER,
      text: "prompt 9",
      stopping: false,
    })
    expect(lines(all)).toEqual(["/history-edit commit 1000 stop"])
  })

  test("S2 | Enter on A1 | a turn runs: one question, then stop stop-turn", () => {
    const asked = feed(actions(), ["ArrowDown", "Enter"], TURN)
    expect(asActions(asked.state).question).toBe("turn")
    expect(lines(asked.all)).toEqual([])
    const done = step(asked.state, key("Enter"), TURN, LATER)
    expect(asCommitting(done.state)).toMatchObject({ act: "stop", stopping: true })
    expect(lines(done.effects)).toEqual(["/history-edit commit 1000 stop stop-turn"])
  })

  test("S2 | Enter on A2, A3: not in this build, nothing", () => {
    const state: State = { ...actions(), action: 2 }
    expect(step(state, key("Enter"), FACTS, LATER)).toEqual({ state, effects: [{ do: "halt" }] })
  })

  test("S2 | Esc, ←: the list on the same row, and with a question it stays in S2", () => {
    const list = asList(feed(openList(), ["ArrowDown"]).state)
    for (const name of ["Escape", "ArrowLeft"]) {
      const back = feed(list, ["ArrowRight", "ArrowDown", name])
      expect(back.state).toEqual(list)
      expect(back.last).toEqual([{ do: "halt" }, { do: "paint" }])
      const asked = feed(list, ["ArrowRight", "ArrowDown", "Enter", name], TURN)
      expect(asActions(asked.state)).toMatchObject({ action: 1, question: null })
    }
  })
})

describe("6.2 S3 staged", () => {
  test("S3 | text keys, paste, arrows: not halted, the question is cleared", () => {
    const asked = feed(staged(), [key("Enter", "prompt 9")]).state
    expect(asStaged(asked).question).toBe("same")
    for (const name of [
      "x",
      "ArrowUp",
      "ArrowDown",
      "ArrowLeft",
      "ArrowRight",
      "Tab",
      "Backspace",
    ]) {
      const { state, effects } = step(asked, key(name, "prompt 9"), FACTS, LATER)
      expect(asStaged(state)).toMatchObject({ question: null, targetId: "u9" })
      expect(names(effects)).toEqual(["paint"])
    }
    const calm = step(staged(), key("ArrowUp", "prompt 9"), FACTS, LATER)
    expect(calm.effects).toEqual([])
  })

  test("S3 | Enter | the whole text is a / command: the stage is dropped, not halted", () => {
    const withDraft = step(staged(), key("Enter", "/compact"), FACTS, LATER)
    expect(withDraft.state).toMatchObject({ kind: "waiting", draft: { text: "my draft" } })
    expect(withDraft.effects).toEqual([{ do: "overlay", keys: "none" }, { do: "paint" }])
    const noDraft = step(staged(openList(sample(), "")), key("Enter", "/undo "), FACTS, LATER)
    expect(noDraft.state.kind).toBe("closed")
    expect(noDraft.effects).toEqual([{ do: "close", draft: "keep" }])
    const path = step(staged(), key("Enter", "/Users/me/a.ts is wrong"), FACTS, LATER)
    expect(path.state.kind).toBe("committing")
  })

  test("S3 | Enter | empty text: Q4 and no act", () => {
    for (const text of ["", "  \n "]) {
      const { state, effects } = step(staged(), key("Enter", text), FACTS, LATER)
      expect(asStaged(state).question).toBe("empty")
      expect(effects).toEqual([{ do: "halt" }, { do: "paint" }])
    }
  })

  test("S3 | Enter | a compaction runs: Q3 and no act", () => {
    const { state, effects } = step(staged(), key("Enter", "new text"), COMPACTING, LATER)
    expect(asStaged(state).question).toBeNull()
    expect(effects).toEqual([{ do: "halt" }, { do: "paint" }])
  })

  test("S3 | Enter | a turn runs: question Q2", () => {
    const { state, effects } = step(staged(), key("Enter", "new text"), TURN, LATER)
    expect(asStaged(state).question).toBe("turn")
    expect(effects).toEqual([{ do: "halt" }, { do: "paint" }])
  })

  test("S3 | Enter | the question many: the second Enter runs the act", () => {
    const asked: State = { ...staged(), question: "many" }
    expect(lines(step(asked, key("Enter", "new text"), FACTS, LATER).effects)).toEqual([
      "/history-edit commit 1000",
    ])
  })

  test("S3 | Enter | the text equals original: question Q1", () => {
    for (const text of ["prompt 9", "prompt 9 \n"]) {
      const { state, effects } = step(staged(), key("Enter", text), FACTS, LATER)
      expect(asStaged(state).question).toBe("same")
      expect(effects).toEqual([{ do: "halt" }, { do: "paint" }])
    }
  })

  test("S3 | Enter | the text changed: commit send", () => {
    const { state, effects } = step(staged(), key("Enter", "prompt 9!"), FACTS, LATER)
    expect(asCommitting(state)).toMatchObject({
      act: "send",
      token: LATER,
      text: "prompt 9!",
      stopping: false,
    })
    expect(effects).toEqual([
      { do: "halt" },
      { do: "overlay", keys: "panel" },
      { do: "paint" },
      { do: "run", line: "/history-edit commit 1000" },
    ])
  })

  test("S3q | Enter: committing, and for Q2 with stop-turn", () => {
    const same = feed(staged(), [key("Enter", "prompt 9"), key("Enter", "prompt 9")])
    expect(asCommitting(same.state)).toMatchObject({ act: "send", stopping: false })
    expect(lines(same.all)).toEqual(["/history-edit commit 1000"])
    const turn = feed(staged(), [key("Enter", "new"), key("Enter", "new")], TURN)
    expect(asCommitting(turn.state)).toMatchObject({ act: "send", stopping: true, text: "new" })
    expect(lines(turn.all)).toEqual(["/history-edit commit 1000 stop-turn"])
  })

  test("S3q | Enter | a turn started after Q1: one more question, no act", () => {
    const same = feed(staged(), [key("Enter", "prompt 9")]).state
    const { state, effects } = step(same, key("Enter", "prompt 9"), TURN, LATER)
    expect(asStaged(state).question).toBe("turn")
    expect(lines(effects)).toEqual([])
  })

  test("S3q | Esc: back to the staged editor", () => {
    const { state, last } = feed(staged(), [key("Enter", "prompt 9"), key("Escape", "prompt 9")])
    expect(asStaged(state)).toMatchObject({ question: null, targetId: "u9" })
    expect(last).toEqual([{ do: "halt" }, { do: "paint" }])
  })

  test("S3q | text key: back to the staged editor, not halted", () => {
    const { state, last } = feed(staged(), [key("Enter", "prompt 9"), key("x", "prompt 9x")])
    expect(asStaged(state).question).toBeNull()
    expect(names(last)).toEqual(["paint"])
  })

  test("S3 | Esc: the list on the same row, the buffer is kept", () => {
    const list = asList(feed(openList(), ["ArrowDown", "ArrowDown"]).state)
    const { state, last } = feed(list, ["Enter", key("Escape", "prompt 7, edited")])
    expect(asList(state)).toMatchObject({ selectedId: "u7", filter: "", top: list.top })
    expect(asList(state).kept.get("u7")).toBe("prompt 7, edited")
    expect(last).toEqual([{ do: "halt" }, { do: "overlay", keys: "panel" }, { do: "paint" }])
  })
})

describe("6.2 committing", () => {
  const sending = () => feed(staged(), [key("Enter", "prompt 9!")]).state
  const stopping = (draft = "my draft") =>
    feed(actions(openList(sample(), draft)), ["ArrowDown", "Enter"]).state
  const undoing = () => feed(onRemoved(), ["Enter"]).state

  test("committing | result ok, send: S0, the kept edit goes", () => {
    const { state, effects } = step(sending(), OK, FACTS, LATER)
    expect(state).toEqual({ kind: "closed", kept: new Map() })
    expect(effects).toEqual([{ do: "close", draft: "restore" }])
  })

  test("committing | result ok, stop: waiting with the old prompt, or S0 with no draft", () => {
    const { state, effects } = step(stopping(), OK, FACTS, LATER)
    expect(state).toEqual({
      kind: "waiting",
      draft: { text: "my draft", cursor: 8 },
      kept: new Map(),
      number: 9,
    })
    expect(effects).toEqual([
      { do: "overlay", keys: "none" },
      { do: "buffer", text: "prompt 9" },
      { do: "paint" },
    ])
    const none = step(stopping(""), OK, FACTS, LATER)
    expect(none.state.kind).toBe("closed")
    expect(none.effects).toEqual([
      { do: "overlay", keys: "none" },
      { do: "buffer", text: "prompt 9" },
      { do: "close", draft: "keep" },
    ])
  })

  test("committing | result ok, undo: S0, the draft is back", () => {
    const { state, effects } = step(undoing(), OK, FACTS, LATER)
    expect(state.kind).toBe("closed")
    expect(effects).toEqual([{ do: "close", draft: "restore" }])
  })

  test("committing | result changed: from with E1, and the next Enter tries again", () => {
    const back = step(sending(), fail("changed"), FACTS, LATER)
    expect(asStaged(back.state)).toMatchObject({ error: "changed", targetId: "u9" })
    // The act had the keys. Now the editor has them again, with the text.
    expect(back.effects).toEqual([
      { do: "overlay", keys: "editor" },
      { do: "buffer", text: "prompt 9!" },
      { do: "paint" },
    ])
    const again = step(back.state, key("Enter", "prompt 9!"), FACTS, 2000)
    expect(lines(again.effects)).toEqual(["/history-edit commit 2000"])
  })

  test("committing | result busy, locked, handler_unavailable: from with E4", () => {
    for (const code of ["busy", "locked", "handler_unavailable"] as const) {
      expect(asStaged(step(sending(), fail(code), FACTS, LATER).state).error).toBe("busy")
      expect(asActions(step(stopping(), fail(code), FACTS, LATER).state).error).toBe("busy")
      expect(asList(step(undoing(), fail(code), FACTS, LATER).state).error).toBe("busy")
    }
  })

  test("committing | result compacting: from with no error", () => {
    const { state, effects } = step(sending(), fail("compacting"), FACTS, LATER)
    expect(asStaged(state).error).toBeNull()
    expect(effects).toEqual([
      { do: "overlay", keys: "editor" },
      { do: "buffer", text: "prompt 9!" },
      { do: "paint" },
    ])
  })

  test("committing | result target_not_found: from with E2, Enter off", () => {
    const back = step(sending(), fail("target_not_found"), FACTS, LATER)
    expect(asStaged(back.state).error).toBe("gone")
    expect(step(back.state, key("Enter", "prompt 9!"), FACTS, LATER).effects).toEqual([
      { do: "halt" },
    ])
    expect(asList(step(undoing(), fail("copy_missing"), FACTS, LATER).state).error).toBe("gone")
    expect(asList(step(undoing(), fail("not_found"), FACTS, LATER).state).error).toBe("gone")
  })

  test("committing | result save_failed, write_failed: from with E3", () => {
    for (const code of ["save_failed", "write_failed"] as const) {
      expect(asStaged(step(sending(), fail(code), FACTS, LATER).state).error).toBe("save")
    }
  })

  test("committing | no known result: from with E4, no state keeps the keys locked", () => {
    const unknown = {
      type: "result",
      result: { ok: false, code: "new_code", message: "" },
    } as never
    for (const event of [
      { type: "result", result: null } as const,
      fail("invalid_input"),
      unknown,
    ]) {
      for (const state of [sending(), stopping(), undoing()]) {
        const back = step(state, event, FACTS, LATER)
        expect(back.state.kind).not.toBe("committing")
        expect(back.state).toMatchObject({ error: "busy" })
      }
    }
  })

  test("committing | any key: halted and ignored, so many Enter give one run", () => {
    const start = sending()
    for (const name of ["Enter", "Escape", "EscapeEscape", "x", "ArrowDown", "Tab"]) {
      expect(step(start, key(name, "prompt 9!"), FACTS, LATER)).toEqual({
        state: start,
        effects: [{ do: "halt" }],
      })
    }
    const many = feed(
      staged(),
      Array.from({ length: 5 }, () => key("Enter", "prompt 9!")),
    )
    expect(lines(many.all)).toHaveLength(1)
  })
})
