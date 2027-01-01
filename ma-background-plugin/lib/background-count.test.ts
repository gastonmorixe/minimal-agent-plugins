/**
 * The count of background jobs on the real hook bus, through the real
 * heartbeat. A `sleep` process plays the runner of most jobs. One test uses the
 * real tools and the real runner.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { Hooks } from "@minimal-agent/core/host-kit/hooks"

import bgLogs from "../handlers/bg_logs.ts"
import bgRun from "../handlers/bg_run.ts"
import bgStatus from "../handlers/bg_status.ts"
import bgStop from "../handlers/bg_stop.ts"
import heartbeat from "../handlers/heartbeat.ts"

import { MAX_WAKING_LIMIT_MS, resetBackgroundCountForTests } from "./background-count.ts"
import type { LiveAreaHandlerContext, TUIContext } from "./host-types.ts"
import { jobsDir, logPath, statusPath } from "./paths.ts"
import { resetRegistryForTests } from "./registry.ts"
import { BgJobStore } from "./store.ts"
import { jobId, pid } from "./types.ts"

const PKG = join(import.meta.dir, "..")
const SID = "count-session"
const COUNT = "background.didChange"
const TEN_MIN_MS = 600_000

let home: string
let sessions: string
let store: BgJobStore
let hooks: Hooks
/** `count:<n>` or `inject`, in the order of the bus. */
let seen: string[]
let children: ReturnType<typeof sleeper>[]

function sleeper() {
  return Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bg-count-"))
  sessions = join(home, "sessions")
  mkdirSync(jobsDir(sessions, SID), { recursive: true })
  store = new BgJobStore(SID, { sessionsDir: sessions })
  hooks = new Hooks({ logger: () => {} })
  seen = []
  children = []
  hooks.on(
    COUNT,
    (payload: unknown) => {
      expect(payload).toMatchObject({ sid: SID, source: "background-jobs" })
      seen.push(`count:${(payload as { waking: number }).waking}`)
    },
    { caller: "plugin" },
  )
  hooks.eventBus.on("prompt.inject", () => void seen.push("inject"))
  resetRegistryForTests()
  resetBackgroundCountForTests()
})

afterEach(async () => {
  for (const child of children) child.kill("SIGKILL")
  await Promise.all(children.map((child) => child.exited))
  hooks.dispose()
  resetRegistryForTests()
  resetBackgroundCountForTests()
  rmSync(home, { recursive: true, force: true })
})

/** What the slot and the tools get from the host. */
function base() {
  return {
    packageDir: PKG,
    cwd: home,
    env: { PATH: process.env.PATH ?? "", HOME: home, MINIMAL_AGENT_HOME: home },
    abort: new AbortController().signal,
    stderr: process.stderr,
    agent: { sessionId: SID, pid: process.pid, model: "test", version: "0" },
  }
}

/** One heartbeat. Gives the events of this beat. */
async function beat(over: Partial<LiveAreaHandlerContext> = {}): Promise<string[]> {
  seen.length = 0
  await heartbeat({
    ...base(),
    tick: 1,
    emit: (channel: string, payload?: unknown) => hooks.eventBus.emit(channel, payload),
    ...over,
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  return [...seen]
}

function toolCtx(name: string, input: Record<string, unknown>): TUIContext {
  return {
    ...base(),
    trigger: { type: "tool", name, input },
    stdout: process.stdout,
    stdin: process.stdin,
  }
}

/** Put a running job in the store. Gives a function that ends it. */
function start(id: string, timeoutMs = TEN_MIN_MS) {
  const child = sleeper()
  children.push(child)
  const at = new Date().toISOString()
  store.upsert({
    id: jobId(id),
    command: "sleep 60",
    cwd: home,
    runnerPid: pid(child.pid),
    timeoutMs,
    spawnedAt: at,
    status: { kind: "running", pid: pid(child.pid), startedAt: at },
    logPath: logPath(sessions, SID, id),
    statusPath: statusPath(sessions, SID, id),
  })
  return async (how: { exitCode: number } | "orphaned"): Promise<void> => {
    if (how !== "orphaned") {
      const sidecar = { v: 1, id, phase: "exited", startedAt: at, endedAt: at, ...how }
      writeFileSync(statusPath(sessions, SID, id), JSON.stringify(sidecar))
    }
    child.kill("SIGKILL")
    await child.exited
  }
}

describe("the count of background jobs", () => {
  test("comes one time at the first heartbeat, and then only on a change", async () => {
    expect(await beat()).toEqual(["count:0"])
    expect(await beat()).toEqual([])
    start("J1")
    expect(await beat()).toEqual(["count:1"])
    expect(await beat()).toEqual([])
  })

  for (const exitCode of [0, 1]) {
    test(`goes down after the prompt of a job with exit code ${exitCode}`, async () => {
      const end = start("J1")
      expect(await beat()).toEqual(["count:1"])
      await end({ exitCode })
      expect(await beat()).toEqual(["inject", "count:0"])
      expect(await beat()).toEqual([])
    })
  }

  test("has each of two jobs that run at the same time", async () => {
    const endFirst = start("J1")
    const endSecond = start("J2")
    expect(await beat()).toEqual(["count:2"])
    await endFirst({ exitCode: 0 })
    expect(await beat()).toEqual(["inject", "count:1"])
    await endSecond({ exitCode: 0 })
    expect(await beat()).toEqual(["inject", "count:0"])
  })

  test("goes down after all prompts when two jobs end in one beat", async () => {
    const ends = [start("J1"), start("J2")]
    await beat()
    await Promise.all(ends.map((end) => end({ exitCode: 0 })))
    expect(await beat()).toEqual(["inject", "inject", "count:0"])
  })

  test("has a job with a limit of 1 hour, and no job with more", async () => {
    expect(MAX_WAKING_LIMIT_MS).toBe(3_600_000)
    start("J1", MAX_WAKING_LIMIT_MS)
    start("J2", MAX_WAKING_LIMIT_MS + 1)
    expect(await beat()).toEqual(["count:1"])
  })

  test("does not have a job with no limit", async () => {
    const end = start("J1", 0)
    expect(await beat()).toEqual(["count:0"])
    await end({ exitCode: 0 })
    expect(await beat()).toEqual(["inject"])
  })

  for (const [name, read] of [
    ["BackgroundStatus", bgStatus],
    ["BackgroundLogs", bgLogs],
  ] as const) {
    test(`goes down with no prompt when ${name} already gave the end`, async () => {
      const end = start("J1")
      await beat()
      await end({ exitCode: 0 })
      await read(toolCtx(name, { id: "J1" }))
      expect(await beat()).toEqual(["count:0"])
    })
  }

  test("is correct at the first heartbeat of a resumed session", async () => {
    const end = start("J1")
    await end("orphaned")
    expect(await beat()).toEqual(["inject", "count:0"])
  })

  test("follows the real tools: start, then stop with no prompt", async () => {
    const run = (timeout: string) =>
      bgRun(toolCtx("BackgroundRun", { command: "sleep 60", timeout }))
    await run("10m")
    await run("2h")
    expect(await beat()).toEqual(["count:1"])
    await bgStop(toolCtx("BackgroundStop", {}))
    expect(await beat()).toEqual(["count:0"])
  }, 20_000)

  test("gives no event when the plugin is off, and waits for a bus", async () => {
    start("J1")
    const env = { ...base().env, MINIMAL_AGENT_DISABLE_BGJOBS: "1" }
    expect(await beat({ env })).toEqual([])
    expect(await beat({ emit: undefined })).toEqual([])
    expect(await beat()).toEqual(["count:1"])
  })
})
