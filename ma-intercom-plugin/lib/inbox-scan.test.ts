import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { advanceCursor, type Cursor, readCursor, resetCursor, writeCursor } from "./cursors.ts"
import { buildEnvelope, parseInbox, serializeEnvelope } from "./envelope.ts"
import { type InboxIo, nodeInboxIo, READ_WINDOW_BYTES } from "./inbox-reader.ts"
import { scanInbox, settledMarks } from "./inbox-scan.ts"

const FROM = { sid: "peer-2", short: "peer-2", pid: 2, host: "h", cwd: "/p", model: "m" }

function line(body: string): string {
  return serializeEnvelope(
    buildEnvelope({ from: FROM, to: "self-1", scope: "self-1", kind: "message", body }),
  )
}

const lines = (from: number, to: number): string =>
  Array.from({ length: to - from }, (_, i) => line(`m${from + i}`)).join("")

let dir: string
let inbox: string
let cursorFile: string
let bytes: number
let countingIo: InboxIo

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "intercom-scan-"))
  inbox = join(dir, "inbox.jsonl")
  cursorFile = join(dir, "cursor.json")
  bytes = 0
  countingIo = {
    stat: nodeInboxIo.stat,
    read: (target, position, length) => {
      const data = nodeInboxIo.read(target, position, length)
      bytes += data.length
      return data
    },
  }
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** One beat against the real cursor file, with a wake that always succeeds. */
function step(limit = READ_WINDOW_BYTES): { bodies: string[]; read: number; cursor: Cursor } {
  bytes = 0
  const res = scanInbox(inbox, readCursor(cursorFile), { io: countingIo, maxBytes: limit })
  if (res.reset) resetCursor(cursorFile, res.reset)
  const marks = settledMarks(res, readCursor(cursorFile).woken)
  if (marks) advanceCursor(cursorFile, marks)
  return { bodies: res.fresh.map((e) => e.env.body), read: bytes, cursor: readCursor(cursorFile) }
}

/** Run beats until the scan reaches the end. Returns all bodies that woke. */
function settle(limit: number): { woke: string[]; beats: number } {
  const woke: string[] = []
  for (let beats = 1; beats <= 200; beats += 1) {
    const before = readFileSync(cursorFile, { encoding: "utf-8", flag: "a+" })
    const res = step(limit)
    expect(res.read).toBeLessThanOrEqual(limit)
    woke.push(...res.bodies)
    if (readFileSync(cursorFile, "utf-8") === before) return { woke, beats }
  }
  throw new Error("the scan did not settle")
}

describe("scanInbox with a current position", () => {
  it("reads only the new bytes of an inbox with 500,000 lines", () => {
    const count = 500_000
    const old = line("old")
    writeFileSync(inbox, old.repeat(count))
    const stat = nodeInboxIo.stat(inbox)
    if (!stat) throw new Error("expected the inbox file")
    const { dev, ino, size } = stat
    writeCursor(cursorFile, {
      seen: count,
      woken: count,
      read: 0,
      pos: { v: 1, dev, ino, scanEnd: size, scanCount: count, wokenEnd: size },
    })
    const added = lines(0, 3)
    appendFileSync(inbox, added)
    const res = step()
    expect(res.bodies).toEqual(["m0", "m1", "m2"])
    // The new bytes, plus the one byte that proves the position follows a newline.
    expect(res.read).toBe(Buffer.byteLength(added) + 1)
    expect(res.cursor.woken).toBe(count + 3)
    expect(step().read).toBe(1)
  })

  it("does not change the cursor on an idle beat", () => {
    writeFileSync(inbox, lines(0, 2))
    expect(step().bodies).toEqual(["m0", "m1"])
    expect(scanInbox(inbox, readCursor(cursorFile)).marks).toBeNull()
  })

  it("wakes for a partial last line only after it is complete", () => {
    const late = line("late")
    writeFileSync(inbox, lines(0, 1) + late.slice(0, 20))
    expect(step().bodies).toEqual(["m0"])
    expect(step().bodies).toEqual([])
    appendFileSync(inbox, late.slice(20))
    expect(step().bodies).toEqual(["late"])
  })

  it("keeps the skip state of a long line in the cursor file", () => {
    writeFileSync(inbox, lines(0, 1) + "x".repeat(2_000))
    expect(settle(300).woke).toEqual(["m0"])
    const start = Buffer.byteLength(lines(0, 1))
    expect(readCursor(cursorFile).pos).toMatchObject({
      skipFrom: start,
      scanEnd: start + 2_000,
      wokenEnd: start,
    })
    appendFileSync(inbox, `\n${lines(1, 2)}`)
    const res = scanInbox(inbox, readCursor(cursorFile), { maxBytes: 300 })
    expect(res.oversized).toEqual([{ start, bytes: 2_001, complete: true }])
    expect(settle(300).woke).toEqual(["m1"])
    expect(readCursor(cursorFile).woken).toBe(2)
    expect(readCursor(cursorFile).pos?.skipFrom).toBeUndefined()
  })
})

