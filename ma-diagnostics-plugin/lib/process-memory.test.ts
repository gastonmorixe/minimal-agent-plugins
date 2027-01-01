/** Tests for the `ps` sampler of the memory guard. */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import { residentMb, sampleMemory } from "./process-memory.ts"

describe("residentMb", () => {
  const ps = "    1     0   2048\n   10     1 102400\n   11    10  51200\n   12    11 999999\n"

  it("adds the direct children to the server", () => {
    expect(residentMb(ps, 10)).toBe(150)
  })

  it("gives null when the process is gone", () => {
    expect(residentMb(ps, 99)).toBeNull()
    expect(residentMb("", 10)).toBeNull()
  })
})

describe("sampleMemory", () => {
  it("measures a live process", async () => {
    expect(await sampleMemory(process.pid)).toBeGreaterThan(5)
  })

  it("waits for a ps that is slow, as on a loaded machine", async () => {
    const dir = mkdtempSync(join(tmpdir(), "diag-ps-"))
    const path = process.env.PATH
    writeFileSync(join(dir, "ps"), `#!/bin/sh\nsleep 1.5\necho "${process.pid} 1 102400"\n`)
    chmodSync(join(dir, "ps"), 0o755)
    process.env.PATH = `${dir}:${path}`
    try {
      expect(await sampleMemory(process.pid)).toBe(100)
    } finally {
      process.env.PATH = path
      rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)
})
