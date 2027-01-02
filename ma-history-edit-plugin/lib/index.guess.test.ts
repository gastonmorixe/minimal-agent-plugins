/**
 * U-PLG-02: which records somebody typed. The `origin` field wins. A record
 * with no `origin` gets the text guess of spec 9.3.
 */
import { describe, expect, test } from "bun:test"

import { pluginSideband } from "../../tests/support/sideband.ts"

import oldTags from "./__fixtures__/old-tags.json"
import { call, type Raw, reply, result, typed, user } from "./index.fixture.ts"
import { buildIndex } from "./index.ts"
import type { IndexEntry } from "./rewind-types.ts"

/** The real codec. It writes the tags, and the index reads them with it. */
const sb = await pluginSideband()

/** The entry of the last record of `records`. */
function last(...records: Raw[]): IndexEntry {
  const entry = buildIndex(records, [], { sideband: sb }).entries.at(-1)
  if (!entry) throw new Error("no entry")
  return entry
}

const guess = (text: string): IndexEntry["origin"] | "typed" => {
  const entry = last(user("u", text))
  return entry.typed ? "typed" : entry.origin
}

describe("the guess for a record with no origin", () => {
  test.each([
    ["Sub-agent A4 (logout-tests) finished (2m14 · 9 tools): all pass.", "agent"],
    ["Sub-agent A4 (logout-tests) finished INCOMPLETE: no file.", "agent"],
    ["Sub-agent A4 (logout-tests) failed: timed out.", "agent"],
    ["Sub-agent A4 (logout-tests) was stopped: not necessary.", "agent"],
    ["Sub-agent mailbox alert:\nblocker from A4", "agent"],
    ["Sub-agent update: A4 finished. The digest is in this turn.", "agent"],
    ["2 sub-agents finished:\n1. Sub-agent A4 (a) finished: ok.", "agent"],
    ['intercom: 1 message(s) from 1a2b. Latest: "hi"', "peer"],
    ["Background job J3 (the gate) finished: succeeded (exit 0).", "note"],
    ["Background job J3 (the gate) timed out after 2 min and was killed.", "note"],
  ] as const)("injected text: %s", (text, origin) => {
    expect(guess(text)).toBe(origin)
  })

  test.each([
    "fix the cookie name",
    "ask the Sub-agent A4 if it finished",
    "Sub-agent reports are too long, make them short",
    "Sub-agent design:\nsay when it is finished",
    "the intercom: does it work?",
    "why did the Background job stop?",
  ])("a typed text that is near a rule stays typed: %s", (text) => {
    expect(guess(text)).toBe("typed")
  })

  test("only harness blocks: a mark, or the text of an old tag", () => {
    const marked = [{ type: "text", text: "tasks", sideband: { kind: "tasks" } }]
    expect(last(user("u", "", { content: marked }))).toMatchObject({ typed: false, origin: "note" })
    for (const tag of [
      sb.open("tasks", { attrs: { total: 1 } }),
      `\n${sb.render("compaction")}`,
      sb.open("policy").toUpperCase(),
      ...oldTags.harness,
    ]) {
      expect(guess(tag)).toBe("note")
    }
  })

  test("an inline tag is a part of a typed prompt", () => {
    expect(guess(`${sb.render("paste", { attrs: { id: "a", lines: 3 } })} what is this?`)).toBe(
      "typed",
    )
    expect(guess(sb.render("prompt", { attrs: { name: "review" } }))).toBe("typed")
    expect(guess(`${sb.render("intercom-peer", { attrs: { name: "Ada" } })} ask her`)).toBe("typed")
    for (const text of oldTags.typed) expect(guess(text)).toBe("typed")
  })

  test("harness blocks go out of the text, and the typed block stays", () => {
    const content = [
      { type: "text", text: "the time", sideband: { kind: "policy" } },
      { type: "text", text: sb.render("turn-aborted") },
      { type: "text", text: "go on" },
    ]
    expect(last(user("u", "", { content }))).toMatchObject({ typed: true, text: "go on" })
  })

  test("directly after a tool result: not typed, with the word of the text rules or note", () => {
    const round = [typed("p", "go"), call("t", "Bash"), result("t")]
    expect(last(...round, user("u", "check the CI run"))).toMatchObject({
      typed: false,
      origin: "note",
      number: null,
    })
    expect(last(...round, user("u", "intercom: 1 message(s) from 1a2b")).origin).toBe("peer")
  })

  test("after the end of a round or a turn: typed", () => {
    const round = [typed("p", "go"), call("t", "Bash"), result("t")]
    const checkpoint = { kind: "round_checkpoint", ts: "t", round: 1 }
    expect(last(...round, checkpoint, { kind: "attach" }, user("u", "go on")).typed).toBe(true)
    expect(last(...round, reply("done"), user("u", "next")).typed).toBe(true)
  })

  test("a scheduled prompt with no origin is a typed row: the known miss", () => {
    expect(guess("check the CI run and report")).toBe("typed")
  })

  test("an image with no text is typed, and an empty record is a note", () => {
    const image = { type: "image", source: {} }
    expect(last(user("u", "", { content: [image] }))).toMatchObject({ typed: true, text: "" })
    expect(last(user("u", "", { content: [] }))).toMatchObject({ typed: false, origin: "note" })
  })

  test("an old record with a string content", () => {
    expect(last(user("u", "", { content: "hello" }))).toMatchObject({ typed: true, text: "hello" })
  })
})

describe("the origin field wins over the guess", () => {
  test.each(["user", "command", "expand"])("source %s is typed", (source) => {
    const text = "Sub-agent A4 (x) finished: I typed this"
    const entry = last(call("t", "Bash"), result("t"), user("u", text, { origin: { source } }))
    expect(entry).toMatchObject({ typed: true, origin: null, number: 1 })
  })

  test.each([
    ["inject", "subagent:A4", "agent"],
    ["inject", "subagents:wave", "agent"],
    ["inject", "subagents:mailbox", "agent"],
    ["inject", "intercom", "peer"],
    ["inject", "cron:c1", "timer"],
    ["inject", "bgjob:J1", "note"],
    ["inject", "other-plugin", "note"],
    ["harness", "wrap-up", "note"],
    ["harness", "runaway", "note"],
    ["recovery", undefined, "note"],
    ["continue", undefined, "note"],
    ["a-later-source", undefined, "note"],
  ] as const)("source %s with label %s is not typed", (source, injectSource, origin) => {
    const record = user("u", "a plain text", { origin: { source, injectSource } })
    expect(last(record)).toMatchObject({ typed: false, origin, number: null })
  })

  test("an inject with no label gets its word from the text", () => {
    const record = user("u", "intercom: 1 message(s) from 1a2b", { origin: { source: "inject" } })
    expect(last(record).origin).toBe("peer")
  })

  test("a damaged origin is no origin", () => {
    for (const origin of [null, "user", {}, { source: 3 }]) {
      expect(last(user("u", "intercom: 1", { origin })).origin).toBe("peer")
      expect(last(user("u", "hello", { origin })).typed).toBe(true)
    }
  })
})

test("a wrong guess hides no record: each user record is an entry", () => {
  const records = [
    user("a", "one"),
    user("b", "intercom: 1 message(s)"),
    user("c", "", { content: null }),
    { kind: "user" },
  ]
  const { entries, promptCount } = buildIndex(records, [])
  expect(entries.map((entry) => entry.typed)).toEqual([true, false, false, false])
  expect(new Set(entries.map((entry) => entry.id)).size).toBe(4)
  expect(promptCount).toBe(1)
})
