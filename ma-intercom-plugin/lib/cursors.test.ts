import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import {
  advanceCursor,
  coerceCursor,
  readCursor,
  resetCursor,
  writeCursor,
  ZERO_CURSOR,
} from "./cursors.ts"

const ID = { dev: "1", ino: "2" }
const POS = { v: 1 as const, ...ID, scanEnd: 100, scanCount: 2 }

describe("byte positions", () => {
  let dir: string
  let path: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "intercom-pos-"))
    path = join(dir, "c.json")
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it("loads valid positions and drops bad ones, with the counts intact", () => {
    const marks = { seen: 2, woken: 2, read: 0 }
    const good = { ...POS, skipFrom: 50, seenEnd: 50, wokenEnd: 50, readEnd: 0 }
    expect(coerceCursor({ ...marks, pos: good })).toStrictEqual({ ...marks, pos: good })
    const bad = [
      null,
      7,
      { ...POS, v: 2 },
      { ...POS, scanEnd: -1 },
      { ...POS, scanEnd: 1.5 },
      { ...POS, scanCount: "2" },
      { ...POS, scanCount: 101 },
      { ...POS, ino: 2 },
      { ...POS, ino: "" },
      { ...POS, skipFrom: 100 },
    ]
    for (const pos of bad) expect(coerceCursor({ ...marks, pos })).toStrictEqual(marks)
    expect(coerceCursor({ ...marks, pos: { ...POS, seenEnd: "x" } })).toStrictEqual({
      ...marks,
      pos: POS,
    })
  })

  it("keeps the maximum of each position, and the other fields", () => {
    writeCursor(path, { seen: 1, woken: 2, read: 0, pos: { ...POS, seenEnd: 50 } })
    advanceCursor(path, { identity: ID, seenEnd: 100 })
    advanceCursor(path, { identity: ID, seenEnd: 40, readEnd: 60 })
    advanceCursor(path, { seen: 2 })
    expect(readCursor(path)).toStrictEqual({
      seen: 2,
      woken: 2,
      read: 0,
      pos: { ...POS, seenEnd: 100, readEnd: 60 },
    })
  })

  it("replaces the scan state, and removes skipFrom when the skip is done", () => {
    advanceCursor(path, { identity: ID, scan: { end: 90, count: 1, skipFrom: 40 } })
    expect(readCursor(path).pos).toMatchObject({ scanEnd: 90, skipFrom: 40 })
    advanceCursor(path, { identity: ID, scan: { end: 100, count: 2 } })
    expect(readCursor(path).pos).toStrictEqual(POS)
  })

  it("stores a first position with its identity, and none without one", () => {
    advanceCursor(path, { seen: 3, seenEnd: 70 })
    expect(readCursor(path)).toStrictEqual({ seen: 3, woken: 0, read: 0 })
    advanceCursor(path, { identity: ID, seenEnd: 70 })
    expect(readCursor(path).pos).toStrictEqual({ ...POS, scanEnd: 0, scanCount: 0, seenEnd: 70 })
  })

  it("ignores marks for another file, and goes back only with a reset", () => {
    const stored = { seen: 2, woken: 2, read: 2, pos: POS }
    writeCursor(path, stored)
    const other = { dev: "1", ino: "3" }
    advanceCursor(path, { identity: other, seen: 9, seenEnd: 900 })
    expect(readCursor(path)).toStrictEqual(stored)
    resetCursor(path, other)
    expect(readCursor(path)).toStrictEqual({
      ...ZERO_CURSOR,
      pos: {
        ...POS,
        ...other,
        scanEnd: 0,
        scanCount: 0,
        seenEnd: 0,
        wokenEnd: 0,
        readEnd: 0,
      },
    })
  })
})

describe("coerceCursor", () => {
  it("defaults to zero for junk", () => {
    expect(coerceCursor(null)).toEqual(ZERO_CURSOR)
    expect(coerceCursor("x")).toEqual(ZERO_CURSOR)
    expect(coerceCursor({})).toEqual(ZERO_CURSOR)
  })

  it("floors + clamps negatives to zero", () => {
    expect(coerceCursor({ seen: 3.9, woken: -2, read: 5 })).toEqual({ seen: 3, woken: 0, read: 5 })
  })
})

describe("read/write round-trip", () => {
  it("returns zero for a missing file and persists writes", () => {
    const dir = mkdtempSync(join(tmpdir(), "intercom-cursor-"))
    try {
      const path = join(dir, "c.json")
      expect(readCursor(path)).toEqual(ZERO_CURSOR)
      writeCursor(path, { seen: 2, woken: 1, read: 0 })
      expect(readCursor(path)).toEqual({ seen: 2, woken: 1, read: 0 })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("advanceCursor — monotonic merge-on-write (lost-update fix)", () => {
  it("takes the max per field and never rolls a sibling back", () => {
    const dir = mkdtempSync(join(tmpdir(), "intercom-cursor-adv-"))
    try {
      const path = join(dir, "c.json")
      // Simulate three independent advancers writing the SAME file:
      advanceCursor(path, { seen: 5 }) // attachment advances seen
      advanceCursor(path, { woken: 3 }) // heartbeat advances woken
      advanceCursor(path, { read: 9 }) // Inbox tool advances read
      expect(readCursor(path)).toEqual({ seen: 5, woken: 3, read: 9 })

      // A stale writer trying to lower a field is ignored (max wins).
      advanceCursor(path, { seen: 2 })
      expect(readCursor(path).seen).toBe(5)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
