import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeEach, describe, expect, test } from "bun:test"

import { DEFAULT_SETTINGS } from "./settings.ts"
import { loadTerminalSettings } from "./settings-file.ts"

const root = mkdtempSync(join(tmpdir(), "terminal-settings-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

let home: string
let count = 0
beforeEach(() => {
  home = join(root, `home-${count++}`)
  mkdirSync(home)
})

const load = (env: NodeJS.ProcessEnv = {}) =>
  loadTerminalSettings({ MINIMAL_AGENT_HOME: home, ...env })
const write = (name: string, text: string): string => {
  const path = join(home, name)
  writeFileSync(path, text)
  return path
}

describe("loadTerminalSettings", () => {
  test("no file: the defaults and no warning", () => {
    expect(load()).toEqual({ settings: DEFAULT_SETTINGS, warnings: [] })
  })

  test("config.jsonc, with a comment", () => {
    write("config.json", '{ "plugins": { "terminal": { "signal": "status" } } }')
    write("config.jsonc", '{ "plugins": { "terminal": { "signal": "progress", /* x */ } } }')
    expect(load().settings.signal).toBe("progress")
  })

  test("config.json when there is no config.jsonc", () => {
    write("config.json", '{ "plugins": { "terminal": { "title": false } } }')
    expect(load().settings.title).toBe(false)
  })

  test("MINIMAL_AGENT_CONFIG wins", () => {
    write("config.jsonc", '{ "plugins": { "terminal": { "signal": "status" } } }')
    const other = write("other.jsonc", '{ "plugins": { "terminal": { "signal": "progress" } } }')
    expect(load({ MINIMAL_AGENT_CONFIG: other }).settings.signal).toBe("progress")
  })

  test("a bad value: the default of that field and one warning", () => {
    write(
      "config.jsonc",
      '{ "plugins": { "terminal": { "signal": "secret-text", "title": false } } }',
    )
    const { settings, warnings } = load()
    expect(settings).toEqual({ ...DEFAULT_SETTINGS, title: false })
    expect(warnings).toHaveLength(1)
    expect(warnings.join()).not.toContain("secret-text")
  })

  test("a bad file: the defaults and one warning with no text of the file", () => {
    write("config.jsonc", '{ "apiKey": "secret-text", ')
    const { settings, warnings } = load()
    expect(settings).toEqual(DEFAULT_SETTINGS)
    expect(warnings).toHaveLength(1)
    expect(warnings.join()).not.toContain("secret-text")
  })

  test("a folder in the place of the file", () => {
    mkdirSync(join(home, "config.jsonc"))
    expect(load().settings).toEqual(DEFAULT_SETTINGS)
  })
})
