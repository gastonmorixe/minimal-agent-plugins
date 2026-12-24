// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { describe, expect, test } from "bun:test"

import { buildHint, GRANT_HINT, isSourceCheckout, missingHelperText } from "./missing-helper.ts"

describe("isSourceCheckout", () => {
  test("true when native/Sources exists", () => {
    const seen: string[] = []
    const exists = (p: string) => {
      seen.push(p)
      return true
    }
    expect(isSourceCheckout("/pkg", exists)).toBe(true)
    expect(seen).toEqual(["/pkg/native/Sources"])
  })

  test("false for an embedded package with no sources", () => {
    expect(isSourceCheckout("/cache/embedded/b1/ma-computer-use-plugin", () => false)).toBe(false)
  })
})

describe("missingHelperText", () => {
  test("dev checkout: build hint and grant hint", () => {
    const t = missingHelperText("/pkg/native/build/ComputerUseHelper", buildHint("/pkg"))
    expect(t).toContain("bun run '/pkg/bin/cud.ts' build --if-needed")
    expect(t).toContain("/pkg/native/build/ComputerUseHelper")
    expect(t).toContain(GRANT_HINT)
  })

  test("the build command quotes a path with a space and a quote", () => {
    expect(buildHint("/a b/it's")).toContain(
      "bun run '/a b/it'\\''s/bin/cud.ts' build --if-needed\n",
    )
  })

  test("with CUD_HELPER there is no build command, because the build does not change that file", () => {
    const t = buildHint("/pkg", "/custom/helper")
    expect(t).toContain("/custom/helper")
    expect(t).toContain("Do not send this call again.")
    expect(t).not.toContain("bun run")
  })

  test("compiled CLI: no build hint, no tool names, grant hint", () => {
    const t = missingHelperText("/cache/x/native/build/ComputerUseHelper", undefined)
    expect(t).toContain("does not include the computer-use helper")
    expect(t).toContain(GRANT_HINT)
    for (const word of ["bun", "cud.ts", "xcode", "swiftc", "git"]) {
      expect(t.toLowerCase()).not.toContain(word)
    }
  })
})
