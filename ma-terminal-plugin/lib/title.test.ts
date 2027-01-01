import { describe, expect, test } from "bun:test"

import { cellWidth } from "./text.ts"
import { composeTitle, folderLabel } from "./title.ts"

const all = { sessionTitle: "Fix login retry", agentName: "Juan", folder: "web" }

describe("composeTitle", () => {
  const ROWS: [string, Parameters<typeof composeTitle>[0], string][] = [
    ["session title and agent, no folder", all, "Fix login retry \u00b7 Juan"],
    ["no session title", { ...all, sessionTitle: null }, "Juan \u00b7 web"],
    ["no session title and no agent", { folder: "web" }, "minimal-agent \u00b7 web"],
    ["no agent", { ...all, agentName: undefined }, "Fix login retry"],
    ["nothing", {}, "minimal-agent"],
    [
      "a session title with only controls",
      { ...all, sessionTitle: "\x1b[0m\x07" },
      "Juan \u00b7 web",
    ],
    [
      "a session title that shows nothing",
      { ...all, sessionTitle: "\u200d\u200c" },
      "Juan \u00b7 web",
    ],
    [
      "hostile text in each part",
      { sessionTitle: "Fix\x1b\\\x1b]52;c;QUJD\x07 bug\u202e", agentName: "J\u009b2Juan\n" },
      "Fix bug \u00b7 Juan",
    ],
    ["a hostile folder", { folder: "we\x1b]0;x\x07b" }, "minimal-agent \u00b7 web"],
    ["a folder in the home", { agentName: "Juan", folder: "~" }, "Juan \u00b7 ~"],
  ]
  test.each(ROWS)("%s", (_name, parts, expected) => {
    expect(composeTitle(parts)).toBe(expected)
  })

  test("the limits are 40, 12 and 20 cells", () => {
    const long = "x".repeat(100)
    const cut = (cells: number): string => `${"x".repeat(cells - 1)}\u2026`
    expect(composeTitle({ sessionTitle: long, agentName: long })).toBe(
      `${cut(40)} \u00b7 ${cut(12)}`,
    )
    expect(composeTitle({ agentName: long, folder: long })).toBe(`${cut(12)} \u00b7 ${cut(20)}`)
    const exact = "x".repeat(40)
    expect(composeTitle({ sessionTitle: exact })).toBe(exact)
  })

  test("wide text uses cells, not characters", () => {
    const title = composeTitle({ sessionTitle: "\u65e5".repeat(30) })
    expect(title).toBe(`${"\u65e5".repeat(19)}\u2026`)
    expect(cellWidth(title)).toBe(39)
  })
})

describe("folderLabel", () => {
  const ROWS: [string, string, string][] = [
    ["/Users/user/Projects/web", "/Users/user", "web"],
    ["/Users/user/Projects/web/", "/Users/user", "web"],
    ["/Users/user", "/Users/user", "~"],
    ["/Users/user/", "/Users/user", "~"],
    ["/Users/user", "/Users/user/", "~"],
    ["/", "/Users/user", "/"],
    ["/Users/user", "", "user"],
    ["", "", ""],
  ]
  test.each(ROWS)("'%s' with home '%s'", (directory, home, expected) => {
    expect(folderLabel(directory, home)).toBe(expected)
  })
})
