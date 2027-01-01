/**
 * Contract: the terminal plugin and the Rex plugin do not know each other.
 *
 * `ma-terminal-plugin` has the standards that all terminals share, and
 * `ma-rex-plugin` has only the features of Rex. Each one must operate when the
 * other is off or absent, so they share only the public events of core. The
 * same is true for `ma-title-plugin`, which sends `title.saved`.
 *
 * A test can read a file of a different plugin as data. That is not an import.
 *
 * @module tests/terminal-rex-decoupling
 */

import { readFileSync } from "node:fs"
import { join, normalize } from "node:path"

import { describe, expect, test } from "bun:test"

const ROOT = join(import.meta.dir, "..")
const TERMINAL = "ma-terminal-plugin"
const REX = "ma-rex-plugin"
const TITLE = "ma-title-plugin"

/** A static import or export, at the start of a line. It can have many lines. */
const STATIC_IMPORT = /^[ \t]*(?:import|export)\b(?:[^"'`;=()]*?\bfrom)?\s*["']([^"'\n]+)["']/gm

/** A call that loads a module, at any place in a line. */
const MODULE_CALL =
  /\b(?:import|require|require\.resolve|import\.meta\.resolve)\s*\(\s*["'`]([^"'`\n]+)["'`]/g

interface SourceFile {
  /** The path from the root of this repo. */
  path: string
  text: string
}

/** Each file of a plugin, without the installed packages. */
function filesOf(plugin: string): SourceFile[] {
  const paths = [...new Bun.Glob(`${plugin}/**/*`).scanSync({ cwd: ROOT, dot: true })]
  return paths
    .filter((path) => !path.includes("/node_modules/"))
    .toSorted()
    .map((path) => ({ path, text: readFileSync(join(ROOT, path), "utf8") }))
}

/** Each module that a TypeScript source loads, also one that is only for types. */
function importsOf(source: string): string[] {
  const code = source.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "")
  return [STATIC_IMPORT, MODULE_CALL].flatMap((pattern) =>
    [...code.matchAll(pattern)].map((match) => match[1] ?? ""),
  )
}

/** The plugin folder or package that an import names, if it names one. */
function pluginOf(path: string, specifier: string): string | undefined {
  const target = specifier.startsWith(".") ? normalize(join(path, "..", specifier)) : specifier
  return target.split("/").find((part) => /^ma-.+-plugin$/.test(part))
}

/** Each place in `files` that loads one of the `banned` plugins. */
function bannedImports(files: readonly SourceFile[], banned: readonly string[]): string[] {
  return files
    .filter((file) => /\.[cm]?[jt]sx?$/.test(file.path))
    .flatMap((file) =>
      importsOf(file.text)
        .filter((specifier) => banned.includes(pluginOf(file.path, specifier) ?? ""))
        .map((specifier) => `${file.path}: ${specifier}`),
    )
}

/** Each JSON file (manifest, package) in `files` that names one of the `banned` plugins. */
function bannedJsonNames(files: readonly SourceFile[], banned: readonly string[]): string[] {
  return files
    .filter((file) => file.path.endsWith(".json"))
    .flatMap((file) =>
      banned.filter((name) => file.text.includes(name)).map((name) => `${file.path}: ${name}`),
    )
}

/** Each line in `files` with the text `REX_`, the start of each Rex variable. */
function rexVariables(files: readonly SourceFile[]): string[] {
  return files.flatMap((file) =>
    file.text
      .split("\n")
      .flatMap((line, index) => (line.includes("REX_") ? [`${file.path}:${index + 1}`] : [])),
  )
}

describe.each([
  [TERMINAL, [REX, TITLE]],
  [REX, [TERMINAL, TITLE]],
])("%s", (plugin, banned) => {
  const files = filesOf(plugin)

  test("the check reads the manifest and the imports", () => {
    expect(files.map((file) => file.path)).toContain(`${plugin}/manifest.json`)
    expect(files.flatMap((file) => importsOf(file.text)).length).toBeGreaterThan(0)
  })

  test(`has no import from ${banned.join(" or ")}`, () => {
    expect(bannedImports(files, banned)).toEqual([])
  })

  test(`has no path or dependency to ${banned.join(" or ")}`, () => {
    expect(bannedJsonNames(files, banned)).toEqual([])
  })
})

test("the terminal plugin has no Rex variable", () => {
  expect(rexVariables(filesOf(TERMINAL))).toEqual([])
})

describe("the checks find a problem", () => {
  const BAD: [string, string][] = [
    ["a static import", `import { a } from "../../${REX}/lib/a.ts"`],
    ["a type import with many lines", `import type {\n  A,\n  B,\n} from "../../${REX}/lib/a.ts"`],
    ["an import for its effect", `import "../../${REX}/lib/a.ts"`],
    ["an export from a module", `export * from '../../${REX}/lib/a.ts'`],
    ["a dynamic import", `const a = await import("../../${REX}/lib/a.ts")`],
    ["a type from an import call", `type A = import("../../${REX}/lib/a.ts").A`],
    ["a require call", `const a = require("../../${REX}/lib/a.ts")`],
    ["a package name", `import { a } from "${REX}/lib/a.ts"`],
  ]
  test.each(BAD)("%s", (_name, text) => {
    expect(bannedImports([{ path: `${TERMINAL}/lib/x.ts`, text }], [REX])).toHaveLength(1)
  })

  const GOOD: [string, string][] = [
    ["a file of the same plugin", `import { a } from "../${REX}.ts"`],
    ["a comment", `// import { a } from "../../${REX}/lib/a.ts"`],
    ["a text in a test table", `  ['import "../../${REX}/lib/a.ts"', "x"],`],
    ["a file that a test reads as data", `const path = join(here, "..", "${REX}", "a.ts")`],
  ]
  test.each(GOOD)("but not in %s", (_name, text) => {
    expect(bannedImports([{ path: `${TERMINAL}/lib/x.ts`, text }], [REX])).toEqual([])
  })

  test("a manifest path and a Rex variable", () => {
    const manifest = { path: `${TERMINAL}/manifest.json`, text: `{ "path": "../${REX}/a.ts" }` }
    expect(bannedJsonNames([manifest], [REX])).toEqual([`${manifest.path}: ${REX}`])
    const source = { path: `${TERMINAL}/lib/x.ts`, text: "const a = 1\nconst b = env.REX_BLOCK" }
    expect(rexVariables([source])).toEqual([`${source.path}:2`])
  })
})
