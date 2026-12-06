/**
 * The heartbeat slot uses two clocks: the real time for the due checks and
 * the host frame time (`ctx.nowMs`) for the status row text only.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { CronStore } from "../lib/store.ts"

import heartbeat from "./heartbeat.ts"

const SID = "hb-session"
let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ma-sched-hb-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function slotCtx(emits: string[], nowMs: number) {
  return {
    packageDir: "/tmp",
    cwd: "/tmp",
    env: { MINIMAL_AGENT_CRON_DIR: dir },
    abort: new AbortController().signal,
    stderr: process.stderr,
    // Not the first tick, so the resume prune does not run.
    tick: 1,
    nowMs,
    emit: (channel: string) => emits.push(channel),
    agent: { sessionId: SID, pid: 1, model: "m", version: "0" },
  }
}

describe("heartbeat", () => {
  it("the due check uses the real time, not the frame time", async () => {
    const now = Date.now()
    // A one-shot that is due 500 ms after the real time. The frame time is
    // 400 ms after the due time. A due check on the frame time fires it early.
    const store = new CronStore(SID, { dir })
    store.replaceAll([
      {
        id: "abcd1234",
        cron: "* * * * *",
        prompt: "ping",
        recurs: false,
        pace: "fixed",
        createdAt: now - 60_000,
        nextAtMs: now + 500,
      },
    ])
    const emits: string[] = []
    const out = await heartbeat(slotCtx(emits, now + 900))
    expect(emits).not.toContain("prompt.inject")
    expect(store.load()).toHaveLength(1)
    expect(typeof out).toBe("string")
  })
})
