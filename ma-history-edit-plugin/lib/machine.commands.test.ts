/** Must 8 of WP-P4: with the command names, an unknown `/word` text is a prompt. */
import { expect, test } from "bun:test"

import { asCommitting, asStaged, FACTS, LATER, lines, staged } from "./machine.fixture.ts"
import { step } from "./machine.ts"
import type { Event, Facts } from "./rewind-types.ts"

const COMMANDS: Facts = { ...FACTS, commands: ["model", "rewind", "undo", "history-edit"] }
const enter = (buffer: string): Event => ({ type: "key", key: "Enter", buffer })

test("a registered command drops the stage, with or with no arguments", () => {
  for (const text of ["/model", "/model opus", "/undo"]) {
    const done = step(staged(), enter(text), COMMANDS, LATER)
    expect(done.state.kind).toBe("waiting")
    expect(done.effects).not.toContainEqual({ do: "halt" })
  }
})

test("an unknown /word text is a prompt: Enter does the rewind and the send", () => {
  const done = step(staged(), enter("/usr/bin is not in my path"), COMMANDS, LATER)
  const other = step(staged(), enter("/deploy to staging"), COMMANDS, LATER)
  expect(asCommitting(done.state).text).toBe("/usr/bin is not in my path")
  expect(asCommitting(other.state)).toMatchObject({ act: "send", text: "/deploy to staging" })
  expect(lines(other.effects)).toEqual([`/history-edit commit ${LATER}`])
})

test("an unknown /word text that did not change gets the question first", () => {
  const state = { ...staged(), original: "/deploy now" }
  const done = step(state, enter("/deploy now"), COMMANDS, LATER)
  expect(asStaged(done.state).question).toBe("same")
})

test("with no command names, each /word text drops the stage, as before", () => {
  expect(step(staged(), enter("/deploy to staging"), FACTS, LATER).state.kind).toBe("waiting")
})
