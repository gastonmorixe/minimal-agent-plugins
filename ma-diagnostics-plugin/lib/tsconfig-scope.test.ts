/**
 * Unit tests for {@link isPathInTsconfigScope}.
 *
 * The check reads `tsconfig.json` itself. It must never load the `typescript`
 * package of the project.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import { isPathInTsconfigScope, resetTsconfigScopeCache } from "./tsconfig-scope.ts"

function fixture(opts: {
  include?: string[]
  exclude?: string[]
  paths?: Record<string, string[]>
  files: Record<string, string>
}): string {
  const root = mkdtempSync(join(tmpdir(), "diag-ts-scope-"))
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "scope-fixture", private: true, type: "module" }),
  )

  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        module: "ESNext",
        moduleResolution: "Bundler",
        noEmit: true,
        strict: true,
        paths: opts.paths ?? { "@/*": ["./src/*"] },
      },
      include: opts.include ?? ["src"],
      ...(opts.exclude ? { exclude: opts.exclude } : {}),
    }),
  )

  for (const [rel, body] of Object.entries(opts.files)) {
    const abs = join(root, rel)
    mkdirSync(join(abs, ".."), { recursive: true })
    writeFileSync(abs, body)
  }
  return root
}

describe("isPathInTsconfigScope", () => {
  it("returns true for a file under include", () => {
    resetTsconfigScopeCache()
    const root = fixture({
      files: {
        "src/lib/utils.ts": "export const x = 1\n",
        "src/routes/app.tsx": "import { x } from '@/lib/utils'\nexport const y = x\n",
      },
    })
    try {
      expect(isPathInTsconfigScope(root, join(root, "src/routes/app.tsx"))).toBe(true)
      expect(isPathInTsconfigScope(root, join(root, "src/lib/utils.ts"))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
      resetTsconfigScopeCache()
    }
  })

  it("returns false for a file outside include", () => {
    resetTsconfigScopeCache()
    const root = fixture({
      include: ["src"],
      files: {
        "src/in.ts": "export {}\n",
        "scratch/out.ts": "export {}\n",
      },
    })
    try {
      expect(isPathInTsconfigScope(root, join(root, "src/in.ts"))).toBe(true)
      expect(isPathInTsconfigScope(root, join(root, "scratch/out.ts"))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
      resetTsconfigScopeCache()
    }
  })

  it("returns false for paths outside the workspace root", () => {
    resetTsconfigScopeCache()
    const root = fixture({ files: { "src/a.ts": "export {}\n" } })
    try {
      expect(isPathInTsconfigScope(root, "/tmp/unrelated.ts")).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
      resetTsconfigScopeCache()
    }
  })

  for (const version of ["5.9.0", "7.0.2"]) {
    it(`never runs the typescript ${version} package of the project`, () => {
      resetTsconfigScopeCache()
      const root = fixture({ files: { "src/a.ts": "export {}\n", "b.ts": "export {}\n" } })
      const mark = join(root, "mark")
      const pkg = join(root, "node_modules", "typescript")
      mkdirSync(pkg, { recursive: true })
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "typescript", version }))
      writeFileSync(
        join(pkg, "index.js"),
        `require("node:fs").writeFileSync(${JSON.stringify(mark)}, "ran")\n`,
      )
      try {
        expect(isPathInTsconfigScope(root, join(root, "src/a.ts"))).toBe(true)
        expect(isPathInTsconfigScope(root, join(root, "b.ts"))).toBe(false)
        expect(existsSync(mark)).toBe(false)
      } finally {
        rmSync(root, { recursive: true, force: true })
        resetTsconfigScopeCache()
      }
    })
  }

  it("counts files together with include, and files wins over exclude", () => {
    resetTsconfigScopeCache()
    const root = fixture({ files: { "src/a.ts": "", "gen/b.ts": "", "gen/c.ts": "" } })
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({ files: ["./gen/b.ts"], include: ["src"], exclude: ["gen"] }),
    )
    try {
      expect(isPathInTsconfigScope(root, join(root, "src/a.ts"))).toBe(true)
      expect(isPathInTsconfigScope(root, join(root, "gen/b.ts"))).toBe(true)
      expect(isPathInTsconfigScope(root, join(root, "gen/c.ts"))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
      resetTsconfigScopeCache()
    }
  })

  // Each expected list is the answer of tsc 7.0.2 --listFilesOnly, except for `extends`.
  const FILES = ["a.ts", "src/a.ts", "src/deep/b.ts", "src/a.test.ts", "build/c.ts", "gen/e.ts"]
  const SRC = ["src/a.ts", "src/deep/b.ts", "src/a.test.ts"]
  const cases: [string, object, string[]][] = [
    ["./src", { include: ["./src"] }, SRC],
    ["./src/**/*", { include: ["./src/**/*"] }, SRC],
    ["src/*", { include: ["src/*"] }, ["src/a.ts", "src/a.test.ts"]],
    ["a dot", { include: ["."] }, FILES],
    ["configDir", { include: [`\${configDir}/src`] }, SRC],
    ["a source folder with the name build", {}, FILES],
    ["outDir", { compilerOptions: { outDir: "./build" } }, FILES.filter((f) => f !== "build/c.ts")],
    ["an empty exclude", { exclude: [], compilerOptions: { outDir: "build" } }, FILES],
    [
      "exclude",
      { exclude: ["./src/deep", "**/*.test.ts", "gen/"] },
      ["a.ts", "src/a.ts", "build/c.ts"],
    ],
    ["extends with no include (quiet)", { extends: "./base.json", files: ["a.ts"] }, FILES],
    ["extends with an include", { extends: "./base.json", include: ["gen"] }, ["gen/e.ts"]],
    ["items that are not strings", { include: [1, null, "gen"] }, ["gen/e.ts"]],
    // tsc ignores a pattern that goes above the project: only ./src/deep/../ counts.
    [
      "a dot-dot in a pattern",
      { include: ["src/../../gen/", "./src/deep/../"] },
      ["src/a.ts", "src/deep/b.ts", "src/a.test.ts"],
    ],
  ]
  for (const [name, config, expected] of cases) {
    it(`matches ${name}`, () => {
      resetTsconfigScopeCache()
      const root = fixture({ files: {} })
      writeFileSync(join(root, "tsconfig.json"), JSON.stringify(config))
      try {
        expect(FILES.filter((f) => isPathInTsconfigScope(root, join(root, f)))).toEqual(expected)
      } finally {
        rmSync(root, { recursive: true, force: true })
        resetTsconfigScopeCache()
      }
    })
  }

  it("stays fast on patterns that make a RegExp very slow", () => {
    resetTsconfigScopeCache()
    const root = fixture({ files: {} })
    const include = [`${"*a".repeat(30)}b`, `${"**/a/".repeat(30)}b`]
    writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ include }))
    try {
      const start = performance.now()
      expect(isPathInTsconfigScope(root, join(root, "a".repeat(200)))).toBe(false)
      expect(isPathInTsconfigScope(root, join(root, `${"a/".repeat(200)}x.ts`))).toBe(false)
      expect(performance.now() - start).toBeLessThan(1000)
    } finally {
      rmSync(root, { recursive: true, force: true })
      resetTsconfigScopeCache()
    }
  })
})
