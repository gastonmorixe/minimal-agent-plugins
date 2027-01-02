import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { buildEnvelope, serializeEnvelope } from "./envelope.ts"
import {
  type InboxIo,
  type InboxSlice,
  isPositionValid,
  nodeInboxIo,
  readForward,
  readTail,
} from "./inbox-reader.ts"

const FROM = { sid: "peer-2", short: "peer-2", pid: 2, host: "h", cwd: "/p", model: "m" }

function line(body: string): string {
  return serializeEnvelope(
    buildEnvelope({ from: FROM, to: "self-1", scope: "self-1", kind: "message", body }),
  )
}

const size = (text: string): number => Buffer.byteLength(text)

let dir: string
let path: string
let bytes: number
let countingIo: InboxIo

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "intercom-reader-"))
  path = join(dir, "inbox.jsonl")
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

const bodies = (slice: InboxSlice): string[] => slice.items.map((item) => item.env.body)

/** Read one step of the test file. */
function forward(start: number, maxBytes = 1_000, skipFrom?: number): InboxSlice {
  return readForward(path, start, {
    io: countingIo,
    maxBytes,
    ...(skipFrom === undefined ? {} : { skipFrom }),
  })
}

describe("readForward", () => {
  it("reads only from the start byte and gives the byte range of each envelope", () => {
    const old = line("old")
    const text = old + line("a") + line("b")
    writeFileSync(path, text)
    const res = forward(size(old))
    expect(bodies(res)).toEqual(["a", "b"])
    expect(res.items[0]).toMatchObject({ start: size(old), end: size(old + line("a")) })
    expect(res).toMatchObject({ end: size(text), size: size(text), more: false, oversized: [] })
    expect(res.bytesRead).toBe(bytes)
    expect(bytes).toBe(size(line("a") + line("b")))
  })

  it("leaves a partial last line unread until it is complete", () => {
    const late = line("late")
    writeFileSync(path, line("a") + late.slice(0, 30))
    const first = forward(0)
    expect(bodies(first)).toEqual(["a"])
    expect(first).toMatchObject({ end: size(line("a")), more: false })
    appendFileSync(path, late.slice(30))
    expect(bodies(forward(first.end))).toEqual(["late"])
  })

  it("keeps multibyte text correct across every window boundary", () => {
    const texts = ["ñandú 日本語", "😀😀😀", "é"]
    const text = texts.map(line).join("")
    writeFileSync(path, text)
    const longest = Math.max(...texts.map((b) => size(line(b))))
    for (let limit = longest; limit < longest * 2; limit += 1) {
      const got: string[] = []
      let at = 0
      for (let i = 0; i < 10 && at < size(text); i += 1) {
        const res = forward(at, limit)
        expect(res.bytesRead).toBeLessThanOrEqual(limit)
        got.push(...bodies(res))
        at = res.end
      }
      expect(got).toEqual(texts)
    }
  })

  it("skips invalid complete lines", () => {
    const text = `junk\n\n{"id":"x"}\n${line("ok")}[]\n`
    writeFileSync(path, text)
    const res = forward(0)
    expect(bodies(res)).toEqual(["ok"])
    expect(res.end).toBe(size(text))
  })

  it("skips a line over the window in bounded steps and completes it once", () => {
    const before = line("before")
    const big = line("x".repeat(1_000))
    const text = before + big + line("after")
    writeFileSync(path, text)
    const got: string[] = []
    const complete: unknown[] = []
    let res = forward(0, 300)
    for (let i = 0; i < 20; i += 1) {
      expect(res.bytesRead).toBeLessThanOrEqual(300)
      got.push(...bodies(res))
      complete.push(...res.oversized.filter((o) => o.complete))
      if (!res.more) break
      res = forward(res.end, 300, res.skipFrom)
    }
    expect(got).toEqual(["before", "after"])
    expect(complete).toEqual([{ start: size(before), bytes: size(big), complete: true }])
    expect(res.end).toBe(size(text))
  })

  it("keeps the skip state while the long line has no newline", () => {
    writeFileSync(path, "x".repeat(1_000))
    let res = forward(0, 300)
    for (let i = 0; i < 6; i += 1) res = forward(res.end, 300, res.skipFrom)
    expect(res).toMatchObject({
      end: 1_000,
      skipFrom: 0,
      more: false,
      bytesRead: 0,
      oversized: [{ start: 0, bytes: 1_000, complete: false }],
    })
    appendFileSync(path, `yy\n${line("after")}`)
    res = forward(res.end, 300, res.skipFrom)
    expect(res.oversized).toEqual([{ start: 0, bytes: 1_003, complete: true }])
    expect(bodies(res)).toEqual(["after"])
    expect(res.skipFrom).toBeUndefined()
  })

  it("gives an empty slice for an absent file", () => {
    expect(forward(0)).toMatchObject({ items: [], end: 0, size: 0, more: false, identity: null })
  })
})

describe("readTail", () => {
  const tail = (maxBytes: number) => readTail(path, { maxBytes, io: countingIo })

  it("returns the whole file when it fits", () => {
    writeFileSync(path, line("a") + line("b"))
    const res = tail(1_000)
    expect(bodies(res)).toEqual(["a", "b"])
    expect(res.hasOlder).toBe(false)
  })

  it("drops the first partial line and a partial last line, within the limit", () => {
    const text = ["a", "b", "ñ", "d"].map(line).join("")
    writeFileSync(path, `${text}{"partial`)
    const limit = size(line("ñ") + line("d")) + 20
    const res = tail(limit)
    expect(bodies(res)).toEqual(["ñ", "d"])
    expect(res.items[0]?.start).toBe(size(line("a") + line("b")))
    expect(res).toMatchObject({ end: size(text), hasOlder: true })
    expect(bytes).toBeLessThanOrEqual(limit)
  })

  it("has no items when one line is longer than the tail", () => {
    const big = line("x".repeat(1_000))
    writeFileSync(path, big)
    expect(tail(100)).toMatchObject({ items: [], end: size(big), hasOlder: true })
    writeFileSync(path, big.slice(0, -1))
    expect(tail(100)).toMatchObject({ items: [], end: 0, hasOlder: true })
  })

  it("is empty for an absent file", () => {
    expect(tail(100)).toMatchObject({ items: [], hasOlder: false, identity: null })
  })
})

describe("isPositionValid", () => {
  it("accepts a line position only, in the same file", () => {
    writeFileSync(path, line("a") + line("b"))
    const { identity } = forward(0)
    if (!identity) throw new Error("expected an identity")
    const end = size(line("a"))
    expect(isPositionValid(path, 0, identity)).toBe(true)
    expect(isPositionValid(path, end, identity)).toBe(true)
    expect(isPositionValid(path, end - 1, identity)).toBe(false)
    expect(isPositionValid(path, end * 3, identity)).toBe(false)
    expect(isPositionValid(path, end, { ...identity, ino: "0" })).toBe(false)
    rmSync(path)
    expect(isPositionValid(path, 0, identity)).toBe(false)
  })
})
