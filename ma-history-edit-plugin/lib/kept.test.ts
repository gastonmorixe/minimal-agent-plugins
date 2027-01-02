/** U-PLG-06: the kept edits across `Esc`, a close and a new open, and after a send. */
import { expect, test } from "bun:test"

import {
  asList,
  asStaged,
  FACTS,
  fail,
  feed,
  key,
  LATER,
  lines,
  OK,
  openList,
  sample,
  step,
} from "./machine.fixture.ts"
import type { Effect, State } from "./rewind-types.ts"

const EDIT = "prompt 7, but with no new file"
/** The text that a stage puts in the editor. */
const buffered = (effects: readonly Effect[]): string | undefined =>
  effects.flatMap((effect) => (effect.do === "buffer" ? [effect.text] : [])).at(-1)
/** The list on prompt 7, after an edit of it and one `Esc`. */
const edited = () => feed(openList(), ["ArrowDown", "ArrowDown", "Enter", key("Escape", EDIT)])

test("Esc in the staged editor keeps the edit, and the list is on the same row", () => {
  const { state, all } = edited()
  expect(asList(state).selectedId).toBe("u7")
  expect([...asList(state).kept]).toEqual([["u7", EDIT]])
  expect(lines(all)).toEqual([])
})

test("Enter on the same row puts the kept edit in the editor, and original stays the prompt text", () => {
  const again = feed(edited().state, ["Enter"])
  expect(buffered(again.last)).toBe(EDIT)
  expect(asStaged(again.state).original).toBe("prompt 7")
  // The kept edit is a changed text: Enter sends with no question.
  const sent = step(again.state, key("Enter", EDIT), FACTS, LATER)
  expect(lines(sent.effects)).toEqual(["/history-edit commit 1000"])
})

test("the kept edits stay across a close and a new open", () => {
  const closed = feed(edited().state, ["Escape"])
  expect(closed.state).toEqual({ kind: "closed", kept: new Map([["u7", EDIT]]) })
  const open = feed(
    closed.state,
    [key("EscapeEscape", "a draft"), { type: "loaded", index: sample() }],
    FACTS,
    5000,
  )
  expect([...asList(open.state).kept]).toEqual([["u7", EDIT]])
  const again = feed(open.state, ["ArrowDown", "ArrowDown", "Enter"], FACTS, 6000)
  expect(buffered(again.last)).toBe(EDIT)
})

test("the kept edits stay across the load state when Esc closes it", () => {
  const closed = feed(edited().state, ["Escape"]).state
  const loading = step(closed, { type: "command", name: "rewind" }, FACTS, 5000).state
  expect(step(loading, key("Escape"), FACTS, 6000).state).toEqual({
    kind: "closed",
    kept: new Map([["u7", EDIT]]),
  })
})

test("edits of 2 prompts are kept apart", () => {
  const second = feed(edited().state, ["ArrowDown", "Enter", key("Escape", "prompt 6, new")])
  expect([...asList(second.state).kept]).toEqual([
    ["u7", EDIT],
    ["u6", "prompt 6, new"],
  ])
})

test("a text that equals the original, or an empty text, is no edit", () => {
  const back = feed(edited().state, ["Enter", key("Escape", "prompt 7")])
  expect(asList(back.state).kept.size).toBe(0)
  const empty = feed(edited().state, ["Enter", key("Escape", "  ")])
  expect(asList(empty.state).kept.size).toBe(0)
})

test("each text key in the staged editor puts the buffer in kept, for the word `edited`", () => {
  const typing = feed(openList(), ["Enter", key("x", "prompt 9!")])
  expect(asStaged(typing.state).from.kept.get("u9")).toBe("prompt 9!")
  expect(typing.last).toEqual([{ do: "paint" }])
  const undone = feed(typing.state, [key("Backspace", "prompt 9")])
  expect(asStaged(undone.state).from.kept.has("u9")).toBe(false)
})

test("a kept map is never changed in place", () => {
  const first = asList(edited().state)
  const before = new Map(first.kept)
  feed(first, [
    "Enter",
    key("Escape", "another text"),
    "ArrowDown",
    "Enter",
    key("Escape", "one more"),
  ])
  expect(first.kept).toEqual(before)
})

test("after a send, the edit of the target and of each later prompt is gone", () => {
  const kept = new Map([
    ["u3", "edit 3"],
    ["u7", EDIT],
    ["u9", "edit 9"],
    ["n6", "edit of a report"],
  ])
  const list: State = { ...openList(), kept }
  const sent = feed(list, ["ArrowDown", "ArrowDown", "Enter", key("Enter", EDIT), OK])
  expect(sent.state).toEqual({
    kind: "closed",
    kept: new Map([
      ["u3", "edit 3"],
      ["n6", "edit of a report"],
    ]),
  })
})

test("after a rewind and stop, the edit of the target is gone too", () => {
  const list: State = { ...openList(), kept: new Map([["u9", "edit 9"]]) }
  const stopped = feed(list, ["ArrowRight", "ArrowDown", "Enter", OK])
  expect(stopped.state).toMatchObject({ kind: "waiting", kept: new Map() })
  // The edit is the text that waits in the editor: it is not lost.
  expect(stopped.last).toContainEqual({ do: "buffer", text: "edit 9" })
})

test("a failed act keeps the text: it is in kept and in the editor", () => {
  const failed = feed(openList(), ["Enter", key("Enter", EDIT), fail("write_failed")])
  expect(asStaged(failed.state)).toMatchObject({ error: "save", targetId: "u9" })
  expect(asStaged(failed.state).from.kept.get("u9")).toBe(EDIT)
  expect(failed.last).toEqual([
    { do: "overlay", keys: "editor" },
    { do: "buffer", text: EDIT },
    { do: "paint" },
  ])
})

test("an undo does not change the kept edits", () => {
  const list: State = { ...openList(sample(9, 1)), kept: new Map([["u3", "edit 3"]]) }
  const undone = feed(list, ["ArrowUp", "Enter", OK])
  expect(undone.state).toEqual({ kind: "closed", kept: new Map([["u3", "edit 3"]]) })
})
