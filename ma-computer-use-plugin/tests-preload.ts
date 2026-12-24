/**
 * Test preload: gives each `bun test` process a private helper folder.
 *
 * The handler reads the socket and the lock file of the helper from the
 * environment. A test that does not give its own `env` used the real files of
 * the user, and could stop the live helper. Both `bunfig.toml` files (the repo
 * root and this package) load this file before the tests.
 *
 * @module tests-preload
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "cu-test-home-"))

process.env.CUD_DIR = dir
process.env.CUD_SOCK = join(dir, "cud.sock")
process.env.CUD_LOG = join(dir, "daemon.log")
process.env.CUD_ACTION_LOG = join(dir, "actions.log")

process.on("exit", () => rmSync(dir, { recursive: true, force: true }))
