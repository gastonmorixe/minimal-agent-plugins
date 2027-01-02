/**
 * The beat scan and the turn attachment together, on one inbox and one cursor
 * file: a changed device number, exact counts, and a randomized run.
 *
 * @module lib/inbox-delivery.test
 */

import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { pluginSideband } from "../../tests/support/sideband.ts"
import { InboxAttachment } from "../handlers/inbox_attachment.ts"

import { advanceCursor, type Cursor, readCursor, resetCursor, writeCursor } from "./cursors.ts"
import { buildEnvelope, parseInbox, serializeEnvelope } from "./envelope.ts"
import { isPositionValid, nodeInboxIo } from "./inbox-reader.ts"
import { scanInbox, settledMarks } from "./inbox-scan.ts"
import { cursorPath, inboxPath } from "./paths.ts"

const sb = await pluginSideband()
const SID = "me-1"
const FROM = { sid: "peer-1", short: "peer-1", pid: 1, host: "h", cwd: "/p", model: "m" }

let home: string
let inbox: string
let cursorFile: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "intercom-delivery-"))
  const env = { MINIMAL_AGENT_HOME: home }
  inbox = inboxPath(SID, env)
  cursorFile = cursorPath(SID, env)
  mkdirSync(dirname(inbox), { recursive: true })
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

function line(body: string): string {
  return serializeEnvelope(
    buildEnvelope({ from: FROM, to: SID, scope: SID, kind: "message", body }),
  )
}

const lines = (from: number, to: number): string =>
  Array.from({ length: to - from }, (_, i) => line(`m${from + i}.`)).join("")

/** One beat with a wake that succeeds. `between` runs before its cursor write. */
function beat(maxBytes = 100_000, between?: () => void): string[] {
  const stored = readCursor(cursorFile)
  const scan = scanInbox(inbox, stored, { maxBytes })
  between?.()
  if (scan.reset) resetCursor(cursorFile, scan.reset)
  const marks = settledMarks(scan, scan.reset ? 0 : stored.woken)
  if (marks) advanceCursor(cursorFile, marks)
  return scan.fresh.map((item) => item.env.body)
}

/** One turn that the model answers at once, in a new process. */
function attach(windowBytes = 100_000): string | null {
  const env = { MINIMAL_AGENT_HOME: home }
  const producer = new InboxAttachment(SID, env, sb, { windowBytes })
  const block = producer.toAttachment()
  if (block) producer.onDelivery(block, "answered")
  return block?.text ?? null
}

function positions(): NonNullable<Cursor["pos"]> {
  const { pos } = readCursor(cursorFile)
  if (!pos) throw new Error("expected positions")
  return pos
}

describe("a changed device number", () => {
  beforeEach(() => {
    writeFileSync(inbox, lines(0, 5))
    beat()
    attach()
    const end = statSync(inbox).size
    advanceCursor(cursorFile, { read: 4, readEnd: end })
    const cursor = readCursor(cursorFile)
    writeCursor(cursorFile, { ...cursor, read: 5, pos: { ...positions(), dev: "old-device" } })
  })

  it("is the same file for isPositionValid", () => {
    const pos = positions()
    expect(isPositionValid(inbox, pos.scanEnd, pos)).toBe(true)
    expect(isPositionValid(inbox, pos.scanEnd, { ...pos, ino: "0" })).toBe(false)
  })

  it("beat first: no wake, no replay, and the new device is stored", () => {
    expect(beat()).toEqual([])
    expect(attach()).toBeNull()
    expect(readCursor(cursorFile)).toMatchObject({ seen: 5, woken: 5, read: 5 })
    expect(positions().dev).toBe(String(statSync(inbox).dev))
  })

  it("attachment first: shows only new mail, and the new device is stored", () => {
    expect(attach()).toBeNull()
    appendFileSync(inbox, lines(5, 6))
    const text = attach()
    expect(text).toContain('count="1"')
    expect(text).toContain("m5.")
    expect(positions().dev).toBe(String(statSync(inbox).dev))
    expect(beat()).toEqual(["m5."])
    expect(readCursor(cursorFile)).toMatchObject({ seen: 6, woken: 6, read: 5 })
  })

  it("a changed inode is still another file", () => {
    const other = `${inbox}.new`
    writeFileSync(other, lines(10, 20))
    renameSync(other, inbox)
    expect(beat()).toHaveLength(10)
    expect(readCursor(cursorFile)).toMatchObject({ seen: 0, woken: 10, read: 0 })
  })
})

