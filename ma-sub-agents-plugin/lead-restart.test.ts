/**
 * A finished worker of a lead process that ended, seen by the next process of
 * the same lead session: that process did not start the worker.
 *
 * @module sub-agents/lead-restart.test
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"

import onLeadWillStop from "./handlers/on_agent_will_stop.ts"
import stopHandler from "./handlers/stop_agent.ts"
import { supervisorDepsFromCtx } from "./lib/handler-deps.ts"
import type { HookHandlerContext, LiveAreaHandlerContext, TUIContext } from "./lib/host-types.ts"
import { loginSavePath } from "./lib/login-save.ts"
import { resolveSessionsDir } from "./lib/runtime.ts"
import { SubagentStore } from "./lib/store.ts"
import { runSupervisor } from "./lib/supervisor-shell.ts"
import { type SubagentRecord, sessionId, subagentId } from "./lib/types.ts"

const LEAD = "ba0ad20f-1111-4111-8111-111111111111"
const SID = "9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978"
const OTHER_SID = "00000000-0000-4000-8000-000000000000"
const AT = "2026-05-30T12:00:00.000Z"
const RESULT = { short: "ok", tokens: 1, tools: 1 }

/** `ps` is setuid on macOS, so it possibly cannot start in a sandbox. */
const HAVE_PS = ((): boolean => {
  try {
    return Bun.spawnSync(["ps", "-o", "command=", "-p", String(process.pid)]).exitCode === 0
  } catch {
    return false
  }
})()

let home: string
let sessions: string
let store: SubagentStore
const children: Bun.Subprocess[] = []

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "subagents-lead-restart-"))
  sessions = resolveSessionsDir({ MINIMAL_AGENT_HOME: home })
  store = new SubagentStore(sessionId(LEAD), { dir: sessions })
})
afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL")
  rmSync(home, { recursive: true, force: true })
})

/** A process that the plugin did not start, with a worker sid in its argv. */
function oldProcess(sid: string): Bun.Subprocess {
  const c = Bun.spawn(["/bin/sh", "-c", "while :; do sleep 0.1; done", "--session-id", sid], {
    stdio: ["ignore", "ignore", "ignore"],
  })
  children.push(c)
  return c
}

const live = (c: Bun.Subprocess): boolean => c.exitCode === null && c.signalCode === null

function save(over: Pick<SubagentRecord, "status"> & Partial<SubagentRecord>): void {
  store.upsert({
    id: subagentId("A1"),
    sid: sessionId(SID),
    label: "worker",
    type: "worker",
    model: "",
    task: "t",
    isolation: "fresh",
    workspace: "inherit-cwd",
    spawnedAt: AT,
    depth: 1,
    leadSid: sessionId(LEAD),
    ...over,
  })
}

function mark(pid: number): void {
  writeFileSync(loginSavePath(sessions, SID), JSON.stringify({ pid, until: Date.now() + 20_000 }))
}

function ctx(): object {
  return {
    trigger: { type: "tool", input: { id: "A1" } },
    packageDir: import.meta.dir,
    cwd: home,
    env: { MINIMAL_AGENT_HOME: home, MINIMAL_AGENT_SUBAGENT_NO_PRESENCE: "1" },
    agent: { sessionId: LEAD, pid: process.pid, model: "test", version: "0" },
    abort: new AbortController().signal,
    stderr: process.stderr,
    log: console,
    tick: 1,
  }
}

describe("the first tick of a lead that started again", () => {
  /** A1 reported, and its record is still `running`, because the old lead died. */
  function tick(pid: number): void {
    const progress = { tools: 0, tokens: 0 }
    save({ status: { kind: "running", pid, startedAt: AT, progress }, lastPid: pid })
    writeFileSync(join(sessions, `${SID}.result.json`), JSON.stringify(RESULT))
    const deps = supervisorDepsFromCtx(ctx() as LiveAreaHandlerContext)
    if (!deps) throw new Error("no supervisor deps")
    runSupervisor(deps)
    expect(store.get("A1")?.status.kind).toBe("done")
  }

  it("does not kill a worker that can still save a login", async () => {
    const c = oldProcess(SID)
    tick(c.pid)
    await Bun.sleep(400)
    expect(live(c)).toBe(true)
  })

  it("does not kill a different process that got the pid", async () => {
    const c = oldProcess(OTHER_SID)
    tick(c.pid)
    await Bun.sleep(400)
    expect(live(c)).toBe(true)
  })

  it.skipIf(!HAVE_PS)("kills the worker at the limit", async () => {
    const c = oldProcess(SID)
    save({ status: { kind: "done", endedAt: AT, result: RESULT } })
    const deps = supervisorDepsFromCtx(ctx() as LiveAreaHandlerContext)
    deps?.stopAfterFlush?.(c.pid, 100, subagentId("A1"))
    await c.exited
    expect(c.signalCode).toBe("SIGKILL")
  })
})

describe("a lead that ends before it saw the end of a worker", () => {
  it("keeps the worker and its result for the next lead", async () => {
    const c = oldProcess(SID)
    const progress = { tools: 0, tokens: 0 }
    save({ status: { kind: "running", pid: c.pid, startedAt: AT, progress }, lastPid: c.pid })
    writeFileSync(join(sessions, `${SID}.result.json`), JSON.stringify(RESULT))
    mark(c.pid)
    onLeadWillStop(undefined, ctx() as HookHandlerContext)
    await Bun.sleep(300)
    expect(live(c)).toBe(true)
    expect(store.get("A1")?.status.kind).toBe("running")

    const deps = supervisorDepsFromCtx(ctx() as LiveAreaHandlerContext)
    if (!deps) throw new Error("no supervisor deps")
    runSupervisor(deps)
    expect(store.get("A1")?.status).toMatchObject({ kind: "done", result: { short: "ok" } })
    await Bun.sleep(300)
    expect(live(c)).toBe(true)
  })
})

