/** Tests of the `plugins["ma-jobs"]` config and the job timeout precedence. */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, test } from "bun:test"

import {
  EMPTY_JOBS_CONFIG,
  loadJobsConfig,
  parseJobsConfig,
  resolveAdoptTimeout,
} from "./config.ts"

describe("parseJobsConfig", () => {
  test("reads defaults and per-tool job timeouts, drops bad values", () => {
    const c = parseJobsConfig({
      plugins: {
        "ma-jobs": {
          defaults: { jobTimeoutMs: 120_000 },
          tools: { Grep: { jobTimeoutMs: "infinite" }, Fetch: { jobTimeoutMs: -1 }, X: 3 },
        },
      },
    })
    expect(c).toEqual({ defaultJobTimeoutMs: 120_000, toolJobTimeoutMs: { Grep: "infinite" } })
  })

  test("a missing block gives the empty config", () => {
    expect(parseJobsConfig({})).toEqual(EMPTY_JOBS_CONFIG)
    expect(parseJobsConfig(null)).toEqual(EMPTY_JOBS_CONFIG)
    expect(parseJobsConfig({ plugins: { "ma-jobs": 1 } })).toEqual(EMPTY_JOBS_CONFIG)
  })

  test("loadJobsConfig reads a JSONC file, and a broken file gives the empty config", () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-jobs-config-"))
    try {
      const path = join(dir, "config.jsonc")
      writeFileSync(
        path,
        '{ // c\n "plugins": { "ma-jobs": { "defaults": { "jobTimeoutMs": 5000 } } } }',
      )
      expect(loadJobsConfig({ MINIMAL_AGENT_CONFIG: path }).defaultJobTimeoutMs).toBe(5000)
      writeFileSync(path, "{ not json")
      expect(loadJobsConfig({ MINIMAL_AGENT_CONFIG: path })).toEqual(EMPTY_JOBS_CONFIG)
      expect(loadJobsConfig({ MINIMAL_AGENT_CONFIG: join(dir, "none.json") })).toEqual(
        EMPTY_JOBS_CONFIG,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("resolveAdoptTimeout", () => {
  test("user tool value, then manifest, then user default, then 10 minutes", () => {
    const user = { defaultJobTimeoutMs: 90_000, toolJobTimeoutMs: { Grep: 30_000 } }
    expect(resolveAdoptTimeout("Grep", { jobTimeoutMs: 5_000 }, user)).toBe(30_000)
    expect(resolveAdoptTimeout("Fetch", { jobTimeoutMs: 5_000 }, user)).toBe(5_000)
    expect(resolveAdoptTimeout("Fetch", { promotable: true }, user)).toBe(90_000)
    expect(resolveAdoptTimeout("Fetch", undefined, EMPTY_JOBS_CONFIG)).toBe(600_000)
  })

  test("infinite gives null, and a tiny value goes up to the floor", () => {
    expect(resolveAdoptTimeout("Grep", { jobTimeoutMs: "infinite" }, EMPTY_JOBS_CONFIG)).toBeNull()
    expect(resolveAdoptTimeout("Grep", { jobTimeoutMs: 5 }, EMPTY_JOBS_CONFIG)).toBe(1_000)
  })
})
