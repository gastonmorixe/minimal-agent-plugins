/**
 * Each test file that can start a Run or use the carry state must keep the
 * carry files out of the real agent home. This test finds a file that forgot it.
 */

import { join } from "node:path"

import { describe, expect, test } from "bun:test"

import { useNoCarryFiles } from "./__fixtures__/no-carry-files.ts"
import { cursorCarryDir } from "./conversation-carry.ts"

/** The code that reads, writes or deletes a carry file. */
const USES_CARRY = /\b(runCursorBidi|cursorAdapter|(get|set|clear)CursorCarryState)\b/
/** The helper at the top level, or a setting in a hook. A setting in one test is not sufficient. */
const IS_SAFE = /^useNoCarryFiles\(\)$|^ {2,4}process\.env\.MA_CURSOR_CARRY_DIR = /m

const read = (path: string) => Bun.file(join(import.meta.dir, path)).text()
const files = (pattern: string) => [...new Bun.Glob(pattern).scanSync(import.meta.dir)].sort()

/** The test files that can use a carry file, also through a fixture. */
async function filesWithCarry(): Promise<string[]> {
  const fixtures: string[] = []
  for (const path of files("__fixtures__/*.ts")) {
    if (USES_CARRY.test(await read(path))) fixtures.push(path)
  }
  const found: string[] = []
  for (const path of files("**/*.test.ts")) {
    if (path.includes("node_modules")) continue
    const source = await read(path)
    if (USES_CARRY.test(source) || fixtures.some((f) => source.includes(f))) found.push(path)
  }
  return found
}

useNoCarryFiles()

describe("the carry files stay out of the agent home", () => {
  test("the helper turns the files off", () => {
    expect(cursorCarryDir()).toBeUndefined()
  })

  test("each test file that can use them calls useNoCarryFiles or sets its own folder", async () => {
    const found = await filesWithCarry()
    // A direct user, and one through a fixture.
    expect(found).toContain("bidi-kv.test.ts")
    expect(found).toContain("input-fault.test.ts")
    const unsafe: string[] = []
    for (const path of found) if (!IS_SAFE.test(await read(path))) unsafe.push(path)
    expect(unsafe).toEqual([])
  })
})
