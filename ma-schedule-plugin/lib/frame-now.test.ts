import { describe, expect, test } from "bun:test"

import { frameNow } from "./frame-now.ts"

describe("frameNow", () => {
  test("uses the host nowMs as it is", () => {
    expect(frameNow({ nowMs: 1_700_000_000_400 }, 5)).toBe(1_700_000_000_400)
  })

  test("without nowMs, floors the real time to the second", () => {
    expect(frameNow({}, 1_700_000_000_999)).toBe(1_700_000_000_000)
    expect(frameNow({}, 1_700_000_001_000)).toBe(1_700_000_001_000)
  })

  test("without nowMs and a real time, floors Date.now()", () => {
    const before = Math.floor(Date.now() / 1000) * 1000
    const got = frameNow({})
    const after = Math.floor(Date.now() / 1000) * 1000
    expect(got % 1000).toBe(0)
    expect(got).toBeGreaterThanOrEqual(before)
    expect(got).toBeLessThanOrEqual(after)
  })
})
