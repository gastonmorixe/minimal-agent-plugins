/** U-PLG-03 and U-PLG-04, machine part: the cases that the review of the table of spec 6.2 added. */
import { describe, expect, test } from "bun:test"

import {
  actions,
  asActions,
  asList,
  asStaged,
  CLOSED,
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
import { step as realStep } from "./machine.ts"
import type { Event, State } from "./rewind-types.ts"

/** The command pattern of the plugin, contract 2.4. */
const ACT_LINE =
  /^\/history-edit (commit|undo)\s+(\d+)(?:\s+([A-Za-z0-9-]+-backup-\d+))?((?:\s+(?:stop|stop-turn))*)$/

describe("the list", () => {
  test("S1, S1r | Enter | a compaction starts after question Q5: Q3, the question is cleared", () => {
    for (const list of [onRemoved(), feed(onRemoved(3), ["ArrowDown", "Enter"]).state]) {
      const asked = step(list, key("Enter"), TURN, LATER).state
      expect(asList(asked).question).toBe("undo-turn")
      const both = { ...COMPACTING, turnRunning: true }
      const { state, effects } = step(asked, key("Enter"), both, LATER)
      expect(asList(state).question).toBeNull()
      expect(effects).toEqual([{ do: "halt" }, { do: "paint" }])
      // The turn still runs, so the next Enter asks again.
      expect(lines(step(state, key("Enter"), TURN, LATER).effects)).toEqual([])
    }
  })

  test("the file changed and the selected removed chat is gone: question Q5 does not move to another chat", () => {
    const group = feed(onRemoved(3), ["ArrowDown", "Enter", "ArrowDown"]).state
    const asked = step(group, key("Enter"), TURN, LATER).state
    expect(asList(asked)).toMatchObject({ selectedId: "s-backup-01", question: "undo-turn" })
    const index = { ...sample(9, 3), removed: sample(9, 3).removed.slice(0, 2) }
    const fresh = step(asked, { type: "refresh", index }, TURN, LATER).state
    expect(asList(fresh)).toMatchObject({ selectedId: "s-backup-02", question: null })
    expect(lines(step(fresh, key("Enter"), TURN, LATER).effects)).toEqual([])
    const kept = step(asked, { type: "refresh", index: sample(9, 3) }, TURN, LATER).state
    expect(asList(kept).question).toBe("undo-turn")
  })

  test("S1f | Tab | no result row: the selection stays on the same prompt", () => {
    const none = feed(openList(), ["5", "z", "z"]).state
    expect(asList(none).selectedId).toBe("u5")
    const flipped = feed(none, ["Tab", "Tab", "Tab"]).state
    expect(asList(flipped).selectedId).toBe("u5")
    expect(asList(feed(flipped, ["Escape"]).state)).toMatchObject({ filter: "", selectedId: "u5" })
  })

  test("loading, S1 | the double Esc key | fewer than 250 ms after the open: ignored too", () => {
    const loading = step(CLOSED, key("EscapeEscape"), FACTS, 0).state
    for (const state of [loading, openList()]) {
      expect(step(state, key("EscapeEscape"), FACTS, 249)).toEqual({
        state,
        effects: [{ do: "halt" }],
      })
      expect(step(state, key("EscapeEscape"), FACTS, 250).state.kind).toBe("closed")
    }
  })

  test("loading | a paste is stored: its first line is the filter after the read", () => {
    const loading = step(CLOSED, key("EscapeEscape"), FACTS, 0).state
    const stored = feed(loading, [key("Paste", "", "Auth\nmore")], FACTS, 20)
    expect(stored.last).toEqual([{ do: "halt" }])
    const { state } = step(stored.state, { type: "loaded", index: sample() }, FACTS, 30)
    expect(asList(state)).toMatchObject({ filter: "Auth", selectedId: "u3" })
  })
})

describe("the window after a step back", () => {
  test("S2, S3 | the file changed or the size changed, then Esc: the selection is in the window", () => {
    const list = asList(feed(openList(), ["End"]).state)
    expect(list).toMatchObject({ selectedId: "u1", top: 4 })
    for (const name of ["Enter", "ArrowRight"]) {
      const inner = feed(list, [name]).state
      const grown = step(inner, { type: "refresh", index: sample(12) }, FACTS, LATER).state
      const back = step(grown, key("Escape"), FACTS, LATER).state
      expect(asList(back)).toMatchObject({ selectedId: "u1", top: 7 })
      const small = step(inner, key("Escape"), { ...FACTS, rows: 15 }, LATER).state
      expect(asList(small)).toMatchObject({ selectedId: "u1", top: 6 })
      // With no change, the list is the same as before.
      expect(asList(step(inner, key("Escape"), FACTS, LATER).state).top).toBe(4)
    }
  })
})

describe("the staged editor", () => {
  test("S3 | Enter | /undo or /rewind with more text is a prompt, not a command (RW-163)", () => {
    for (const text of ["/undo the last change", "/rewind the tape\nplease", " /undo"]) {
      const { effects } = step(staged(), key("Enter", text), FACTS, LATER)
      expect(lines(effects)).toEqual(["/history-edit commit 1000"])
    }
    for (const text of ["/undo", "/rewind  ", "/undo\n"]) {
      const { state, effects } = step(staged(), key("Enter", text), FACTS, LATER)
      expect(state.kind).toBe("waiting")
      expect(names(effects)).not.toContain("halt")
    }
  })

  test("S3 | the whole path of /undo: the stage is dropped, and the command opens the list", () => {
    const events: Event[] = [
      key("Enter", "/undo"),
      { type: "command", name: "undo" },
      { type: "loaded", index: sample(9, 1) },
    ]
    const { state, all } = feed(staged(), events)
    expect(asList(state)).toMatchObject({ selectedId: "s-backup-01", draft: { text: "my draft" } })
    expect(lines(all)).toEqual([])
  })

  test("the target is gone after the file changed: E2, and Enter is off in S2 and S3", () => {
    const index = sample(5)
    for (const state of [staged(), { ...actions(), action: 1 as const }]) {
      const fresh = step(state, { type: "refresh", index }, FACTS, LATER).state
      expect(fresh).toMatchObject({ error: "gone" })
      expect(step(fresh, key("Enter", "new text"), FACTS, LATER)).toEqual({
        state: fresh,
        effects: [{ do: "halt" }],
      })
    }
  })

  test("after E1 with a text that did not change: question Q1 again, then the act", () => {
    const text = "prompt 9"
    const failed = feed(staged(), [key("Enter", text), key("Enter", text), fail("changed")])
    expect(asStaged(failed.state).error).toBe("changed")
    const asked = feed(failed.state, [key("Enter", text)])
    expect(asStaged(asked.state).question).toBe("same")
    expect(lines(feed(asked.state, [key("Enter", text)]).all)).toEqual([
      "/history-edit commit 1000",
    ])
  })
})

describe("each act", () => {
  test("each act line has the form of contract 2.4", () => {
    const seen: string[] = []
    for (const facts of [FACTS, TURN]) {
      const text = key("Enter", "new")
      seen.push(...lines(feed(staged(), [text, text], facts).all))
      seen.push(...lines(feed(actions(), ["ArrowDown", "Enter", "Enter"], facts).all))
      seen.push(...lines(feed(onRemoved(), ["Enter", "Enter"], facts).all))
    }
    expect(seen).toEqual([
      "/history-edit commit 1000",
      "/history-edit commit 1000 stop",
      "/history-edit undo 1000 s-backup-01",
      "/history-edit commit 1000 stop-turn",
      "/history-edit commit 1000 stop stop-turn",
      "/history-edit undo 1000 s-backup-01 stop-turn",
    ])
    for (const line of seen) expect(line).toMatch(ACT_LINE)
  })

  test("committing | result ok, stop, for a prompt with no text: the draft is back at once", () => {
    const index = sample()
    const entries = index.entries.map((e) => (e.id === "u9" ? { ...e, text: "" } : e))
    const list = openList({ ...index, entries })
    const { state, last } = feed(actions(list), ["ArrowDown", "Enter", OK])
    expect(state.kind).toBe("closed")
    expect(last).toEqual([{ do: "close", draft: "restore" }])
  })

  test("(f) the actions open on Edit and send, and Rewind and stop is the second row", () => {
    const open = actions()
    expect(open.action).toBe(0)
    expect(step(open, key("Enter"), FACTS, LATER).state.kind).toBe("staged")
    const second = feed(open, ["ArrowDown"]).state
    expect(asActions(second).action).toBe(1)
    expect(lines(feed(second, ["Enter"]).all)).toEqual(["/history-edit commit 1000 stop"])
  })
})

describe("the stored keys in the staged editor", () => {
  const replay = (keys: string[], index = sample()) => {
    const loading = step(CLOSED, key("EscapeEscape", "my draft"), FACTS, 0).state
    return step(feed(loading, keys, FACTS, 20).state, { type: "loaded", index }, FACTS, 30)
  }

  test("loading | stored text after a stored Enter goes to the staged text (RW-006)", () => {
    const { state, effects } = replay(["Enter", "!", "?", "Backspace", "Enter"])
    expect(asStaged(state)).toMatchObject({ targetId: "u9", question: null })
    expect(asStaged(state).from.kept.get("u9")).toBe("prompt 9!")
    expect(effects.findLast((effect) => effect.do === "buffer")).toEqual({
      do: "buffer",
      text: "prompt 9!",
    })
    expect(lines(effects)).toEqual([])
  })

  test("loading | a stored Enter never drops the stage: the CLI did not see that key", () => {
    const index = sample()
    const entries = index.entries.map((e) => (e.id === "u9" ? { ...e, text: "/review it" } : e))
    const { state, effects } = replay(["Enter", "Enter"], { ...index, entries })
    expect(asStaged(state).original).toBe("/review it")
    expect(names(effects)).not.toContain("close")
    expect(effects).not.toContainEqual({ do: "overlay", keys: "none" })
  })
})

describe("the file changed", () => {
  test("S2, S3 | with a question, and the target is gone: the question is cleared", () => {
    const asked = [
      feed(staged(), [key("Enter", "prompt 9")]).state,
      feed(actions(), ["ArrowDown", "Enter"], TURN).state,
    ]
    for (const state of asked) {
      const fresh = step(state, { type: "refresh", index: sample(5) }, FACTS, LATER).state
      expect(fresh).toMatchObject({ error: "gone", question: null })
      const same = step(state, { type: "refresh", index: sample(12) }, FACTS, LATER).state
      expect(same).toMatchObject({ error: null })
      expect(same).not.toMatchObject({ question: null })
    }
  })

  test("committing | the act uses the new index, for the marker and after a failure", () => {
    const index = sample(12)
    const acts = [
      feed(staged(), [key("Enter", "new")]).state,
      feed(actions(), ["ArrowDown", "Enter"]).state,
      feed(onRemoved(), ["Enter"]).state,
    ]
    for (const [i, state] of acts.entries()) {
      const next = i === 2 ? { ...index, removed: sample(9, 1).removed } : index
      const { state: fresh, effects } = step(state, { type: "refresh", index: next }, FACTS, LATER)
      expect(fresh.kind).toBe("committing")
      expect(effects).toEqual([{ do: "paint" }])
      const back = step(fresh, fail("changed"), FACTS, LATER).state
      const list = back.kind === "list" ? back : "from" in back ? back.from : null
      expect(list).toMatchObject({ index: next })
      expect(back).toMatchObject({ error: "changed" })
    }
  })

  test("committing | the target goes away during the act: a failure gives E2, so no act runs on another row", () => {
    const acts = [
      feed(staged(), [key("Enter", "new")]).state,
      feed(onRemoved(3), ["ArrowDown", "Enter", "Enter"]).state,
    ]
    for (const state of acts) {
      const fresh = step(state, { type: "refresh", index: sample(5, 1) }, FACTS, LATER).state
      const back = step(fresh, fail("changed"), FACTS, LATER).state
      expect(back).toMatchObject({ error: "gone" })
      expect(lines(step(back, key("Enter", "new"), FACTS, LATER).effects)).toEqual([])
    }
  })
})

describe("a long walk over keys and results", () => {
  /** A small generator with a seed, so that a failure comes back. */
  function random(seed: number): (size: number) => number {
    let value = seed
    return (size) => {
      value = (value * 1_103_515_245 + 12_345) % 2_147_483_648
      return Math.floor((value / 2_147_483_648) * size)
    }
  }
  const KEYS = ["Enter", "Enter", "Escape", "ArrowUp", "ArrowDown", "ArrowRight", "ArrowLeft"]
  const MORE = ["Tab", "Home", "End", "PageDown", "Backspace", "6", "a", " ", "Resize"]
  const TEXTS = ["prompt 9", "new text", "", "/compact"]
  const INDEXES = [sample(9, 3), sample(5, 1), sample(12), sample(0, 2)]
  const RESULTS = [OK, fail("changed"), fail("target_not_found"), fail("compacting")]
  const none: Event = { type: "result", result: null }

  /** `Esc` until the flow is closed. A load gets its index, and an act gets no result. */
  function leave(start: State, now: number): State {
    let state = start
    for (let i = 0; i < 12 && state.kind !== "closed" && state.kind !== "waiting"; i++) {
      const at = now + 1000 * (i + 1)
      state = step(state, key("Escape", "text"), FACTS, at).state
      if (state.kind === "committing") state = step(state, none, FACTS, at).state
    }
    return state
  }

  test("only Enter runs an act, never with E2, and Esc leaves each state", () => {
    const next = random(7)
    const names_ = [...KEYS, ...MORE]
    const kinds = new Set<string>()
    let acts = 0
    let lastEnter = -1000
    let state: State = CLOSED
    for (let i = 0; i < 6000; i++) {
      const now = i * 100
      const facts = [FACTS, FACTS, TURN, COMPACTING][next(4)] ?? FACTS
      let event: Event = key(names_[next(names_.length)] ?? "Enter", TEXTS[next(TEXTS.length)])
      const index = INDEXES[next(INDEXES.length)] ?? sample()
      if (state.kind === "closed" || state.kind === "waiting") event = key("EscapeEscape", "draft")
      else if (state.kind === "loading" && next(2) === 0) event = { type: "loaded", index }
      else if (state.kind === "committing" && next(2) === 0) event = RESULTS[next(4)] ?? none
      else if (next(12) === 0) event = { type: "refresh", index }
      const done = realStep(state, event, facts, now)
      const ran = lines(done.effects)
      if (ran.length > 0) {
        acts++
        expect(event).toMatchObject({ type: "key", key: "Enter" })
        expect(state).not.toMatchObject({ error: "gone" })
        expect(facts.compacting).toBe(false)
        expect(now - lastEnter).toBeGreaterThanOrEqual(250)
        expect(ran).toHaveLength(1)
        expect(ran[0]).toMatch(ACT_LINE)
        expect(ran[0]?.endsWith(" stop-turn")).toBe(facts.turnRunning)
      }
      if (event.type === "key" && event.key === "Enter") lastEnter = now
      state = done.state
      kinds.add(state.kind)
      expect(["closed", "waiting"]).toContain(leave(state, now).kind)
    }
    expect(acts).toBeGreaterThan(50)
    expect([...kinds].sort()).toEqual(
      ["actions", "closed", "committing", "list", "loading", "staged", "waiting"].sort(),
    )
  })
})
