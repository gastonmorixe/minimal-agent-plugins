import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import type { RunModeFact } from "@minimal-agent/core/plugin-api/types/plugin"

import { FAKE_BLOCK, FakeRex } from "../__fixtures__/fake-rex.ts"

import { closedGate, detectRexPane, findRex } from "./rex-env.ts"

const REPL: RunModeFact = { mode: "repl", interactive: true }

let rex: FakeRex
beforeEach(() => {
  rex = new FakeRex()
})
afterEach(() => rex.dispose())

/** Put a program with the name `rex` in `dir`. */
function addProgram(dir: string): string {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, "rex")
  writeFileSync(path, "#!/bin/sh\nexit 9\n", { mode: 0o755 })
  return path
}

describe("closedGate", () => {
  test("is open in the interactive REPL in a Rex pane", () => {
    expect(closedGate(rex.env(), REPL)).toBeNull()
  })

  test.each<[string, RunModeFact | undefined]>([
    ["no run fact", undefined],
    ["a sub-agent", { mode: "subagent", interactive: false }],
    ["one-shot", { mode: "one-shot", interactive: false }],
    ["host mode", { mode: "host", interactive: false }],
    ["a REPL with no terminal", { mode: "repl", interactive: false }],
  ])("is closed for %s", (_name, run) => {
    expect(closedGate(rex.env(), run)).not.toBeNull()
  })

  test.each([
    ["an empty block id", { REX_BLOCK: "" }],
    ["a bad block id", { REX_BLOCK: "block:../../../../../../etc/passwd/aaaaaaaaa" }],
    ["a block id with more text", { REX_BLOCK: `${FAKE_BLOCK}\n` }],
    ["a different terminal", { TERM_PROGRAM: "iTerm.app" }],
    ["tmux", { TMUX: "/tmp/tmux-501/default,1,0" }],
    ["screen", { STY: "1.pts" }],
    ["zellij", { ZELLIJ: "0" }],
  ])("is closed for %s", (_name, extra) => {
    expect(closedGate(rex.env(extra), REPL)).not.toBeNull()
  })
})

describe("findRex", () => {
  const find = (env: Record<string, string>): string | null =>
    findRex({ HOME: rex.root, ...env }, rex.project)

  test("REX_BIN_DIR wins over PATH", () => {
    const other = join(rex.root, "other")
    addProgram(other)
    expect(find({ REX_BIN_DIR: rex.binDir, PATH: other })).toBe(rex.program)
  })

  test("an absent REX_BIN_DIR uses PATH", () => {
    expect(find({ REX_BIN_DIR: join(rex.root, "absent"), PATH: rex.binDir })).toBe(rex.program)
    expect(find({ PATH: rex.binDir })).toBe(rex.program)
  })

  test("ignores entries that are not absolute, and finds a later good entry", () => {
    expect(find({ REX_BIN_DIR: "bin", PATH: "." })).toBeNull()
    expect(find({ PATH: `:.:bin:${rex.binDir}` })).toBe(rex.program)
  })

  test("ignores a program in the project folder, and finds a later good entry", () => {
    addProgram(rex.project)
    addProgram(join(rex.project, "node_modules", ".bin"))
    const inside = `${rex.project}:${join(rex.project, "node_modules", ".bin")}`
    expect(find({ REX_BIN_DIR: rex.project, PATH: inside })).toBeNull()
    expect(find({ PATH: `${inside}:${rex.binDir}` })).toBe(rex.program)
  })

  test("ignores a link into the project folder", () => {
    const target = addProgram(rex.project)
    const links = join(rex.root, "links")
    mkdirSync(links)
    symlinkSync(target, join(links, "rex"))
    expect(find({ PATH: links })).toBeNull()
  })

  test("a folder that only starts with the name of the project is good", () => {
    const sibling = `${rex.project}-tools`
    expect(addProgram(sibling)).toBe(find({ PATH: sibling }) ?? "")
  })

  test("ignores a folder and a file that is not executable", () => {
    const folder = join(rex.root, "folder")
    mkdirSync(join(folder, "rex"), { recursive: true })
    const plain = join(rex.root, "plain")
    chmodSync(addProgram(plain), 0o644)
    expect(find({ PATH: `${folder}:${plain}` })).toBeNull()
  })
})

