import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import {
  clipMarker,
  type LogFs,
  type LogNotice,
  LogWriter,
  parseClipMarker,
  readJobLog,
  realLogFs,
} from "./log.ts"
import { ByteRing } from "./ring.ts"

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ma-jobs-log-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** Numbered lines like `L000001` plus a newline, 8 bytes each. */
function lines(from: number, count: number): string {
  let s = ""
  for (let i = from; i < from + count; i++) s += `L${String(i).padStart(6, "0")}\n`
  return s
}

function openFds(): number {
  try {
    return readdirSync("/dev/fd").length
  } catch {
    return 0
  }
}

describe("ByteRing", () => {
  test("keeps the last bytes in order", () => {
    const r = new ByteRing(5)
    const enc = new TextEncoder()
    r.push(enc.encode("abc"))
    r.push(enc.encode("def"))
    expect(new TextDecoder().decode(r.snapshot())).toBe("bcdef")
    expect(r.wrapped).toBe(true)
    r.push(enc.encode("0123456789"))
    expect(new TextDecoder().decode(r.snapshot())).toBe("56789")
  })
})

describe("LogWriter", () => {
  test("a small log is one file with all bytes", () => {
    const path = join(dir, "j1.log")
    const w = new LogWriter({ path, timer: false })
    w.write("hello ")
    w.write("world\n")
    w.close()
    expect(readJobLog(path)).toBe("hello world\n")
    expect(w.files()).toEqual([path])
  })

  test("rotation keeps the head and the tail with a clipped marker", () => {
    const path = join(dir, "j1.log")
    const max = 64 * 1024
    const head = 16 * 1024
    const w = new LogWriter({
      path,
      limits: { maxDiskBytes: max, headBytes: head, onCap: "rotate" },
      timer: false,
    })
    const total = 40_000
    for (let i = 0; i < total; i += 1000) {
      w.write(lines(i + 1, 1000))
      w.flush()
    }
    w.close()
    const text = readJobLog(path) ?? ""
    expect(text.startsWith("L000001\nL000002\n")).toBe(true)
    expect(text.endsWith(`L${String(total).padStart(6, "0")}\n`)).toBe(true)
    const markerLine = text.split("\n").find((l) => parseClipMarker(l) !== undefined) ?? ""
    const clipped = parseClipMarker(markerLine)?.bytes ?? -1
    expect(clipped).toBeGreaterThan(0)
    expect(clipped).toBe(w.clippedBytes)
    const kept = text.length - (markerLine.length + 1)
    expect(kept + clipped).toBe(total * 8)
    const disk = ["", ".1", ".2"]
      .map((s) => `${path}${s}`)
      .filter((p) => existsSync(p))
      .reduce((n, p) => n + statSync(p).size, 0)
    expect(disk).toBeLessThanOrEqual(max + 64 * 1024)
    expect(w.files()).toEqual([path, `${path}.1`, `${path}.2`])
  })

  test("onCap kill calls onCap once and stops writing", () => {
    const path = join(dir, "j1.log")
    let caps = 0
    const notices: LogNotice[] = []
    const w = new LogWriter({
      path,
      limits: { maxDiskBytes: 1024 * 1024, headBytes: 64 * 1024, onCap: "kill" },
      onCap: () => caps++,
      onNotice: (n) => notices.push(n),
      timer: false,
    })
    const chunk = "x".repeat(64 * 1024)
    for (let i = 0; i < 40; i++) w.write(chunk)
    w.close()
    expect(caps).toBe(1)
    expect(notices.filter((n) => n.kind === "cap")).toHaveLength(1)
    const size = statSync(path).size + statSync(`${path}.2`).size
    expect(size).toBeLessThanOrEqual(1024 * 1024)
  })

  test("open-append-close: the writer holds no fd between batches", () => {
    const path = join(dir, "j1.log")
    const before = openFds()
    const writers: LogWriter[] = []
    for (let i = 0; i < 50; i++) {
      const w = new LogWriter({ path: join(dir, `j${i}.log`), timer: false })
      w.write("some output\n")
      w.flush()
      writers.push(w)
    }
    expect(openFds()).toBeLessThanOrEqual(before + 2)
    const w = new LogWriter({ path, timer: false })
    w.write("a")
    w.flush()
    expect(openFds()).toBeLessThanOrEqual(before + 2)
    for (const x of writers) x.close()
  })

  test("free disk floor: one notice, no middle writes, a marker when space returns", () => {
    const path = join(dir, "j1.log")
    let free = 10
    let now = 0
    const fs: LogFs = { ...realLogFs, freeBytes: () => free }
    const notices: LogNotice[] = []
    const w = new LogWriter({
      path,
      fs,
      now: () => now,
      limits: { minFreeDiskBytes: 100 },
      onNotice: (n) => notices.push(n),
      timer: false,
    })
    w.write("lost-1\n")
    w.flush()
    now += 10_000
    w.write("lost-2\n")
    w.flush()
    expect(notices.map((n) => n.kind)).toEqual(["disk-low"])
    expect(existsSync(path)).toBe(false)
    expect(new TextDecoder().decode(w.recent().bytes)).toBe("lost-1\nlost-2\n")
    free = 1000
    now += 10_000
    w.write("back\n")
    w.flush()
    expect(notices.map((n) => n.kind)).toEqual(["disk-low", "disk-ok"])
    const text = readJobLog(path) ?? ""
    expect(text).toContain(clipMarker(14, "low disk space"))
    expect(parseClipMarker("... 14 bytes clipped (low disk space) ...")).toEqual({
      bytes: 14,
      why: "low disk space",
    })
    expect(text.endsWith("back\n")).toBe(true)
  })

  test("a failed write keeps the bytes and writes them at the next flush", () => {
    const path = join(dir, "j1.log")
    let fail = true
    const fs: LogFs = {
      ...realLogFs,
      append(p, d) {
        if (fail) throw Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" })
        realLogFs.append(p, d)
      },
    }
    const notices: LogNotice[] = []
    const w = new LogWriter({ path, fs, onNotice: (n) => notices.push(n), timer: false })
    w.write("one\n")
    w.flush()
    w.write("two\n")
    w.flush()
    expect(notices.map((n) => n.kind)).toEqual(["write-failed"])
    fail = false
    w.flush()
    expect(readJobLog(path)).toBe("one\ntwo\n")
  })
})
