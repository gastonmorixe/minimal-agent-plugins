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
  it("targets the store session and keeps legacy and all identities across ticks", async () => {
    const now = Date.now()
    const store = new CronStore(SID, { dir })
    const legacy = {
      id: "S1",
      cron: "* * * * *",
      prompt: "ping",
      recurs: true,
      pace: "dynamic" as const,
      intervalMs: 5000,
      createdAt: now - 10000,
      nextAtMs: now - 1,
    }
    store.replaceAll([legacy, { ...legacy, id: "S2", delivery: "all", instanceKey: "second" }])
    const key = new CronStore(SID, { dir }).get("S1")?.instanceKey
    expect(key).toBeTruthy()
    for (const tick of [1, 2]) {
      const events: unknown[] = []
      await heartbeat({
        ...slotCtx([], now),
        tick,
        emit: (channel, payload) => events.push({ channel, payload }),
      })
      expect(events).toEqual(
        [
          { id: "S1", instanceKey: key, delivery: "latest" },
          { id: "S2", instanceKey: "second", delivery: "all" },
        ].map((schedule) => ({
          channel: "prompt.inject",
          payload: {
            text: "ping",
            source: `cron:${schedule.id}`,
            sessionId: store.sessionId,
            schedule: { ...schedule, triggeredAt: expect.any(Number) },
          },
        })),
      )
      if (tick === 1) {
        const entries = store.load()
        for (const entry of entries) {
          entry.lastFiredAt = now - 5001
          entry.nextAtMs = now - 1
        }
        store.replaceAll(entries)
      }
    }
  })

  it("uses the live slot width on each render and a compact countdown without it", async () => {
    const now = Date.now()
    const store = new CronStore(SID, { dir })
    store.replaceAll([
      {
        id: "abcd1234",
        cron: "* * * * *",
        prompt: "ping",
        recurs: false,
        pace: "fixed",
        createdAt: now,
        nextAtMs: now + 300_000,
      },
    ])
    const ctx = slotCtx([], now)
    const tui = { columns: 12 }
    const narrow = await heartbeat({ ...ctx, tui })
    expect(narrow).toContain("1 task")
    expect(narrow).not.toContain("abcd1234")
    tui.columns = 90
    expect(await heartbeat({ ...ctx, tui })).toContain("abcd1234")
    const compact = await heartbeat(ctx)
    expect(compact).toContain("next in 5m")
    expect(compact).not.toContain("abcd1234")
  })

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
