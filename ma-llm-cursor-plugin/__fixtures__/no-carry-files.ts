/**
 * Test helper: no test reads, writes or deletes a carry file of the user.
 *
 * A Run saves its conversation state below the agent home
 * (`conversation-carry.ts`). A test with no setting of its own would use the
 * real `~/.minimal-agent/cursor-carry`.
 *
 * @module __fixtures__/no-carry-files
 */

import { afterEach, beforeEach } from "bun:test"

/**
 * Turn the carry files off for each test of the file, and restore the
 * environment after it. Call it at the top level of each test file that can
 * start a Run. `no-carry-files.test.ts` fails for a file that does not.
 */
export function useNoCarryFiles(): void {
  let previous: string | undefined
  beforeEach(() => {
    previous = process.env.MA_CURSOR_CARRY_DIR
    process.env.MA_CURSOR_CARRY_DIR = ""
  })
  afterEach(() => {
    if (previous === undefined) delete process.env.MA_CURSOR_CARRY_DIR
    else process.env.MA_CURSOR_CARRY_DIR = previous
  })
}
