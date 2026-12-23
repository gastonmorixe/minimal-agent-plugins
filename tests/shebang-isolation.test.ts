/**
 * A plugin script with a Bun shebang can start by path in an untrusted
 * project. Bun reads `tsconfig.json`, `bunfig.toml` and `.env` from that
 * folder, so the shebang must carry the core isolation flags. A shebang cannot import a
 * constant, so this test compares the two.
 *
 * @module tests/shebang-isolation.test
 */

import { readFileSync } from "node:fs"
import { join } from "node:path"

import { expect, test } from "bun:test"

import { BUN_ISOLATION_FLAGS } from "@minimal-agent/core/plugin-api/utils/self-spawn"

const ROOT = join(import.meta.dir, "..")

/** Development scripts: a person runs them in this repo only. */
const DEV_ONLY = new Set(["ma-fetch-plugin/scripts/sync-obscura-release.ts"])

function bunShebangs(): Array<{ file: string; line: string }> {
  return [...new Bun.Glob("ma-*-{plugin,kit}/**/*.ts").scanSync(ROOT)]
    .filter((file) => !file.includes("node_modules/") && !DEV_ONLY.has(file))
    .map((file) => ({
      file,
      line: readFileSync(join(ROOT, file), "utf8").split("\n", 1)[0] ?? "",
    }))
    .filter(({ line }) => /^#!.*\bbun\b/.test(line))
    .sort((a, b) => a.file.localeCompare(b.file))
}

test("each Bun shebang of a plugin script carries the isolation flags", () => {
  const found = bunShebangs()
  const files = found.map(({ file }) => file)
  for (const file of [
    "ma-chrome-cdp-plugin/bin/cdpd.ts",
    "ma-computer-use-plugin/bin/cud.ts",
    "ma-file-lock-plugin/cli.ts",
    "ma-history-plugin/cli.ts",
    "ma-memory-plugin/cli.ts",
    "ma-tasks-plugin/cli.ts",
    "ma-web-search-plugin/cli.ts",
  ]) {
    expect(files).toContain(file)
  }
  const want = `#!/usr/bin/env -S bun ${BUN_ISOLATION_FLAGS.join(" ")}`
  expect(found.filter(({ line }) => line !== want)).toEqual([])
})