describe("scanInbox while mail waits for its wake", () => {
  const hold = (limit: number): string[] => {
    const res = scanInbox(inbox, readCursor(cursorFile), { maxBytes: limit })
    if (res.marks) advanceCursor(cursorFile, res.marks)
    return res.fresh.map((e) => e.env.body)
  }

  it("moves the scan, keeps `woken`, and gives each message one time", () => {
    writeFileSync(inbox, lines(0, 40))
    writeCursor(cursorFile, { seen: 0, woken: 7, read: 0 })
    const bodies = Array.from({ length: 30 }, () => hold(1_000)).flat()
    expect(bodies).toEqual(Array.from({ length: 33 }, (_, i) => `m${i + 7}`))
    expect(readCursor(cursorFile)).toMatchObject({
      woken: 7,
      pos: { scanCount: 40, wokenEnd: Buffer.byteLength(lines(0, 7)) },
    })
    expect(settle(1_000).woke).toEqual([])
    expect(readCursor(cursorFile).woken).toBe(40)
  })
})

describe("scanInbox with counts only", () => {
  it("rebuilds the position in bounded beats with no wake for old mail", () => {
    writeFileSync(inbox, lines(0, 40))
    writeCursor(cursorFile, { seen: 38, woken: 38, read: 5 })
    const first = step(1_000)
    expect(first.bodies).toEqual([])
    expect(first.cursor.pos?.scanEnd).toBeGreaterThan(0)
    expect(first.cursor.woken).toBe(38)
    const rest = settle(1_000)
    expect(rest.beats).toBeGreaterThan(3)
    expect(rest.woke).toEqual(["m38", "m39"])
    const end = readCursor(cursorFile)
    expect(end).toMatchObject({ seen: 38, woken: 40, read: 5 })
    const size = Buffer.byteLength(lines(0, 40))
    expect(end.pos).toMatchObject({ scanEnd: size, scanCount: 40, wokenEnd: size })
  })

  it("repeats instead of skipping when the counts are larger than the file", () => {
    writeFileSync(inbox, lines(0, 2))
    writeCursor(cursorFile, { seen: 9, woken: 9, read: 9 })
    expect(settle(1_000).woke).toEqual(["m0", "m1"])
    expect(readCursor(cursorFile)).toMatchObject({ seen: 0, woken: 2, read: 0 })
  })

  it("an old writer that drops the extra fields causes only a new scan", () => {
    writeFileSync(inbox, lines(0, 10))
    settle(1_000)
    const { seen, woken, read } = readCursor(cursorFile)
    writeFileSync(cursorFile, JSON.stringify({ seen, woken, read }))
    expect(settle(1_000).woke).toEqual([])
    appendFileSync(inbox, lines(10, 11))
    expect(settle(1_000).woke).toEqual(["m10"])
  })

  it("gives an old reader correct counts when the file has invalid lines", () => {
    writeFileSync(inbox, `junk\n${lines(0, 3)}\n{}\n${lines(3, 5)}`)
    settle(1_000)
    const old = JSON.parse(readFileSync(cursorFile, "utf-8")) as { woken: number }
    expect(old.woken).toBe(parseInbox(readFileSync(inbox, "utf-8")).length)
  })
})

