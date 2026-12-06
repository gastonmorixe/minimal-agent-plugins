/**
 * Integration test for the heartbeat slot: it should reconcile a finished job
 * and emit a `prompt.inject` completion digest on the bus, and render a widget
 * while a job is running.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { displayWidth, stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"

import { resetRegistryForTests } from "../lib/registry.ts"
import { BgJobStore } from "../lib/store.ts"
import { jobId, pid } from "../lib/types.ts"

import bgRun from "./bg_run.ts"
import heartbeat from "./heartbeat.ts"

const PKG = join(import.meta.dir, "..")
const SID = "hb-session"
/** How long a test polls for a job to finish. Under load the runner can take seconds. */
const POLL_DEADLINE_MS = 15_000
/** The test timeout must be longer than the poll deadline, or the deadline never applies. */
const TEST_TIMEOUT_MS = 20_000

let root: string
beforeEach(() => {
  resetRegistryForTests()
  root = mkdtempSync(join(tmpdir(), "bghb-"))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function env(): Record<string, string> {
  return { ...process.env, MINIMAL_AGENT_HOME: root } as Record<string, string>
}

function runCtx(command: string) {
  return {
    trigger: { type: "tool" as const, name: "BackgroundRun", input: { command } },
    packageDir: PKG,
    cwd: root,
    env: env(),
    abort: new AbortController().signal,
    stdout: process.stdout,
    stdin: process.stdin,
    stderr: process.stderr,
    agent: { sessionId: SID, pid: process.pid, model: "t", version: "0" },
  }
}

function slotCtx(emits: Array<{ channel: string; payload: unknown }>, tick = 0) {
  return {
    packageDir: PKG,
    cwd: root,
    env: env(),
    abort: new AbortController().signal,
    stderr: process.stderr,
    tick,
    emit: (channel: string, payload?: unknown) => emits.push({ channel, payload }),
    agent: { sessionId: SID, pid: process.pid, model: "t", version: "0" },
  }
}

function store(): BgJobStore {
  return new BgJobStore(SID, { sessionsDir: join(root, "sessions") })
}

describe("heartbeat", () => {
  test("disabled by env returns null", async () => {
    const out = await heartbeat({
      ...slotCtx([]),
      env: { ...env(), MINIMAL_AGENT_DISABLE_BGJOBS: "1" },
    })
    expect(out).toBeNull()
  })

  test(
    "emits a completion digest when a job finishes",
    async () => {
      await bgRun(runCtx("echo finished-now"))
      // Only a heartbeat pass reconciles the job and injects the digest. A fixed
      // sleep plus a fixed count of short polls (about 1.4 s in all) failed under
      // load: the runner had not finished yet. Poll to a deadline instead, and
      // run one heartbeat pass on each poll.
      const emits: Array<{ channel: string; payload: unknown }> = []
      let injected = false
      const start = Date.now()
      for (let i = 0; !injected && Date.now() - start < POLL_DEADLINE_MS; i++) {
        await heartbeat(slotCtx(emits, i))
        injected = emits.some((e) => e.channel === "prompt.inject")
        if (!injected) await Bun.sleep(50)
      }
      expect(injected).toBe(true)
      const digest = emits.find((e) => e.channel === "prompt.inject")
      expect(JSON.stringify(digest?.payload)).toContain("j1")
      expect(store().get("j1")?.status.kind).toBe("exited")
    },
    TEST_TIMEOUT_MS,
  )

  test("renders a widget while a job runs, null when idle", async () => {
    // idle first
    const idle = await heartbeat(slotCtx([]))
    expect(idle).toBeNull()

    await bgRun(runCtx("sleep 2"))
    const running = await heartbeat(slotCtx([], 3))
    expect(typeof running).toBe("string")
    expect(running ?? "").toContain("running")
  }, 10000)

  test("the row clock uses the host frame time ctx.nowMs", async () => {
    await bgRun(runCtx("sleep 3"))
    const spawned = Date.parse(store().get("j1")?.spawnedAt ?? "")
    expect(Number.isFinite(spawned)).toBe(true)
    const out = await heartbeat({ ...slotCtx([], 1), nowMs: spawned + 74_321 })
    const rows = stripAnsi(out ?? "").split("\n")
    expect(rows[1]).toContain("1:14")
  }, 10000)

  test(
    "the activity probe uses the real time, not the frame time",
    async () => {
      // The frame time is 60 s in the future. The probe must record the log
      // growth at the real time, so the row shows 60 s of silence. A probe at
      // the frame time records the growth in the future and shows "run".
      await bgRun(runCtx("echo a; sleep 0.5; echo b; sleep 5"))
      let out = ""
      const start = Date.now()
      while (Date.now() - start < POLL_DEADLINE_MS) {
        out = stripAnsi((await heartbeat({ ...slotCtx([], 1), nowMs: Date.now() + 60_000 })) ?? "")
        if (out.endsWith(" b")) break
        await Bun.sleep(50)
      }
      // About 60 s of silence: `0:59` or `1:00`, by the real time between calls.
      expect(out).toMatch(/› quiet (0:59|1:00) · b$/)
    },
    TEST_TIMEOUT_MS,
  )

  test("the hold of a finished row uses the frame time", async () => {
    // A success row stays 8 s after the end. At the frame time the row has
    // 100 ms of hold left. At the real time the hold ended 300 ms ago. The
    // row state and the hold must use the same (frame) time.
    const ended = Date.now() - 8_300
    store().upsert({
      id: jobId("j1"),
      command: "true",
      cwd: root,
      runnerPid: pid(1),
      timeoutMs: 600_000,
      spawnedAt: new Date(ended - 5_000).toISOString(),
      status: { kind: "exited", exitCode: 0, endedAt: new Date(ended).toISOString() },
      logPath: join(root, "j1.log"),
      statusPath: join(root, "j1.status.json"),
    })
    const out = await heartbeat({ ...slotCtx([], 1), nowMs: ended + 7_900 })
    expect(stripAnsi(out ?? "")).toContain("j1")
  })

  test("no widget row is wider than the terminal columns", async () => {
    const before = Object.getOwnPropertyDescriptor(process.stdout, "columns")
    Object.defineProperty(process.stdout, "columns", { value: 30, configurable: true })
    try {
      await bgRun(runCtx(`sleep 2 # ${"x".repeat(200)}`))
      const out = await heartbeat(slotCtx([], 1))
      expect(typeof out).toBe("string")
      for (const row of stripAnsi(out ?? "").split("\n")) {
        expect(displayWidth(row)).toBeLessThanOrEqual(29)
      }
    } finally {
      if (before) Object.defineProperty(process.stdout, "columns", before)
      else Reflect.deleteProperty(process.stdout, "columns")
    }
  }, 10000)

  test(
    "shows the last output line of a running job, inside the footer reserve",
    async () => {
      const before = Object.getOwnPropertyDescriptor(process.stdout, "columns")
      Object.defineProperty(process.stdout, "columns", { value: 80, configurable: true })
      try {
        await bgRun(runCtx(`printf '\\033[31mred-line\\033[0m\\n'; sleep 3`))
        let out: string | null = null
        const start = Date.now()
        while (Date.now() - start < POLL_DEADLINE_MS) {
          out = await heartbeat({ ...slotCtx([], 1), footerReservedWidth: 11 })
          if (stripAnsi(out ?? "").includes("red-line")) break
          await Bun.sleep(50)
        }
        const rows = stripAnsi(out ?? "").split("\n")
        expect(rows[1]).toContain("› red-line")
        for (const row of rows) expect(displayWidth(row)).toBeLessThanOrEqual(69)
      } finally {
        if (before) Object.defineProperty(process.stdout, "columns", before)
        else Reflect.deleteProperty(process.stdout, "columns")
      }
    },
    TEST_TIMEOUT_MS,
  )
})
