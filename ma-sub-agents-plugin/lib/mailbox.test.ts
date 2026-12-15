import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import {
  type MailMessage,
  parseMailbox,
  parseSince,
  postMessage,
  readMailbox,
  visibleTo,
} from "./mailbox.ts"

function msg(over: Partial<MailMessage> = {}): MailMessage {
  return { ts: "2026-05-30T12:00:00.000Z", from: "A2", to: "*", kind: "note", body: "hi", ...over }
}

describe("parseMailbox", () => {
  it("parses good lines, skips blanks + corrupt", () => {
    const text = `${JSON.stringify(msg())}\n\n{bad\n${JSON.stringify(msg({ from: "A3" }))}\n`
    const parsed = parseMailbox(text)
    expect(parsed).toHaveLength(2)
    expect(parsed.map((m) => m.from)).toEqual(["A2", "A3"])
  })
})

describe("visibleTo", () => {
  const all = [
    msg({ from: "A2", to: "*", body: "broadcast" }),
    msg({ from: "A3", to: "A2", body: "for A2" }),
    msg({ from: "A4", to: "A5", body: "for A5 only" }),
    msg({ from: "A2", to: "A3", body: "from me to A3" }),
  ]
  it("shows broadcasts, messages to me, and my own posts", () => {
    const seen = visibleTo(all, "A2").map((m) => m.body)
    expect(seen).toEqual(["broadcast", "for A2", "from me to A3"])
    expect(seen).not.toContain("for A5 only")
  })
  it("honors a since cursor", () => {
    const stamped = [
      msg({ to: "*", body: "old", ts: "2026-05-30T12:00:00.000Z" }),
      msg({ to: "*", body: "new", ts: "2026-05-30T12:05:00.000Z" }),
    ]
    expect(
      visibleTo(stamped, "A2", Date.parse("2026-05-30T12:01:00.000Z")).map((m) => m.body),
    ).toEqual(["new"])
  })
})

describe("since parse and compare (S3 M6)", () => {
  const two = [
    msg({ to: "*", body: "first", ts: "2026-12-15T11:58:45.875Z" }),
    msg({ to: "*", body: "second", ts: "2026-12-15T11:59:10.001Z" }),
  ]
  const seen = (since: string): string[] | "error" => {
    const ms = parseSince(since)
    return ms === undefined ? "error" : visibleTo(two, "A2", ms).map((m) => m.body)
  }
  it.each([
    ["2026-12-15T11:58:45.000Z", ["first", "second"]],
    ["2026-12-15T11:58:45Z", ["first", "second"]],
    ["11:58:45", "error"],
    ["2026-12-15 11:59", "error"],
    ["2026-12-15T06:59:00-05:00", ["second"]],
    ["m-1", "error"],
    ["garbage", "error"],
  ] as const)("since %s (T6.1, T6.2)", (since, want) => {
    expect(seen(since)).toEqual(want as string[] | "error")
  })
  it("T6.2: Z with no ms and an offset give the same set as toISOString()", () => {
    const iso = new Date(Date.parse("2026-12-15T11:59:00Z")).toISOString()
    expect(seen("2026-12-15T11:59:00Z")).toEqual(seen(iso))
    expect(seen("2026-12-15T06:59:00-05:00")).toEqual(seen(iso))
  })
  it("rejects a time with no zone (Date.parse reads it as local time)", () => {
    expect(parseSince("2026-12-15T11:58")).toBeUndefined()
  })
  it("E14: keeps a message with a ts that does not parse", () => {
    const bad = [msg({ to: "*", body: "corrupt", ts: "not a time" })]
    expect(visibleTo(bad, "A2", Date.parse("2026-12-15T11:58:45Z")).map((m) => m.body)).toEqual([
      "corrupt",
    ])
  })
})

describe("post + read round-trip", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "subagents-mbox-"))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it("appends and reads back", () => {
    const path = join(dir, "lead.mailbox.jsonl")
    expect(readMailbox(path)).toEqual([])
    postMessage(path, msg({ from: "A2", to: "A3", body: "claiming parser.ts", kind: "claim" }))
    postMessage(path, msg({ from: "A3", to: "*", body: "done with tests" }))
    const all = readMailbox(path)
    expect(all).toHaveLength(2)
    expect(visibleTo(all, "A3").map((m) => m.body)).toEqual([
      "claiming parser.ts",
      "done with tests",
    ])
  })
})