describe("exact counts at the stored positions", () => {
  it("lowers a count that an old version made too high", () => {
    writeFileSync(inbox, lines(0, 3))
    beat()
    const end = statSync(inbox).size
    advanceCursor(cursorFile, { seen: 4, seenEnd: end, read: 4, readEnd: end })
    appendFileSync(inbox, lines(3, 5))
    beat()
    expect(readCursor(cursorFile)).toMatchObject({ seen: 3, woken: 5, read: 3 })
  })

  it("does not replay all mail when only such a count is above the file", () => {
    writeFileSync(inbox, lines(0, 3))
    beat()
    advanceCursor(cursorFile, { seen: 4, seenEnd: statSync(inbox).size })
    expect(beat()).toEqual([])
    expect(readCursor(cursorFile)).toMatchObject({ seen: 3, woken: 3 })
  })

  it("counts a position that another process stored during the beat", () => {
    writeFileSync(inbox, lines(0, 3))
    attach()
    appendFileSync(inbox, lines(3, 5))
    const { dev, ino } = positions()
    const seenEnd = statSync(inbox).size
    beat(100_000, () => advanceCursor(cursorFile, { identity: { dev, ino }, seenEnd }))
    expect(readCursor(cursorFile)).toMatchObject({ seen: 5, woken: 5 })
  })

  it("keeps a count with no stored position", () => {
    writeFileSync(inbox, lines(0, 3))
    writeCursor(cursorFile, { seen: 2, woken: 3, read: 1 })
    beat()
    expect(readCursor(cursorFile)).toMatchObject({ seen: 2, woken: 3, read: 1 })
  })
})

/** A small seeded generator (mulberry32). Gives numbers from 0 to below 1. */
function seeded(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

describe("random sequences", () => {
  const WINDOW = 3_000

  /** Run one sequence, then check that both channels gave all mail. */
  function runSequence(seed: number): void {
    const random = seeded(seed)
    const pick = (n: number): number => Math.floor(random() * n)
    rmSync(cursorFile, { force: true })
    writeFileSync(inbox, "")
    let next = 0
    let rest = ""
    let current: string[] = []
    const woken = new Set<string>()
    const shown = new Set<string>()

    const append = (count: number): void => {
      if (rest) appendFileSync(inbox, rest)
      rest = ""
      for (let i = 0; i < count; i += 1) {
        const body = `m${next}.`
        next += 1
        current.push(body)
        appendFileSync(inbox, line(body + "x".repeat(pick(80))))
      }
    }
    const bodiesOf = (text: string): string[] => text.match(/\bm\d+\./g) ?? []
    const addWoken = (bodies: readonly string[]): void => {
      for (const body of bodies) for (const name of bodiesOf(body)) woken.add(name)
    }
    const attachment = (): boolean => {
      const text = attach(WINDOW)
      if (text === null) return false
      // A summary covers all complete mail that is in the file now.
      const covered = text.includes("[summary]") ? readFileSync(inbox, "utf-8") : text
      const complete = covered === text ? text : covered.slice(0, covered.lastIndexOf("\n") + 1)
      for (const name of bodiesOf(complete)) shown.add(name)
      return true
    }
    const operations: (() => void)[] = [
      () => append(1 + pick(4)),
      () => append(pick(30)),
      () => {
        append(0)
        const body = `m${next}.`
        next += 1
        current.push(body)
        const full = line(body)
        const cut = random() < 0.5 ? full.length - 1 : 1 + pick(full.length - 1)
        appendFileSync(inbox, full.slice(0, cut))
        rest = full.slice(cut)
      },
      () => addWoken(beat(WINDOW)),
      () => addWoken(beat(WINDOW, attachment)),
      attachment,
      () => {
        // An old version counts a valid last line with no newline, and drops `pos`.
        const all = parseInbox(readFileSync(inbox, "utf-8")).map((env) => env.body)
        const cursor = readCursor(cursorFile)
        const isBeat = random() < 0.5
        if (isBeat) addWoken(all.slice(cursor.woken))
        else for (const body of all.slice(cursor.seen)) for (const n of bodiesOf(body)) shown.add(n)
        const { seen, read } = cursor
        const marks = isBeat
          ? { seen, woken: Math.max(cursor.woken, all.length), read }
          : { seen: Math.max(seen, all.length), woken: cursor.woken, read }
        writeCursor(cursorFile, marks)
      },
      () => {
        // With no stored position, counts alone cannot show a replacement.
        addWoken(beat(WINDOW))
        const other = `${inbox}.new`
        writeFileSync(other, "")
        renameSync(other, inbox)
        rest = ""
        current = []
        // An old version that runs before both of these keeps the old counts.
        append(1)
        if (random() < 0.5) addWoken(beat(WINDOW))
        else attachment()
      },
    ]
    for (let i = 0; i < 25; i += 1) operations[pick(operations.length)]?.()

    append(1)
    for (let i = 0; i < 20; i += 1) addWoken(beat(WINDOW))
    for (let i = 0; i < 20 && attachment(); i += 1);
    for (let i = 0; i < 20; i += 1) addWoken(beat(WINDOW))
    const total = parseInbox(readFileSync(inbox, "utf-8")).length
    const { seen, woken: wokenCount } = readCursor(cursorFile)
    expect({
      seed,
      notWoken: current.filter((name) => !woken.has(name)),
      notShown: current.filter((name) => !shown.has(name)),
      seen,
      woken: wokenCount,
    }).toEqual({ seed, notWoken: [], notShown: [], seen: total, woken: total })
  }

  it("gives each message by a wake and by the attachment, and ends with exact counts", () => {
    for (let seed = 1; seed <= 30; seed += 1) runSequence(seed)
  })

  it("uses the real file identity", () => {
    writeFileSync(inbox, "")
    expect(nodeInboxIo.stat(inbox)?.ino).toBe(String(statSync(inbox, { bigint: true }).ino))
  })
})
