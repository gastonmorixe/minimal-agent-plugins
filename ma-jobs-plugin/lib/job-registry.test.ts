import { describe, expect, test } from "bun:test"

import { JobRegistry } from "./job-registry.ts"

describe("JobRegistry", () => {
  test("track, get, stop, untrack", () => {
    const reg = new JobRegistry()
    const calls: string[] = []
    const off = reg.track("j1", { stop: (r) => void calls.push(r) })
    expect(reg.has("j1")).toBe(true)
    expect(reg.ids()).toEqual(["j1"])
    expect(reg.size).toBe(1)
    expect(reg.stop("j1", "why")).toBe(true)
    expect(calls).toEqual(["why"])
    expect(reg.stop("j2", "why")).toBe(false)
    off()
    expect(reg.has("j1")).toBe(false)
    expect(reg.untrack("j1")).toBe(false)
  })

  test("the remove function of an old handle does not remove a new one", () => {
    const reg = new JobRegistry()
    const first = { stop: () => {} }
    const second = { stop: () => {} }
    const offFirst = reg.track("j1", first)
    reg.track("j1", second)
    offFirst()
    expect(reg.get("j1")).toBe(second)
  })
})
