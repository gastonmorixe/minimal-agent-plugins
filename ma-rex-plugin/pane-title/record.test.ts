import {
  chmodSync,
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { readProcessStartTimeMs } from "@minimal-agent/core/plugin-api/utils/daemon-lease"

import { FAKE_BLOCK, FakeRex } from "../__fixtures__/fake-rex.ts"

import { RecordStore } from "./record.ts"

const NAMES = { before: "shell", written: ["A"] }

let rex: FakeRex
beforeEach(() => {
  rex = new FakeRex()
})
afterEach(() => rex.dispose())

const store = (): RecordStore => new RecordStore(rex.agentHome, FAKE_BLOCK)

test("creates, reads, replaces and removes the file", () => {
  const s = store()
  expect(s.path).toBe(rex.recordPath)
  expect(s.read()).toEqual({ kind: "none" })
  expect(s.create(NAMES)).toBe("ok")
  expect(statSync(s.path).mode & 0o777).toBe(0o600)
  const owner = { pid: process.pid, start: readProcessStartTimeMs(process.pid) }
  expect(s.read()).toEqual({ kind: "found", names: NAMES, owner })
  expect(s.isSelf(owner)).toBe(true)

  expect(s.create({ before: "x", written: [] })).toBe("exists")
  expect(rex.record()).toEqual({ v: 1, ...NAMES, owner })

  expect(s.replace({ before: "shell", written: ["B"] })).toBe(true)
  expect(rex.record()).toEqual({ v: 1, before: "shell", written: ["B"], owner })
  expect(readdirSync(dirname(s.path))).toHaveLength(1)
  s.remove()
  s.remove()
  expect(s.read()).toEqual({ kind: "none" })
})

test("only the user can read the folder and the file, also after a replace", () => {
  const s = store()
  s.create(NAMES)
  expect(statSync(dirname(s.path)).mode & 0o777).toBe(0o700)
  chmodSync(s.path, 0o644)
  s.replace(NAMES)
  expect(statSync(s.path).mode & 0o777).toBe(0o600)
})

test("a replace is one step: an open reader keeps the full old file", () => {
  const s = store()
  s.create(NAMES)
  const old = readFileSync(s.path, "utf8")
  const reader = openSync(s.path, "r")
  try {
    s.replace({ before: "shell", written: ["B"] })
    expect(readFileSync(reader, "utf8")).toBe(old)
    expect(readFileSync(s.path, "utf8")).not.toBe(old)
  } finally {
    closeSync(reader)
  }
})

test("a folder that cannot be made gives failed, with no throw", () => {
  rmSync(rex.agentHome, { recursive: true })
  writeFileSync(rex.agentHome, "")
  expect(store().create(NAMES)).toBe("failed")
  expect(store().replace(NAMES)).toBe(false)
})

const owner = { pid: 1, start: 1 }
test.each<[string, unknown]>([
  ["text", "{"],
  ["null", null],
  ["no owner", { v: 1, ...NAMES }],
  ["other version", { v: 2, ...NAMES, owner }],
  ["bad written", { v: 1, before: "shell", written: [1], owner }],
  ["no before", { v: 1, written: ["A"], owner }],
  ["bad pid", { v: 1, ...NAMES, owner: { pid: "1", start: 1 } }],
  ["no start", { v: 1, ...NAMES, owner: { pid: 1 } }],
])("a record with %s is bad", (_name, data) => {
  rex.writeRecord(data)
  expect(store().read()).toEqual({ kind: "bad" })
})

describe("isAlive, with a real process", () => {
  test("a live child is alive, with a different start time it is not, and a killed child is not", async () => {
    const child = Bun.spawn(["/bin/sleep", "30"], { env: {} })
    try {
      const { pid } = child
      const start = readProcessStartTimeMs(pid)
      expect(start).not.toBeNull()
      const s = store()
      expect(s.isAlive({ pid, start })).toBe(true)
      expect(s.isSelf({ pid, start })).toBe(false)
      expect(s.isAlive({ pid, start: (start ?? 0) - 2000 })).toBe(true)
      expect(s.isAlive({ pid, start: (start ?? 0) - 10_000 })).toBe(false)
      expect(s.isAlive({ pid, start: null })).toBe(true)
      child.kill("SIGKILL")
      await child.exited
      expect(s.isAlive({ pid, start })).toBe(false)
    } finally {
      child.kill("SIGKILL")
    }
  })

  test("our own pid with a different start time is an old process", () => {
    const old = { pid: process.pid, start: 1000 }
    expect(store().isSelf(old)).toBe(false)
    expect(store().isAlive(old)).toBe(false)
  })

  test("a live pid with no readable start time counts as alive", () => {
    const probe = { pid: 1, alive: () => true, startTime: () => null }
    const s = new RecordStore(rex.agentHome, FAKE_BLOCK, probe)
    expect(s.isAlive({ pid: 5, start: 1000 })).toBe(true)
  })
})
