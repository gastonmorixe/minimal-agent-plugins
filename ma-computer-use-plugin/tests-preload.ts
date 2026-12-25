/**
 * Test preload: gives each `bun test` process a private helper folder.
 *
 * The handler reads the socket and the lock file of the helper from the
 * environment. A test that does not give its own `env` used the real files of
 * the user, and could stop the live helper. Both `bunfig.toml` files (the repo
 * root and this package) load this file before the tests. A run from another
 * folder reads no `bunfig.toml` of these two, so each test file also imports
 * this file first. A second load in one process changes nothing.
 *
 * @module tests-preload
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** Set after the first load. It is not in the environment, so a child process makes its own folder. */
const LOADED = Symbol.for("ma-computer-use-plugin.tests-preload")
const globals = globalThis as { [LOADED]?: boolean }

if (!globals[LOADED]) {
  globals[LOADED] = true
  const dir = mkdtempSync(join(tmpdir(), "cu-test-home-"))

  delete process.env.CUD_HELPER
  delete process.env.CUD_DISABLED_FLAG
  delete process.env.CUD_BADGE_STYLE

  process.env.MA_CU_TEST_ROOT = dir
  process.env.CUD_DIR = dir
  process.env.CUD_SOCK = join(dir, "cud.sock")
  process.env.CUD_LOG = join(dir, "daemon.log")
  process.env.CUD_ACTION_LOG = join(dir, "actions.log")

  process.on("exit", () => rmSync(dir, { recursive: true, force: true }))
}
