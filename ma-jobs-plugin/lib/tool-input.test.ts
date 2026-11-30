import { describe, expect, test } from "bun:test"

import {
  DEFAULT_STOP_REASON,
  DEFAULT_WAIT_MS,
  MAX_TIMER_MS,
  parseOutputInput,
  parseStatusInput,
  parseStopInput,
  parseWaitInput,
} from "./tool-input.ts"

describe("tool input", () => {
  test("status: no id lists, a numeric string works, the limit is capped", () => {
    expect(parseStatusInput({})).toEqual({ ok: true, value: { limit: 10 } })
    expect(parseStatusInput(undefined)).toEqual({ ok: true, value: { limit: 10 } })
    expect(parseStatusInput({ id: "j7", limit: "5" })).toEqual({
      ok: true,
      value: { id: "j7", limit: 5 },
    })
    expect(parseStatusInput({ limit: 100_000 })).toEqual({ ok: true, value: { limit: 100 } })
    expect(parseStatusInput({ id: "x" }).ok).toBe(false)
    expect(parseStatusInput({ limit: "many" }).ok).toBe(false)
  })

  test("output: modes cannot mix, grep is checked", () => {
    expect(parseOutputInput({ id: "j1" })).toEqual({
      ok: true,
      value: { id: "j1", raw: false, result: false },
    })
    expect(parseOutputInput({ id: "j1", offset: 2 }).ok).toBe(true)
    expect(parseOutputInput({ id: "j1", tail: 2, offset: 2 }).ok).toBe(false)
    expect(parseOutputInput({ id: "j1", head: 1, limit: 2 }).ok).toBe(false)
    expect(parseOutputInput({ id: "j1", grep: "[" }).ok).toBe(false)
    const ok = parseOutputInput({ id: "j1", grep: "a.c", since: 5, raw: true, result: true })
    expect(ok.ok && ok.value.grep?.test("abc")).toBe(true)
    expect(ok.ok && ok.value).toMatchObject({ since: 5, raw: true, result: true })
  })

  test("stop: id, all, and the reason", () => {
    expect(parseStopInput({ id: "j3" })).toEqual({
      ok: true,
      value: { id: "j3", reason: DEFAULT_STOP_REASON },
    })
    expect(parseStopInput({ id: "all", reason: "  done here  " })).toEqual({
      ok: true,
      value: { id: "all", reason: "done here" },
    })
    expect(parseStopInput({}).ok).toBe(false)
    expect(parseStopInput({ id: "j3", reason: "x".repeat(500) })).toMatchObject({
      value: { reason: "x".repeat(200) },
    })
  })

  test("wait: default and cap of the time", () => {
    expect(parseWaitInput({ id: "j1" })).toEqual({
      ok: true,
      value: { id: "j1", timeoutMs: DEFAULT_WAIT_MS },
    })
    expect(parseWaitInput({ id: "j1", timeoutMs: 0 })).toMatchObject({ value: { timeoutMs: 0 } })
    expect(parseWaitInput({ id: "j1", timeoutMs: 1e15 })).toMatchObject({
      value: { timeoutMs: MAX_TIMER_MS },
    })
    expect(parseWaitInput({ id: "j1", timeoutMs: -1 }).ok).toBe(false)
    expect(parseWaitInput({ timeoutMs: 5 }).ok).toBe(false)
  })
})
