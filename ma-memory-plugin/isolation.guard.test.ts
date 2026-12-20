/**
 * Guard: the plugin tests must not write to the real agent home.
 *
 * Bun runs every test file of one `bun test` in one process, in an order
 * that is not alphabetical. The `afterAll` of this file runs when this
 * file ends, not when the run ends. So a check in this process sees only
 * the files that ran before it.
 *
 * To cover all files, this guard runs the other test files of the plugin
 * in a child `bun test`, with a sandbox `HOME` and a different sandbox
 * `MINIMAL_AGENT_HOME`. Then it checks three things:
 *   1. The child run passes.
 *   2. No file is in the sandbox `MINIMAL_AGENT_HOME`. A file there means
 *      a test sets HOME but keeps an inherited `MINIMAL_AGENT_HOME`. In a
 *      real run that test writes to the real `~/.minimal-agent`.
 *   3. No file is in `<sandbox HOME>/.minimal-agent`. A file there means
 *      a test does not set a temp HOME at all.
 * The `beforeAll` and `afterAll` also compare the real
 * `~/.minimal-agent/namespaces/loadtest` dir (file names and mtimes
 * only, never the contents).
 */

import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "bun:test"

/** The real data dir that a test draft wrote to. Read at module load. */
const REAL_LOADTEST_DIR = join(homedir(), ".minimal-agent", "namespaces", "loadtest")

/** This file. The child run must not include it, or it starts again. */
const GUARD_FILE = "isolation.guard.test.ts"

/** The time limit of the child run, in ms. */
const CHILD_TIMEOUT_MS = 120_000

/** The child process is killed after this time, in ms. It is below the test time limit. */
const CHILD_KILL_MS = CHILD_TIMEOUT_MS - 5000

/** Map each file under `dir` (relative path) to its mtimeMs, or null when the dir is absent. */
function snapshot(dir: string): Record<string, number> | null {
  if (!existsSync(dir)) return null
  const out: Record<string, number> = {}
  for (const rel of readdirSync(dir, { recursive: true }) as string[]) {
    const st = statSync(join(dir, rel))
    if (st.isFile()) out[rel] = st.mtimeMs
  }
  return out
}

/** The relative paths of all files under `dir`. An absent dir gives an empty list. */
function filesUnder(dir: string): string[] {
  const snap = snapshot(dir)
  return snap === null ? [] : Object.keys(snap).sort()
}

/** The plugin test files, without this guard, as `./`-prefixed paths. */
function pluginTestFiles(): string[] {
  const glob = new Bun.Glob("**/*.test.ts")
  const files: string[] = []
  for (const rel of glob.scanSync({ cwd: import.meta.dir })) {
    if (rel.includes("node_modules/") || rel === GUARD_FILE) continue
    files.push(`./${rel}`)
  }
  return files.sort()
}

let realBefore: Record<string, number> | null = null

beforeAll(() => {
  realBefore = snapshot(REAL_LOADTEST_DIR)
})

afterAll(() => {
  expect(snapshot(REAL_LOADTEST_DIR)).toEqual(realBefore)
})

describe("test isolation guard", () => {
  it(
    "the plugin tests write nothing to HOME or MINIMAL_AGENT_HOME",
    async () => {
      const sandbox = mkdtempSync(join(tmpdir(), "memory-isolation-guard-"))
      const fakeHome = join(sandbox, "home")
      const fakeAgentHome = join(sandbox, "agent-home", ".minimal-agent")
      try {
        const files = pluginTestFiles()
        expect(files.length).toBeGreaterThan(0)
        // The child timeout is below the test timeout. So a hung child is
        // killed, and the `finally` removes the sandbox dir.
        const child = Bun.spawn([process.execPath, "test", ...files], {
          cwd: import.meta.dir,
          env: { ...process.env, HOME: fakeHome, MINIMAL_AGENT_HOME: fakeAgentHome },
          stdout: "pipe",
          stderr: "pipe",
          timeout: CHILD_KILL_MS,
          killSignal: "SIGKILL",
        })
        // Read both pipes with the exit, so a full pipe cannot block the child.
        const [code, , stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        expect({
          code,
          inAgentHome: filesUnder(fakeAgentHome),
          inHome: filesUnder(join(fakeHome, ".minimal-agent")),
          tail: code === 0 ? "" : stderr.slice(-2000),
        }).toEqual({ code: 0, inAgentHome: [], inHome: [], tail: "" })
      } finally {
        rmSync(sandbox, { recursive: true, force: true })
      }
    },
    CHILD_TIMEOUT_MS,
  )

  it("the real loadtest dir is unchanged after the child run", () => {
    expect(snapshot(REAL_LOADTEST_DIR)).toEqual(realBefore)
  })
})
