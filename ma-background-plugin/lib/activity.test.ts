import { describe, expect, test } from "bun:test"

import { type ActivityIO, ActivityTracker, type LogStat, TAIL_BYTES } from "./activity.ts"
import { type JobRecord, jobId, pid } from "./types.ts"

/** A fake log store: the content and the change time of each path. */
class FakeIO implements ActivityIO {
  readonly files = new Map<string, { bytes: Uint8Array; mtimeMs: number }>()
  reads: Array<{ position: number; length: number }> = []
  failReads = false

  write(path: string, text: string, mtimeMs: number): void {
    this.files.set(path, { bytes: new TextEncoder().encode(text), mtimeMs })
  }
  stat(path: string): LogStat | undefined {
    const f = this.files.get(path)
    return f ? { size: f.bytes.length, mtimeMs: f.mtimeMs } : undefined
  }
  read(path: string, position: number, length: number): Uint8Array | undefined {
    this.reads.push({ position, length })
    if (this.failReads) return undefined
    return this.files.get(path)?.bytes.subarray(position, position + length)
  }
}

const START = Date.parse("2026-06-04T00:00:00.000Z")

function rec(id = "j1"): JobRecord {
  return {
    id: jobId(id),
    command: "x",
    cwd: "/tmp",
    runnerPid: pid(1),
    timeoutMs: 0,
    spawnedAt: new Date(START).toISOString(),
    status: { kind: "running", pid: pid(2), startedAt: new Date(START).toISOString() },
    logPath: `/logs/${id}.log`,
    statusPath: `/logs/${id}.status.json`,
  }
}

describe("ActivityTracker", () => {
  test("no log yet: silent since the job start, no tail", () => {
    const t = new ActivityTracker(new FakeIO())
    const a = t.probe(rec(), START + 5_000)
    expect(a.lastGrowthAt).toBe(START)
    expect(a.tail).toEqual({})
  })

  test("the first probe uses the file change time as the last growth", () => {
    const io = new FakeIO()
    io.write("/logs/j1.log", "line one\n", START + 3_000)
    const a = new ActivityTracker(io).probe(rec(), START + 60_000)
    expect(a.lastGrowthAt).toBe(START + 3_000)
    expect(a.tail.last).toBe("line one")
  })

  test("growth sets the last growth to now, no growth keeps it and does not read", () => {
    const io = new FakeIO()
    io.write("/logs/j1.log", "a\n", START + 1_000)
    const t = new ActivityTracker(io)
    t.probe(rec(), START + 1_000)
    io.write("/logs/j1.log", "a\nb\n", START + 9_000)
    expect(t.probe(rec(), START + 10_000).lastGrowthAt).toBe(START + 10_000)
    const reads = io.reads.length
    const same = t.probe(rec(), START + 50_000)
    expect(same.lastGrowthAt).toBe(START + 10_000)
    expect(same.tail.last).toBe("b")
    expect(io.reads.length).toBe(reads)
  })

  test("a shrink (a new log) starts again from the new content", () => {
    const io = new FakeIO()
    io.write("/logs/j1.log", "old long line\n", START)
    const t = new ActivityTracker(io)
    t.probe(rec(), START + 1_000)
    io.write("/logs/j1.log", "new\n", START + 2_000)
    const a = t.probe(rec(), START + 3_000)
    expect(a.tail.last).toBe("new")
    expect(a.size).toBe(4)
    expect(a.lastGrowthAt).toBe(START + 3_000)
  })

  test("a large log reads only the last TAIL_BYTES and drops the cut first line", () => {
    const io = new FakeIO()
    const big = `${"x".repeat(TAIL_BYTES * 3)}\nlast line\n`
    io.write("/logs/j1.log", big, START)
    const a = new ActivityTracker(io).probe(rec(), START + 1_000)
    expect(io.reads.at(-1)?.length).toBe(TAIL_BYTES)
    expect(a.tail.last).toBe("last line")
  })

  test("retain forgets the other jobs", () => {
    const io = new FakeIO()
    io.write("/logs/j1.log", "a\n", START)
    const t = new ActivityTracker(io)
    t.probe(rec("j1"), START)
    t.retain(new Set(["j2"]))
    io.write("/logs/j1.log", "a\n", START + 7_000)
    // Forgotten: the next probe is a first probe again (it uses the mtime).
    expect(t.probe(rec("j1"), START + 9_000).lastGrowthAt).toBe(START + 7_000)
  })

  test("the same size with a new change time reads the log again", () => {
    const io = new FakeIO()
    io.write("/logs/j1.log", "aaa\n", START + 1_000)
    const t = new ActivityTracker(io)
    t.probe(rec(), START + 1_000)
    io.write("/logs/j1.log", "bbb\n", START + 5_000)
    const a = t.probe(rec(), START + 6_000)
    expect(a.tail.last).toBe("bbb")
    expect(a.lastGrowthAt).toBe(START + 6_000)
  })

  test("a failed read keeps the previous tail and does not save the new size", () => {
    const io = new FakeIO()
    io.write("/logs/j1.log", "a\n", START + 1_000)
    const t = new ActivityTracker(io)
    t.probe(rec(), START + 1_000)
    io.write("/logs/j1.log", "a\nb\n", START + 2_000)
    io.failReads = true
    const failed = t.probe(rec(), START + 3_000)
    expect(failed.tail.last).toBe("a")
    expect(failed.size).toBe(2)
    // The next tick tries again, because the new size was not saved.
    io.failReads = false
    const ok = t.probe(rec(), START + 4_000)
    expect(ok.tail.last).toBe("b")
    expect(ok.size).toBe(4)
  })

  test("a failed first read gives an empty tail and tries again", () => {
    const io = new FakeIO()
    io.write("/logs/j1.log", "a\n", START + 1_000)
    io.failReads = true
    const t = new ActivityTracker(io)
    expect(t.probe(rec(), START + 2_000).tail).toEqual({})
    io.failReads = false
    expect(t.probe(rec(), START + 3_000).tail.last).toBe("a")
  })
})