describe("a pid from an earlier lead process", () => {
  const running = (pid: number): SubagentRecord["status"] => ({
    kind: "running",
    pid,
    startedAt: AT,
    progress: { tools: 0, tokens: 0 },
  })
  const done: SubagentRecord["status"] = { kind: "done", endedAt: AT, result: RESULT }
  const quit = (): void => onLeadWillStop(undefined, ctx() as HookHandlerContext)

  it("is not killed at the second lead end when a different process has it", async () => {
    const c = oldProcess(OTHER_SID)
    save({ status: running(c.pid), lastPid: c.pid })
    writeFileSync(join(sessions, `${SID}.result.json`), JSON.stringify(RESULT))
    mark(c.pid)
    quit()
    expect(store.get("A1")?.status.kind).toBe("running")
    rmSync(loginSavePath(sessions, SID))
    const deps = supervisorDepsFromCtx(ctx() as LiveAreaHandlerContext)
    if (!deps) throw new Error("no supervisor deps")
    runSupervisor(deps)
    expect(store.get("A1")?.status.kind).toBe("done")
    quit()
    await Bun.sleep(300)
    expect(live(c)).toBe(true)
  })

  const users: [string, (pid: number) => unknown][] = [
    ["the lead end", quit],
    ["StopAgent", () => stopHandler(ctx() as TUIContext)],
    [
      "a limit",
      (pid) => supervisorDepsFromCtx(ctx() as LiveAreaHandlerContext)?.kill(pid, subagentId("A1")),
    ],
    [
      "the SIGTERM at a limit",
      (pid) =>
        supervisorDepsFromCtx(ctx() as LiveAreaHandlerContext)?.terminate?.(pid, subagentId("A1")),
    ],
  ]
  for (const [name, use] of users) {
    it(`${name}: a different process lives`, async () => {
      for (const status of [running, () => done]) {
        const c = oldProcess(OTHER_SID)
        save({ status: status(c.pid), lastPid: c.pid })
        await use(c.pid)
        await Bun.sleep(150)
        expect(live(c)).toBe(true)
      }
    })

    it.skipIf(!HAVE_PS)(`${name}: the worker ends`, async () => {
      const c = oldProcess(SID)
      save({ status: done, lastPid: c.pid })
      await use(c.pid)
      await Promise.race([c.exited, Bun.sleep(1_000)])
      expect(live(c)).toBe(false)
    })
  }

  it("StopAgent says when it cannot identify the process", async () => {
    const c = oldProcess(SID)
    save({ status: running(c.pid), lastPid: c.pid })
    const spawn = spyOn(Bun, "spawnSync").mockImplementation(() => {
      throw new Error("no ps")
    })
    try {
      expect(await stopHandler(ctx() as TUIContext)).toMatchObject({
        is_error: true,
        content: expect.stringContaining("was not killed"),
      })
      expect(store.get("A1")).toMatchObject({ status: { kind: "stopped" }, lastPid: c.pid })
      // The end of the lead cannot identify it either.
      quit()
      expect(store.get("A1")?.lastPid).toBe(c.pid)
    } finally {
      spawn.mockRestore()
    }
    expect(live(c)).toBe(true)
  })

  it.skipIf(!HAVE_PS)("StopAgent ends a process that it could not identify before", async () => {
    const c = oldProcess(SID)
    save({ status: running(c.pid), lastPid: c.pid })
    const spawn = spyOn(Bun, "spawnSync").mockImplementation(() => {
      throw new Error("no ps")
    })
    try {
      await stopHandler(ctx() as TUIContext)
    } finally {
      spawn.mockRestore()
    }
    expect(await stopHandler(ctx() as TUIContext)).not.toHaveProperty("is_error", true)
    await Promise.race([c.exited, Bun.sleep(1_000)])
    expect(c.signalCode).toBe("SIGKILL")
    expect(store.get("A1")?.lastPid).toBeUndefined()
  })
})

describe("StopAgent for a worker that saves a login after the end of its lead", () => {
  // The end of the lead cleared `lastPid`.
  beforeEach(() => save({ status: { kind: "done", endedAt: AT, result: RESULT } }))
  const stop = () => stopHandler(ctx() as TUIContext)

  it.skipIf(!HAVE_PS)("ends the process", async () => {
    const c = oldProcess(SID)
    mark(c.pid)
    expect(await stop()).not.toHaveProperty("is_error", true)
    await Promise.race([c.exited, Bun.sleep(500)])
    expect(c.signalCode).toBe("SIGKILL")
    expect(store.get("A1")?.status.kind).toBe("done")
  })

  it("does not kill a different process that got the pid", async () => {
    const c = oldProcess(OTHER_SID)
    mark(c.pid)
    await stop()
    expect(live(c)).toBe(true)
  })

  it("gives an error when it cannot identify the process", async () => {
    const c = oldProcess(SID)
    mark(c.pid)
    // With no `ps`, the command line is not known.
    const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
      throw new Error("no ps")
    })
    try {
      expect(await stop()).toMatchObject({
        is_error: true,
        content: expect.stringContaining("still saves a login"),
      })
    } finally {
      spawn.mockRestore()
    }
    expect(live(c)).toBe(true)
  })

  it("ignores a marker with a pid that is not a process", async () => {
    for (const pid of [0, -1, 1.5]) {
      mark(pid)
      expect(await stop()).not.toHaveProperty("is_error", true)
    }
  })
})
