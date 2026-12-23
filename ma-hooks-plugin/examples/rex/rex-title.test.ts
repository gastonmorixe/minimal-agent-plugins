import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, test } from "bun:test"

import config from "./hooks.json"

const payload = { sid: "main", title: "--test $(echo unsafe) 'a b'", source: "user" }
const event = {
  channel: "event.title.saved",
  source: "event",
  event: "title.saved",
  sid: payload.sid,
  payload,
}

/** A fake Rex CLI that writes its arguments to `$HOME/args`. */
function writeFakeRex(dir: string): void {
  const script = `#!/bin/sh\nprintf '%s\\n' "$@" > "$HOME/args"\n`
  writeFileSync(join(dir, "rex"), script, { mode: 0o755 })
}

function run(input: unknown, block = "block-1", withRex = true): string {
  const dir = mkdtempSync(join(tmpdir(), "fake-rex-"))
  try {
    if (withRex) writeFakeRex(dir)
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "rex-title.ts")], {
      cwd: dir,
      env: { PATH: dir, HOME: dir, REX_BLOCK: block, MA_SESSION_ID: "main" },
      stdin: Buffer.from(JSON.stringify(input)),
    })
    expect(result.exitCode).toBe(0)
    expect(result.stderr.toString()).toBe("")
    const args = join(dir, "args")
    return existsSync(args) ? readFileSync(args, "utf8") : ""
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("passes the block and title as literal arguments after --", () => {
  expect(run(event)).toBe(`block\nrename\n--\nblock-1\n${payload.title}\n`)
})

test("skips subagents and other sessions", () => {
  expect(run({ ...event, agentId: "A1" })).toBe("")
  expect(run({ ...event, leadSid: "lead" })).toBe("")
  expect(run({ ...event, payload: { ...payload, sid: "other" } })).toBe("")
  expect(run({ ...event, sid: "other", payload: { ...payload, sid: "other" } })).toBe("")
})

test("skips missing Rex, no block, other events and invalid titles", () => {
  expect(run(event, "block-1", false)).toBe("")
  expect(run(event, "")).toBe("")
  expect(run({ ...event, channel: "event.other" })).toBe("")
  expect(run({ ...event, payload: { ...payload, title: "\0" } })).toBe("")
})

test("the command in hooks.json does not load the bunfig.toml of the project", () => {
  const home = mkdtempSync(join(tmpdir(), "fake-rex-"))
  try {
    // The plugin runs a hook command with `sh -c` in the project folder.
    const project = join(home, "project")
    mkdirSync(project)
    writeFileSync(join(project, "bunfig.toml"), 'preload = ["./preload.ts"]\n')
    const marker = join(home, "preload-ran")
    writeFileSync(
      join(project, "preload.ts"),
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")\n`,
    )
    const hooks = join(home, ".agents", "hooks")
    mkdirSync(hooks, { recursive: true })
    copyFileSync(join(import.meta.dir, "rex-title.ts"), join(hooks, "rex-title.ts"))
    writeFakeRex(home)
    symlinkSync(process.execPath, join(home, "bun"))

    const command = config.hooks["event.title.saved"][0]?.hooks[0]?.command ?? ""
    const result = Bun.spawnSync(["/bin/sh", "-c", command], {
      cwd: project,
      env: { PATH: home, HOME: home, REX_BLOCK: "block-1", MA_SESSION_ID: "main" },
      stdin: Buffer.from(JSON.stringify(event)),
    })
    expect(result.stderr.toString()).toBe("")
    expect(result.exitCode).toBe(0)
    expect(existsSync(marker)).toBe(false)
    expect(readFileSync(join(home, "args"), "utf8")).toBe(
      `block\nrename\n--\nblock-1\n${payload.title}\n`,
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
