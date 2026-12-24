/**
 * No test can reach the live helper of the user: the default paths are in a
 * private folder (`tests-preload.ts`), from the repo root and from the package.
 *
 * @module lib/live-helper-guard.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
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

  // A run from another folder, for example the umbrella root, reads no
  // bunfig.toml of this package. Then only this import keeps a test away from
  // the live helper. Each test file has it, so a new file cannot miss the rule.
  test("each test file imports the preload before all other modules", () => {
    const files = readdirSync(import.meta.dir).filter((f) => f.endsWith(".test.ts"))
    expect(files.length).toBeGreaterThan(20)
    const unsafe = files.filter((f) => {
      const first = /^import\b.*$/m.exec(readFileSync(join(import.meta.dir, f), "utf8"))?.[0]
      return first !== 'import "../tests-preload.ts"'
    })
    expect(unsafe).toEqual([])
  })

  // The cwd has no bunfig.toml, and HOME is a temporary folder, so the default
  // paths of the child are in it. A `sleep` is the helper that its lock names.
  test("a run with no bunfig.toml sends no signal to the helper of the lock", async () => {
    const home = mkdtempSync(join(tmpdir(), "cu-no-bunfig-"))
    const support = join(home, "Library", "Application Support", "ma-computer-use")
    mkdirSync(support, { recursive: true })
    const standIn = Bun.spawn(["sleep", "60"])
    try {
      const meta = { pid: standIn.pid, startTime: Date.now(), sockIno: 1, sockDev: 1 }
      writeFileSync(join(support, "cud.sock.lock"), JSON.stringify(meta))
      const run = Bun.spawn(
        [process.execPath, "test", join(import.meta.dir, "review-fixes.test.ts")],
        {
          cwd: home,
          env: { PATH: process.env.PATH, TMPDIR: home, HOME: home },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const output = await new Response(run.stderr).text()
      const code = await run.exited
      await Bun.sleep(50)
      expect(standIn.signalCode).toBeNull()
      expect(code, output).toBe(0)
      expect(output).toContain("the handler gives the busy error as a tool error")
    } finally {
      standIn.kill()
      rmSync(home, { recursive: true, force: true })
    }
  }, 30_000)

  test("both bunfig files load the preload", () => {
    const root = readFileSync(join(import.meta.dir, "..", "..", "bunfig.toml"), "utf8")
    const own = readFileSync(join(import.meta.dir, "..", "bunfig.toml"), "utf8")
    expect(root).toContain('preload = ["./ma-computer-use-plugin/tests-preload.ts"]')
    expect(own).toContain('preload = ["./tests-preload.ts"]')
  })
})
