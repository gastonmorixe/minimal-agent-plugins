/**
 * Tests for the per-session cron task store.
 *
 * @module schedule/lib/store.test
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { type CronEntry, CronStore, MAX_TASKS, SEVEN_DAYS_MS } from "./store.ts"

let dir: string
const SID = "test-session"

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ma-cron-store-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function store(): CronStore {
  return new CronStore(SID, { dir })
}

describe("CronStore — CRUD", () => {
  it("creates, loads, gets, deletes", () => {
    const s = store()
    const r = s.create({ cron: "*/5 * * * *", prompt: "check deploy", recurs: true }, 1_000)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const id = r.value.id
    expect(id).toBe("S1")
    expect(s.count()).toBe(1)
    expect(s.get("s1")).toEqual(r.value)
    expect(s.delete("s1")).toBe(true)
    expect(s.delete(id)).toBe(false)
    expect(s.count()).toBe(0)
  })

  it("keeps the last number per session after delete, drain and resume", () => {
    const input = { cron: "* * * * *", prompt: "p", recurs: true }
    const first = store()
    expect(first.create(input)).toMatchObject({ value: { id: "S1" } })
    expect(store().create(input)).toMatchObject({ value: { id: "S2" } })
    expect(first.delete("S2")).toBe(true)
    expect(store().create(input)).toMatchObject({ value: { id: "S3" } })
    first.replaceAll([])
    expect(existsSync(first.path)).toBe(false)
    expect(store().create(input)).toMatchObject({ value: { id: "S4" } })
    const other = new CronStore("other", { dir })
    expect(other.create(input)).toMatchObject({ value: { id: "S1" } })
  })

  it("keeps old IDs and skips numbers already in the task file", () => {
    const s = store()
    const input = { cron: "* * * * *", prompt: "p", recurs: true }
    const task = { ...input, pace: "fixed", createdAt: 1 }
    writeFileSync(
      s.path,
      JSON.stringify([
        { ...task, id: "abcd1234" },
        { ...task, id: "S9" },
        { ...task, id: "s1234567" },
      ]),
    )
    expect(s.create(input)).toMatchObject({ value: { id: "S10" } })
    expect(s.get("ABCD1234")?.id).toBe("abcd1234")
    expect(s.delete("ABCD1234")).toBe(true)
    writeFileSync(join(dir, `${SID}.cron.seq`), "1234566")
    expect(s.create(input)).toMatchObject({ value: { id: "S1234568" } })
  })

  it("does not start over if the saved counter is corrupt", () => {
    const s = store()
    writeFileSync(join(dir, `${SID}.cron.seq`), "invalid")
    expect(s.create({ cron: "* * * * *", prompt: "p", recurs: true }).ok).toBe(false)
    expect(s.count()).toBe(0)
  })

  it("sets a 7-day expiry on recurring tasks only", () => {
    const s = store()
    const rec = s.create({ cron: "*/5 * * * *", prompt: "p", recurs: true }, 1_000)
    const once = s.create({ cron: "0 9 * * *", prompt: "p", recurs: false }, 1_000)
    expect(rec.ok && rec.value.expiresAt).toBe(1_000 + SEVEN_DAYS_MS)
    expect(once.ok && once.value.expiresAt).toBeUndefined()
  })

  it("persists pace + nextAtMs + label + source", () => {
    const s = store()
    const r = s.create(
      {
        cron: "* * * * *",
        prompt: "p",
        recurs: true,
        pace: "dynamic",
        nextAtMs: 5_000,
        label: "self-paced",
        source: "loop",
      },
      1_000,
    )
    expect(r.ok && r.value).toMatchObject({
      pace: "dynamic",
      nextAtMs: 5_000,
      label: "self-paced",
      source: "loop",
    })
  })

  it("persists intervalMs through create and a reload", () => {
    const s = store()
    s.create(
      {
        cron: "* * * * *",
        prompt: "p",
        recurs: true,
        pace: "dynamic",
        nextAtMs: 31_000,
        intervalMs: 30_000,
      },
      1_000,
    )
    expect(store().load()[0]?.intervalMs).toBe(30_000)
  })
})

describe("CronStore — capacity", () => {
  it("rejects creation past MAX_TASKS", () => {
    const s = store()
    for (let i = 0; i < MAX_TASKS; i++) {
      const r = s.create({ cron: "* * * * *", prompt: `p${i}`, recurs: true })
      expect(r.ok).toBe(true)
    }
    expect(s.count()).toBe(MAX_TASKS)
    const over = s.create({ cron: "* * * * *", prompt: "too many", recurs: true })
    expect(over.ok).toBe(false)
    if (!over.ok) expect(over.error).toMatch(/limit reached/)
  })
})

describe("CronStore — persistence", () => {
  it("survives a fresh store instance (resume)", () => {
    const a = store()
    a.create({ cron: "*/5 * * * *", prompt: "survives", recurs: true }, 1_000)
    const b = new CronStore(SID, { dir })
    expect(b.count()).toBe(1)
    expect(b.load()[0]?.prompt).toBe("survives")
  })

  it("deletes the file when the last task is removed", () => {
    const s = store()
    const r = s.create({ cron: "* * * * *", prompt: "p", recurs: true })
    expect(existsSync(s.path)).toBe(true)
    if (r.ok) s.delete(r.value.id)
    expect(existsSync(s.path)).toBe(false)
  })

  it("tolerates a malformed file (returns [])", () => {
    const s = store()
    writeFileSync(s.path, "{ not json")
    expect(s.load()).toEqual([])
  })

  it("drops malformed entries but keeps good ones", () => {
    const s = store()
    const good: CronEntry = {
      id: "abcd1234",
      cron: "* * * * *",
      prompt: "ok",
      recurs: true,
      pace: "fixed",
      createdAt: 1,
    }
    writeFileSync(s.path, JSON.stringify([good, { id: 5 }, null, { cron: "x" }]))
    const loaded = s.load()
    expect(loaded).toHaveLength(1)
    expect(loaded[0]?.id).toBe("abcd1234")
  })

  it("writes pretty JSON array", () => {
    const s = store()
    s.create({ cron: "* * * * *", prompt: "p", recurs: true }, 1_000)
    const raw = readFileSync(s.path, "utf-8")
    expect(raw.startsWith("[")).toBe(true)
    expect(JSON.parse(raw)).toHaveLength(1)
  })
})
