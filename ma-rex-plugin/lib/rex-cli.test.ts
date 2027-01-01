import { realpathSync } from "node:fs"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { FAKE_BLOCK, type FakeMode, FakeRex } from "../__fixtures__/fake-rex.ts"

import { parseBlockView, RexCli, type RexFailure } from "./rex-cli.ts"

let rex: FakeRex
beforeEach(() => {
  rex = new FakeRex()
})
afterEach(() => rex.dispose())

const SHELL = { label: "shell", flavor: "com.superlogical.terminal.shell" }

test("uses the exact arguments, async and sync, in the home folder", async () => {
  const cli = new RexCli(rex.pane())
  expect(await cli.inspect()).toEqual({ ok: true, value: SHELL })
  expect((await cli.rename("--help $(id) 'a' \"b\" \\")).ok).toBe(true)
  expect(rex.label()).toBe("--help $(id) 'a' \"b\" \\")
  expect(cli.inspectSync(2000)).toMatchObject({ ok: true, value: { label: rex.label() } })
  expect(cli.renameSync("B", 2000).ok).toBe(true)

  const common = ["--autostart=false", "--timeout", "2s", "block"]
  expect(rex.calls()).toEqual([
    [...common, "inspect", FAKE_BLOCK, "--json"],
    [...common, "rename", "--", FAKE_BLOCK, "--help $(id) 'a' \"b\" \\"],
    [...common, "inspect", FAKE_BLOCK, "--json"],
    [...common, "rename", "--", FAKE_BLOCK, "B"],
  ])
  expect(realpathSync(rex.lastCwd())).toBe(realpathSync(rex.root))
})

describe("failures are results", () => {
  test.each<[FakeMode, RexFailure]>([
    ["exit 1", "failed"],
    ["exit 3", "gone"],
    ["exit 4", "no-server"],
    ["bad-json", "failed"],
    ["hang", "timeout"],
  ])("%s gives %s", async (mode, failure) => {
    rex.setMode("inspect", mode)
    // A start of the program can be slow on a busy computer.
    const limitMs = mode === "hang" ? 300 : 4000
    const cli = new RexCli(rex.pane(), limitMs)
    expect(await cli.inspect()).toMatchObject({ ok: false, failure })
    expect(cli.inspectSync(limitMs)).toMatchObject({ ok: false, failure })
  })

  test("a program that does not exist", async () => {
    const cli = new RexCli({ ...rex.pane(), rex: `${rex.root}/absent/rex` })
    expect(await cli.rename("A")).toMatchObject({ ok: false, failure: "failed" })
    expect(cli.renameSync("A", 300)).toMatchObject({ ok: false, failure: "failed" })
  })

  test("a grandchild that keeps stdout open does not hold the call", async () => {
    rex.setMode("inspect", "grandchild")
    const call = new RexCli(rex.pane(), 700).inspect()
    expect(await call).toMatchObject({ ok: false, failure: "timeout" })
  })

  test("killRunning ends a call that hangs", async () => {
    rex.setMode("inspect", "hang")
    const cli = new RexCli(rex.pane())
    const call = cli.inspect()
    await Bun.sleep(50)
    cli.killRunning()
    expect(await call).toMatchObject({ ok: false, failure: "timeout" })
    cli.killRunning()
  })
})

test("parseBlockView needs a label, and permits no flavor", () => {
  expect(parseBlockView('{"block":{"label":"A"}}')).toEqual({
    ok: true,
    value: { label: "A", flavor: "" },
  })
  for (const text of ["", "null", "[]", "{}", '{"block":null}', '{"block":{"label":1}}']) {
    expect(parseBlockView(text).ok).toBe(false)
  }
})
