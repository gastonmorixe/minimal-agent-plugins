/**
 * No test can reach the live helper of the user: the default paths are in a
 * private folder (`tests-preload.ts`), from the repo root and from the package.
 *
 * @module lib/live-helper-guard.test
 */

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

import { describe, expect, test } from "bun:test"

import { actionLogPath, daemonLockPath, logPath, socketPath, supportDir } from "./paths.ts"

describe("the tests do not use the live helper", () => {
  test("each default path is in the private folder", () => {
    const dir = supportDir()
    expect(dir).toContain("cu-test-home-")
    for (const path of [socketPath(), daemonLockPath(), logPath(), actionLogPath()]) {
      expect(dirname(path)).toBe(dir)
      expect(path.startsWith(join(homedir(), "Library"))).toBe(false)
    }
  })

  test("both bunfig files load the preload", () => {
    const root = readFileSync(join(import.meta.dir, "..", "..", "bunfig.toml"), "utf8")
    const own = readFileSync(join(import.meta.dir, "..", "bunfig.toml"), "utf8")
    expect(root).toContain('preload = ["./ma-computer-use-plugin/tests-preload.ts"]')
    expect(own).toContain('preload = ["./tests-preload.ts"]')
  })
})
