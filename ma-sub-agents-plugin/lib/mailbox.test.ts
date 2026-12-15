import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import {
  commitMailboxCursor,
  createWorkerMailboxDrain,
  cursorFileFor,
  drainUnreadBatch,
  drainUnreadMessages,
  initReaderCursor,
  type MailMessage,
  mailKey,
  markShown,
  parseMailbox,
  parseSince,
  peekUnreadMessages,
  postMessage,
  readMailbox,
  resetMailboxCursor,
  SHOWN_MAX,
  unreadMailKeys,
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
  it("R6: accepts a lowercase z", () => {
    expect(parseSince("2026-12-15T11:58:45z")).toBe(Date.parse("2026-12-15T11:58:45Z"))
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

describe("delivery state (25-delivery-state.md, W3 memory only)", () => {
  let dir: string
  let path: string
  beforeEach(() => {
    resetMailboxCursor()
    dir = mkdtempSync(join(tmpdir(), "subagents-dstate-"))
    path = join(dir, "lead.mailbox.jsonl")
  })
  afterEach(() => {
    resetMailboxCursor()
    rmSync(dir, { recursive: true, force: true })
  })
  function post(id: string, over: Partial<MailMessage> = {}): MailMessage {
    const m = msg({ id, from: "lead", to: "A1", body: `body ${id}`, ...over })
    postMessage(path, m)
    return m
  }
  const ids = (ms: readonly MailMessage[]) => ms.map((m) => m.id)

  it("mailKey: the id, or ts\\0from\\0to for an old line", () => {
    expect(mailKey(msg({ id: "m-1" }))).toBe("m-1")
    expect(mailKey(msg())).toBe("2026-05-30T12:00:00.000Z\0A2\0*")
  })

  it("T5: peek two times gives the same result and changes no state", () => {
    post("m-1")
    post("m-2")
    expect(ids(peekUnreadMessages(path, "A1").messages)).toEqual(["m-1", "m-2"])
    expect(ids(peekUnreadMessages(path, "A1").messages)).toEqual(["m-1", "m-2"])
    expect(ids(drainUnreadMessages(path, "A1"))).toEqual(["m-1", "m-2"])
    expect(drainUnreadMessages(path, "A1")).toEqual([])
  })

  it("T3: five unread, mark 2 and 4, the next drain gives 1, 3 and 5", () => {
    const all = ["m-1", "m-2", "m-3", "m-4", "m-5"].map((i) => post(i))
    markShown(path, "A1", [all[1], all[3]] as MailMessage[])
    expect(ids(peekUnreadMessages(path, "A1").messages)).toEqual(["m-1", "m-3", "m-5"])
    expect(ids(drainUnreadMessages(path, "A1"))).toEqual(["m-1", "m-3", "m-5"])
    expect(drainUnreadMessages(path, "A1")).toEqual([])
  })

  it("T1.1: the drain skips a message that read marked", () => {
    const x = post("m-x")
    markShown(path, "A1", [x])
    expect(drainUnreadMessages(path, "A1")).toEqual([])
    post("m-y")
    expect(ids(drainUnreadMessages(path, "A1"))).toEqual(["m-y"])
  })

  it("T1.2: a read of 30 of 35 leaves 5 for the drain", () => {
    const all = Array.from({ length: 35 }, (_, i) => post(`m-${i}`))
    markShown(path, "A1", all.slice(-30))
    expect(ids(drainUnreadMessages(path, "A1"))).toEqual(ids(all.slice(0, 5)))
    expect(drainUnreadMessages(path, "A1")).toEqual([])
  })

  it("T4: the keep filter stops at the first note, and a later mark clears it", () => {
    const urgent = (m: MailMessage) => m.kind === "blocker"
    const n1 = post("m-n1", { from: "A1", to: "lead", kind: "note" })
    post("m-b1", { from: "A1", to: "lead", kind: "blocker" })
    expect(ids(drainUnreadMessages(path, "lead", urgent))).toEqual(["m-b1"])
    expect(drainUnreadMessages(path, "lead", urgent)).toEqual([])
    expect(ids(peekUnreadMessages(path, "lead").messages)).toEqual(["m-n1"])
    markShown(path, "lead", [n1])
    expect(peekUnreadMessages(path, "lead").messages).toEqual([])
    expect(unreadMailKeys(path, "lead").size).toBe(0)
  })

  it("E10 + E2: a line with no id has a key, and a partial last line stays unread", () => {
    postMessage(path, msg({ from: "lead", to: "A1", body: "old" }))
    appendFileSync(path, '{"id":"m-p","from":"lead"')
    expect(drainUnreadMessages(path, "A1").map((m) => m.body)).toEqual(["old"])
    appendFileSync(path, ',"to":"A1","ts":"t","kind":"note","body":"late"}\n')
    expect(ids(drainUnreadMessages(path, "A1"))).toEqual(["m-p"])
  })

  it("multi-byte text in a body keeps the line positions", () => {
    const a = post("m-a", { body: "café ✓ 日本" })
    post("m-b", { body: "naïve ✉" })
    markShown(path, "A1", [a])
    expect(ids(drainUnreadMessages(path, "A1"))).toEqual(["m-b"])
  })

  it("T9: overflow moves the offset, clears the keys and counts passedOver", () => {
    const urgent = (m: MailMessage) => m.kind === "blocker"
    post("m-note", { from: "A1", to: "lead", kind: "note" })
    for (let i = 0; i < SHOWN_MAX + 1; i++)
      post(`m-b${i}`, { from: "A1", to: "lead", kind: "blocker" })
    const batch = drainUnreadBatch(path, "lead", urgent)
    expect(batch.messages).toHaveLength(SHOWN_MAX + 1)
    expect(batch.passedOver).toBe(1)
    expect(peekUnreadMessages(path, "lead").messages).toEqual([])
  })

  it("a reset is a new process: the batch comes again (no state file in W3)", () => {
    const x = post("m-x")
    markShown(path, "A1", [x])
    resetMailboxCursor()
    expect(ids(drainUnreadMessages(path, "A1"))).toEqual(["m-x"])
  })
})

describe("durable cursor file (S2 4.3, 25-delivery-state.md, W7)", () => {
  let dir: string
  let path: string
  beforeEach(() => {
    resetMailboxCursor()
    dir = mkdtempSync(join(tmpdir(), "subagents-cursor-"))
    path = join(dir, "lead.mailbox.jsonl")
  })
  afterEach(() => {
    resetMailboxCursor()
    rmSync(dir, { recursive: true, force: true })
  })
  function post(id: string, over: Partial<MailMessage> = {}): MailMessage {
    const m = msg({ id, from: "lead", to: "A1", body: `body ${id}`, ...over })
    postMessage(path, m)
    return m
  }
  const ids = (ms: readonly MailMessage[]) => ms.map((m) => m.id)
  const readState = (reader: string) => {
    const file = cursorFileFor(path, reader)
    if (!file) throw new Error("no cursor file path")
    return JSON.parse(readFileSync(file, "utf-8"))
  }
  const newProcess = () => resetMailboxCursor()

  it("T2: drain all, commit: the file has offset = end and shown = []", () => {
    post("m-1")
    post("m-2")
    expect(ids(drainUnreadMessages(path, "A1"))).toEqual(["m-1", "m-2"])
    commitMailboxCursor(path, "A1")
    const s = readState("A1")
    expect(s).toEqual({ v: 1, offset: statSync(path).size, shown: [] })
    expect(newProcess()).toBeUndefined()
    expect(drainUnreadMessages(path, "A1")).toEqual([])
  })

  it("T6: a mark with no commit comes again in a new process; with a commit it does not", () => {
    const x = post("m-x")
    markShown(path, "A1", [x])
    newProcess()
    expect(ids(drainUnreadMessages(path, "A1"))).toEqual(["m-x"])
    commitMailboxCursor(path, "A1")
    newProcess()
    expect(drainUnreadMessages(path, "A1")).toEqual([])
  })

  it("T6: no commit call means the state file does not change", () => {
    post("m-1")
    peekUnreadMessages(path, "A1")
    commitMailboxCursor(path, "A1")
    const before = readFileSync(cursorFileFor(path, "A1") as string, "utf-8")
    post("m-2")
    drainUnreadMessages(path, "A1")
    expect(readFileSync(cursorFileFor(path, "A1") as string, "utf-8")).toBe(before)
  })

  it("T3: five unread, mark 2 and 4, commit: offset stays and shown has 2 keys", () => {
    const all = ["m-1", "m-2", "m-3", "m-4", "m-5"].map((i) => post(i))
    markShown(path, "A1", [all[1], all[3]] as MailMessage[])
    commitMailboxCursor(path, "A1")
    const s = readState("A1")
    expect(s.offset).toBe(0)
    expect(s.shown.length).toBe(2)
    newProcess()
    expect(ids(drainUnreadMessages(path, "A1"))).toEqual(["m-1", "m-3", "m-5"])
    commitMailboxCursor(path, "A1")
    expect(readState("A1")).toEqual({ v: 1, offset: statSync(path).size, shown: [] })
  })

  it("T4: keep filter; commit; a new process keeps the note unread and the blocker done", () => {
    const urgent = (m: MailMessage) => m.kind === "blocker"
    post("m-n1", { from: "A1", to: "lead", kind: "note" })
    post("m-b1", { from: "A1", to: "lead", kind: "blocker" })
    expect(ids(drainUnreadMessages(path, "lead", urgent))).toEqual(["m-b1"])
    commitMailboxCursor(path, "lead")
    const s = readState("lead")
    expect(s.offset).toBe(0)
    expect(s.shown).toEqual(["m-b1"])
    newProcess()
    expect(drainUnreadMessages(path, "lead", urgent)).toEqual([])
    expect(ids(peekUnreadMessages(path, "lead").messages)).toEqual(["m-n1"])
  })

  it("E4/E5: the commit merges and never makes the file smaller", () => {
    const a = post("m-1")
    const b = post("m-2")
    // This process has the messages in memory, marked but not committed yet.
    markShown(path, "A1", [a, b])
    // Another process wrote a file with a larger offset, a key and a floor.
    const end = statSync(path).size
    writeFileSync(
      cursorFileFor(path, "A1") as string,
      JSON.stringify({ v: 1, offset: end, shown: [], broadcastFloor: 5 }),
    )
    const c = post("m-3")
    markShown(path, "A1", [c])
    commitMailboxCursor(path, "A1")
    const s = readState("A1")
    expect(s.offset).toBe(statSync(path).size)
    expect(s.shown).toEqual([])
    expect(s.broadcastFloor).toBe(5)
  })

  it("T10/E8: no shown, corrupt file and unknown v load as an empty state", () => {
    post("m-1")
    const file = cursorFileFor(path, "A1") as string
    writeFileSync(file, JSON.stringify({ v: 1, offset: 0 }))
    expect(ids(drainUnreadMessages(path, "A1"))).toEqual(["m-1"])
    newProcess()
    writeFileSync(file, "{not json")
    expect(ids(peekUnreadMessages(path, "A1").messages)).toEqual(["m-1"])
    newProcess()
    writeFileSync(file, JSON.stringify({ v: 2, offset: 10, shown: ["m-1"] }))
    expect(ids(peekUnreadMessages(path, "A1").messages)).toEqual(["m-1"])
  })

  it("T7: a spawn sets offset to the end, so old broadcasts give nothing", () => {
    post("m-old", { from: "A2", to: "*" })
    initReaderCursor(path, "A3", { mode: "spawn" })
    expect(readState("A3")).toEqual({ v: 1, offset: statSync(path).size, shown: [] })
    newProcess()
    expect(drainUnreadMessages(path, "A3")).toEqual([])
    post("m-new", { from: "A2", to: "*" })
    expect(ids(drainUnreadMessages(path, "A3"))).toEqual(["m-new"])
  })

  it("T7: the spawn offset is after the last newline, never a partial line", () => {
    post("m-1")
    appendFileSync(path, '{"id":"m-part","from":"lead","to":"A3"')
    const whole = statSync(path).size
    initReaderCursor(path, "A3", { mode: "spawn" })
    expect(readState("A3").offset).toBe(whole - '{"id":"m-part","from":"lead","to":"A3"'.length)
    appendFileSync(path, ',"ts":"t","kind":"note","body":"late"}\n')
    // The offset is at the start of that line, so the line is not lost.
    expect(drainUnreadMessages(path, "A3").map((m) => m.body)).toEqual(["late"])
  })

  it("T8: a continue keeps offset and shown and sets broadcastFloor = end", () => {
    const a = post("m-1", { from: "lead", to: "A3" })
    markShown(path, "A3", [a])
    commitMailboxCursor(path, "A3")
    const before = readState("A3")
    post("m-bc", { from: "lead", to: "*" })
    initReaderCursor(path, "A3", { mode: "continue" })
    const s = readState("A3")
    expect(s.offset).toBe(before.offset)
    expect(s.shown).toEqual(before.shown)
    expect(s.broadcastFloor).toBe(statSync(path).size)
  })

  it("T8: a continue skips a broadcast below the floor and keeps mail to its id", () => {
    post("m-bc-old", { from: "lead", to: "*" })
    initReaderCursor(path, "A3", { mode: "continue" })
    post("m-bc-new", { from: "lead", to: "*" })
    post("m-to-id", { from: "lead", to: "A3" })
    expect(ids(drainUnreadMessages(path, "A3"))).toEqual(["m-bc-new", "m-to-id"])
  })

  it("T8: a continue with no state file sets offset to the end", () => {
    post("m-1", { from: "lead", to: "A3" })
    initReaderCursor(path, "A3", { mode: "continue" })
    expect(readState("A3")).toEqual({ v: 1, offset: statSync(path).size, shown: [] })
  })

  it("a reader name that cannot name a file writes no file", () => {
    post("m-1")
    expect(cursorFileFor(path, "A/1")).toBeUndefined()
    commitMailboxCursor(path, "A/1")
    initReaderCursor(path, "A/1", { mode: "spawn" })
    expect(existsSync(join(dir, "lead.mailbox.cursor.A/1.json"))).toBe(false)
    expect(ids(drainUnreadMessages(path, "A/1"))).toEqual([])
  })

  it("S2 4.2: the worker push block has the mailbox sideband mark, and commit writes", () => {
    post("m-1")
    const drain = createWorkerMailboxDrain(path, "A1")
    const blocks = drain.consumeAll()
    expect(blocks[0]?.sideband).toEqual({ kind: "mailbox" })
    expect(existsSync(cursorFileFor(path, "A1") as string)).toBe(false)
    drain.commit()
    expect(readState("A1")).toEqual({ v: 1, offset: statSync(path).size, shown: [] })
  })
})