describe("scanInbox and the positions of other writers", () => {
  const id = () => {
    const stat = nodeInboxIo.stat(inbox)
    if (!stat) throw new Error("expected the inbox file")
    return { dev: stat.dev, ino: stat.ino }
  }

  it("sets a count when the scan gets to its position, and not before", () => {
    writeFileSync(inbox, lines(0, 20))
    const seenEnd = Buffer.byteLength(lines(0, 15))
    advanceCursor(cursorFile, { identity: id(), seenEnd })
    expect(step(1_000).cursor.seen).toBe(0)
    settle(1_000)
    expect(readCursor(cursorFile)).toMatchObject({ seen: 15, woken: 20, read: 0 })
  })

  it("sets a count for a position at the end of the last scan", () => {
    writeFileSync(inbox, lines(0, 3))
    settle(1_000)
    const end = Buffer.byteLength(lines(0, 3))
    advanceCursor(cursorFile, { identity: id(), seenEnd: end, readEnd: end })
    appendFileSync(inbox, lines(3, 4))
    expect(step().bodies).toEqual(["m3"])
    expect(readCursor(cursorFile)).toMatchObject({ seen: 3, woken: 4, read: 3 })
  })

  it("still rebuilds from the counts when another writer stored the first position", () => {
    writeFileSync(inbox, lines(0, 20))
    writeCursor(cursorFile, { seen: 18, woken: 18, read: 0 })
    advanceCursor(cursorFile, { identity: id(), seenEnd: Buffer.byteLength(lines(0, 20)) })
    expect(settle(1_000).woke).toEqual(["m18", "m19"])
    expect(readCursor(cursorFile)).toMatchObject({ seen: 20, woken: 20 })
  })

  it("does not skip mail when the stored scan count is wrong", () => {
    writeFileSync(inbox, lines(0, 5))
    for (const scanCount of [3, 7]) {
      writeCursor(cursorFile, { seen: 0, woken: 0, read: 0 })
      settle(1_000)
      const good = readCursor(cursorFile)
      if (!good.pos) throw new Error("expected positions")
      writeCursor(cursorFile, { ...good, pos: { ...good.pos, scanCount } })
      appendFileSync(inbox, line("next"))
      expect(settle(1_000).woke).toEqual(["next"])
    }
  })

  it("repeats and does not stall when the woken count is wrong", () => {
    writeFileSync(inbox, lines(0, 20))
    settle(1_000)
    const good = readCursor(cursorFile)
    writeCursor(cursorFile, { ...good, woken: 25 })
    appendFileSync(inbox, lines(20, 40))
    expect(settle(1_000).woke).toHaveLength(40)
    expect(readCursor(cursorFile)).toMatchObject({ woken: 40, pos: { scanCount: 40 } })
  })
})

describe("scanInbox with a different file", () => {
  beforeEach(() => {
    writeFileSync(inbox, lines(0, 5))
    settle(READ_WINDOW_BYTES)
    advanceCursor(cursorFile, { seen: 5, read: 5 })
  })

  const expectRestart = (): void => {
    expect(step().bodies).toEqual(["new"])
    expect(readCursor(cursorFile)).toMatchObject({ seen: 0, woken: 1, read: 0 })
  }

  it("starts again after a truncation", () => {
    truncateSync(inbox, 0)
    appendFileSync(inbox, line("new"))
    expectRestart()
  })

  it("starts again after a replacement of any size", () => {
    const other = join(dir, "other.jsonl")
    writeFileSync(other, line("new") + "junk\n".repeat(1_000))
    renameSync(other, inbox)
    expectRestart()
  })

  it("starts again when the byte before the position is not a newline", () => {
    writeFileSync(inbox, `${line("new")}${"y".repeat(5_000)}\n`)
    expectRestart()
  })

  it("starts again when the file is absent", () => {
    rmSync(inbox)
    expect(step().cursor).toEqual({ seen: 0, woken: 0, read: 0 })
    writeFileSync(inbox, line("new"))
    expectRestart()
  })
})
