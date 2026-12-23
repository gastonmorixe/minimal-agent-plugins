import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { expect, test } from "bun:test"

const payload = { sid: "main", title: "--test $(echo unsafe) 'a b'", source: "user" }
const event = {
  channel: "event.title.saved",
  source: "event",
  event: "title.saved",
  sid: payload.sid,
  payload,
}

function run(input: unknown, block = "block-1", withRex = true): string {
  const dir = mkdtempSync(join(import.meta.dir, ".fake-rex-"))
  try {
    if (withRex) {
      writeFileSync(join(dir, "rex"), `#!/bin/sh\nprintf '%s\\n' "$@" > args\n`, { mode: 0o755 })
    }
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
