/**
 * The logic files are pure: each import is another logic file, and no code
 * uses a timer, a clock, `process` or other global state.
 */

import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, test } from "bun:test"

/** The logic files. The runtime files of this folder are not in the list. */
const LOGIC = [
  "bar.ts",
  "directory.ts",
  "encode.ts",
  "end-state.ts",
  "machine.ts",
  "notify.ts",
  "settings.ts",
  "text.ts",
  "title.ts",
  "types.ts",
]

const IMPURE =
  /\b(?:process|globalThis|console|performance|Date|require|fetch|setTimeout|setInterval|setImmediate|queueMicrotask|Promise|async|await)\b|\bMath\.random\b|\bimport\s*\(|\bimport\.meta\b|\bBun\.(?!stringWidth\b)/g

/** Remove comments and texts. */
function codeOf(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "")
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
}

/** Each import and export source, also one that is only for types. */
function importsOf(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "")
  return [...code.matchAll(/\b(?:from|import)\s*"([^"]+)"/g)].map((match) => match[1] ?? "")
}

function problemsOf(source: string): string[] {
  const allowed = new Set(LOGIC.map((file) => `./${file}`))
  return [
    ...importsOf(source).filter((specifier) => !allowed.has(specifier)),
    ...(codeOf(source).match(IMPURE) ?? []),
  ]
}

const read = (file: string): string => readFileSync(join(import.meta.dir, file), "utf8")

describe("the logic files are pure", () => {
  test.each(LOGIC)("%s", (file) => {
    expect(problemsOf(read(file))).toEqual([])
  })

  const BAD: [string, string][] = [
    ['import { readFileSync } from "node:fs"', "node:fs"],
    ['import "../../ma-title-plugin/lib/config.ts"', "../../ma-title-plugin/lib/config.ts"],
    [
      'import {\n  type A,\n} from "@minimal-agent/core/plugin-api"',
      "@minimal-agent/core/plugin-api",
    ],
    ['export { a } from "./runtime.ts"', "./runtime.ts"],
    ["const home = process.env.HOME", "process"],
    ["setTimeout(() => {}, 1)", "setTimeout"],
    ["const now = Date.now()", "Date"],
    ["const x = Bun.file(name)", "Bun."],
  ]
  test.each(BAD)("the check finds a problem in: %s", (source, problem) => {
    expect(problemsOf(source)).toContain(problem)
  })

  test("only end-state.ts knows the names of the end fields", () => {
    const knows = LOGIC.filter((file) =>
      /\b(?:outcome|stopReason|truncatedReason)\b/.test(read(file)),
    )
    expect(knows).toEqual(["end-state.ts"])
  })
})
