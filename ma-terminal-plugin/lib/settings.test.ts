import { describe, expect, test } from "bun:test"

import { DEFAULT_SETTINGS, parseTerminalSettings } from "./settings.ts"

const parse = (terminal: unknown) => parseTerminalSettings({ plugins: { terminal } })

describe("parseTerminalSettings", () => {
  test("the defaults of SPEC 7.4", () => {
    expect(DEFAULT_SETTINGS).toEqual({
      enabled: true,
      signal: "auto",
      title: true,
      notifications: "auto",
    })
  })

  const ABSENT: [string, unknown][] = [
    ["undefined", undefined],
    ["null", null],
    ["a text", "x"],
    ["an array", []],
    ["no plugins", {}],
    ["plugins is not an object", { plugins: 3 }],
    ["no terminal key", { plugins: {} }],
    ["an empty object", { plugins: { terminal: {} } }],
    ["a key that is not known", { plugins: { terminal: { color: "red" } } }],
  ]
  test.each(ABSENT)("%s: the defaults, and no warning", (_name, config) => {
    expect(parseTerminalSettings(config)).toEqual({ settings: DEFAULT_SETTINGS, warnings: [] })
  })

  const GOOD: [string, unknown][] = [
    ["enabled", true],
    ["enabled", false],
    ["signal", "auto"],
    ["signal", "status"],
    ["signal", "progress"],
    ["title", true],
    ["title", false],
    ["notifications", "auto"],
    ["notifications", "off"],
  ]
  test.each(GOOD)("%s: %p", (name, value) => {
    expect(parse({ [name]: value })).toEqual({
      settings: { ...DEFAULT_SETTINGS, [name]: value } as never,
      warnings: [],
    })
  })

  const BAD: [string, unknown][] = [
    ["enabled", "false"],
    ["signal", "AUTO"],
    ["signal", null],
    ["signal", ["auto"]],
    ["title", 0],
    ["notifications", true],
    ["notifications", "on"],
  ]
  test.each(BAD)("bad %s: %p gives the default and one warning", (name, value) => {
    const { settings, warnings } = parse({ [name]: value })
    expect(settings).toEqual(DEFAULT_SETTINGS)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toStartWith(`plugins.terminal.${name} must be one of `)
  })

  test("one bad value does not change the good ones, and the warning has no value", () => {
    const { settings, warnings } = parse({ signal: "secret\x1b[31m", title: false })
    expect(settings).toEqual({ ...DEFAULT_SETTINGS, title: false })
    expect(warnings).toEqual([
      'plugins.terminal.signal must be one of "auto", "status", "progress". The plugin uses "auto".',
    ])
  })

  test.each([[null], [false], ["off"], [[]]])("terminal is %p: one warning", (terminal) => {
    const { settings, warnings } = parse(terminal)
    expect(settings).toEqual(DEFAULT_SETTINGS)
    expect(warnings).toHaveLength(1)
  })
})
