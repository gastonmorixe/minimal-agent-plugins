import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { expect, test } from "bun:test"

const BEGIN = "// contract:begin\n"
const END = "// contract:end\n"
const CLI_ROOT = join(import.meta.dir, "../../../minimal-agent-cli")

/** The text between the 2 contract comments. Each comment must be there one time. */
function contractBlock(path: string): string {
  const text = readFileSync(path, "utf8")
  const [, afterBegin, ...moreBegins] = text.split(BEGIN)
  if (afterBegin === undefined || moreBegins.length > 0) throw new Error(`bad begin: ${path}`)
  const [block, afterEnd, ...moreEnds] = afterBegin.split(END)
  if (block === undefined || afterEnd === undefined || moreEnds.length > 0) {
    throw new Error(`bad end: ${path}`)
  }
  return block
}

test("the plugin has a contract block", () => {
  expect(contractBlock(join(import.meta.dir, "panel-types.ts"))).toContain("RewindPanelView")
})

// T-01. A standalone clone of this repo has no CLI checkout next to it.
test.skipIf(!existsSync(CLI_ROOT))("the CLI has the same contract block", () => {
  const plugin = contractBlock(join(import.meta.dir, "panel-types.ts"))
  const cli = contractBlock(join(CLI_ROOT, "src/ui/rewind-panel-types.ts"))
  expect(plugin).toBe(cli)
})