describe("findRex, by start folder", () => {
  const HOMEBREW = "opt/homebrew/bin"
  const SERVER = "home/Library/Rex Server/bin"
  const REPO_BIN = "home/repo/bin"
  const REPO_MODULES = "home/repo/node_modules/.bin"
  const PLAIN_MODULES = "home/plain/node_modules/.bin"
  const ALL = [HOMEBREW, SERVER, REPO_BIN, REPO_MODULES, PLAIN_MODULES]

  // Each row: the start folder, the folders with `.git`, the good programs.
  test.each<[string, string, string[], string[]]>([
    ["home", "home", ["home/repo"], [HOMEBREW, SERVER]],
    ["the root folder", "/", ["home/repo"], [HOMEBREW, SERVER]],
    ["a parent of home", ".", ["home/repo"], [HOMEBREW, SERVER]],
    ["a repo", "home/repo", ["home/repo"], [HOMEBREW, SERVER]],
    ["a subfolder of a repo", "home/repo/a/b", ["home/repo"], [HOMEBREW, SERVER]],
    ["a repo in a repo", "home/repo/a", ["home/repo", "home/repo/a"], [HOMEBREW, SERVER]],
    ["home with .git", "home", ["home", "home/repo"], [HOMEBREW, SERVER]],
    ["a repo, home with .git", "home/repo/a", ["home", "home/repo"], [HOMEBREW, SERVER]],
    ["a repo, Homebrew with .git", "home/repo", ["opt/homebrew", "home/repo"], [HOMEBREW, SERVER]],
    ["Homebrew with .git", "opt/homebrew/Library", ["opt/homebrew", "home/repo"], [SERVER]],
    ["a project with no .git", "home/repo", [], [HOMEBREW, SERVER]],
    // The known limit: nothing shows that `repo` is a project.
    ["home, a project with no .git", "home", [], [HOMEBREW, SERVER, REPO_BIN]],
  ])("%s", (_name, start, repos, good) => {
    const at = (path: string): string => (path === "/" ? "/" : join(rex.root, "tree", path))
    for (const dir of [start, ...repos.map((repo) => join(repo, ".git"))]) {
      mkdirSync(at(dir), { recursive: true })
    }
    for (const dir of ALL) addProgram(at(dir))
    const links = at("links")
    for (const [index, dir] of ALL.entries()) {
      const link = join(links, String(index))
      mkdirSync(link, { recursive: true })
      symlinkSync(join(at(dir), "rex"), join(link, "rex"))
    }

    const accepted = (env: (dir: string, index: number) => Record<string, string>): string[] =>
      ALL.filter((dir, i) => findRex({ HOME: at("home"), ...env(dir, i) }, at(start)) !== null)
    expect(accepted((dir) => ({ REX_BIN_DIR: at(dir) }))).toEqual(good)
    expect(accepted((dir) => ({ PATH: at(dir) }))).toEqual(good)
    // Through a link, only the real path shows the project.
    expect(accepted((_dir, i) => ({ PATH: join(links, String(i)) }))).toEqual(good)
  })

  test("a link in a project to a good program is not good", () => {
    const bin = join(rex.project, "bin")
    mkdirSync(bin)
    symlinkSync(rex.program, join(bin, "rex"))
    expect(findRex({ HOME: rex.root, PATH: bin }, rex.project)).toBeNull()
  })
})

test("detectRexPane gives the pane, or the reason", () => {
  const env = rex.env()
  expect(detectRexPane(env, REPL, rex.project)).toEqual({
    ok: true,
    pane: { rex: rex.program, block: FAKE_BLOCK, env },
  })
  const none = detectRexPane({ ...env, REX_BIN_DIR: "", PATH: "" }, REPL, rex.project)
  expect(none).toEqual({ ok: false, reason: "no rex program found" })
})
