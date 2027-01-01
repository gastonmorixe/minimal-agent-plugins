/**
 * The marker of a finished worker that saves a login: who writes it, what the
 * lead does with it at its end, and the limit.
 *
 * @module sub-agents/lib/login-save.test
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { withCredentialRefreshLock } from "../../node_modules/@minimal-agent/core/src/auth/credential-refresh-lock.ts"
import onAgentWillStop from "../handlers/on_agent_will_stop.ts"

import type { HookHandlerContext } from "./host-types.ts"
import { LEAD_GONE_EXIT_CODE, startLeadWatch } from "./lead-watch.ts"
import {
  isSavingLogin,
  LOGIN_SAVE_LIMIT_MS,
  loginSavePath,
  loginSavePid,
  resetLoginSave,
  startLoginSave,
} from "./login-save.ts"
import { resolveSessionsDir } from "./runtime.ts"
import { ENV_RESULT_PATH, realProbeDeps, realSpawnDeps } from "./spawn.ts"
import { SubagentStore } from "./store.ts"
import { FINISHED_EXIT_WAIT_MS } from "./supervisor-shell.ts"
import { type SubagentRecord, sessionId, subagentId } from "./types.ts"

const LEAD = "ba0ad20f-1111-4111-8111-111111111111"
const SID = "9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978"
const DONE: SubagentRecord["status"] = {
  kind: "done",
  endedAt: "2026-05-30T12:01:00.000Z",
  result: { short: "ok", tokens: 1, tools: 1 },
}

let home: string
let sessions: string
const probe = realProbeDeps()
const pids: number[] = []

beforeEach(() => {
  // A different test file in this process can have started a save (ReportResult).
  resetLoginSave()
  home = mkdtempSync(join(tmpdir(), "subagents-login-save-"))
  sessions = resolveSessionsDir({ MINIMAL_AGENT_HOME: home })
  new SubagentStore(sessionId(LEAD), { dir: sessions }).upsert(record({ status: DONE }))
})
afterEach(() => {
  resetLoginSave()
  for (const pid of pids.splice(0)) if (probe.pidAlive(pid)) process.kill(pid, "SIGKILL")
  rmSync(home, { recursive: true, force: true })
})

function record(over: Partial<SubagentRecord>): SubagentRecord {
  return {
    id: subagentId("A1"),
    sid: sessionId(SID),
    label: "worker",
    type: "worker",
    model: "",
    task: "t",
    isolation: "fresh",
    workspace: "inherit-cwd",
    spawnedAt: "2026-05-30T12:00:00.000Z",
    status: DONE,
    depth: 1,
    leadSid: sessionId(LEAD),
    ...over,
  }
}

const workerEnv = () => ({ [ENV_RESULT_PATH]: join(sessions, `${SID}.result.json`) })
const marked = (): boolean => existsSync(loginSavePath(sessions, SID))

describe("the marker in the worker", () => {
  it("is there only while a refresh runs", () => {
    let active = false
    startLoginSave(workerEnv(), { refreshActive: () => active })
    expect(marked()).toBe(false)
    active = true
    startLoginSave(workerEnv())
    expect(loginSavePid(sessions, SID)).toBe(process.pid)
    expect(isSavingLogin()).toBe(true)
    active = false
    startLoginSave(workerEnv())
    expect(marked()).toBe(false)
    expect(isSavingLogin()).toBe(false)
  })

  it("follows the refresh with no more calls", async () => {
    let active = true
    startLoginSave(workerEnv(), { refreshActive: () => active })
    expect(marked()).toBe(true)
    active = false
    const end = Date.now() + 2_000
    while (marked() && Date.now() < end) await Bun.sleep(10)
    expect(marked()).toBe(false)
  })

  it("by default, reads the refresh state of core", async () => {
    const { promise, resolve } = Promise.withResolvers<void>()
    const refresh = withCredentialRefreshLock(join(home, "auth.jsonc"), "p", "p-1", () => promise)
    const end = Date.now() + 2_000
    startLoginSave(workerEnv())
    while (!isSavingLogin() && Date.now() < end) await Bun.sleep(5)
    expect(isSavingLogin()).toBe(true)
    resolve()
    await refresh
    expect(isSavingLogin()).toBe(false)
  })

  it("never writes through a link", () => {
    const target = join(home, "target")
    writeFileSync(target, "text of the user")
    symlinkSync(target, `${loginSavePath(sessions, SID)}.tmp`)
    startLoginSave(workerEnv(), { refreshActive: () => true })
    expect(readFileSync(target, "utf-8")).toBe("text of the user")
    expect(loginSavePid(sessions, SID)).toBe(process.pid)
  })

  it("does nothing in a lead", () => {
    startLoginSave({}, { refreshActive: () => true })
    expect(isSavingLogin()).toBe(false)
  })
})

describe("the lead watch of a worker with no lead", () => {
  /** A watch whose lead is gone. */
  function watch() {
    const exits: number[] = []
    const w = startLeadWatch(500, 60_000, {
      isAlive: () => false,
      ppid: () => 1,
      exit: (c) => exits.push(c),
      stay: isSavingLogin,
    })
    return { exits, tick: w.tick, [Symbol.dispose]: w.stop }
  }

  it("ends a worker that still works, also during a refresh", () => {
    using w = watch()
    w.tick()
    expect(w.exits).toEqual([LEAD_GONE_EXIT_CODE])
  })

  it("ends a finished worker after its save", () => {
    let active = true
    startLoginSave(workerEnv(), { refreshActive: () => active })
    using w = watch()
    w.tick()
    expect(w.exits).toEqual([])
    active = false
    w.tick()
    expect(w.exits).toEqual([LEAD_GONE_EXIT_CODE])
  })

  it("ends a finished worker at the limit, when the refresh never ends", () => {
    let now = 1_000
    startLoginSave(workerEnv(), { refreshActive: () => true, now: () => now })
    using w = watch()
    now += LOGIN_SAVE_LIMIT_MS - 1
    w.tick()
    expect(w.exits).toEqual([])
    now += 1
    w.tick()
    expect(w.exits).toEqual([LEAD_GONE_EXIT_CODE])
    expect(LOGIN_SAVE_LIMIT_MS).toBeLessThan(FINISHED_EXIT_WAIT_MS)
  })
})

describe("the end of the lead, with a real worker process", () => {
  /** End the lead while `child` is the process of A1. True when A1 was killed. */
  async function killedAtLeadEnd(
    marker: ((pid: number) => object) | undefined,
    status: (pid: number) => SubagentRecord["status"] = () => DONE,
  ): Promise<boolean> {
    // The launcher of the lead, so the lead knows this process with no `ps`.
    const pid = realSpawnDeps().launch(["sleep", "30"], {
      cwd: home,
      env: {},
      logPath: join(sessions, "worker.log"),
    })
    pids.push(pid)
    const store = new SubagentStore(sessionId(LEAD), { dir: sessions })
    store.upsert(record({ status: status(pid), lastPid: pid }))
    if (marker) writeFileSync(loginSavePath(sessions, SID), JSON.stringify(marker(pid)))
    onAgentWillStop(undefined, {
      env: { MINIMAL_AGENT_HOME: home, MINIMAL_AGENT_SUBAGENT_NO_PRESENCE: "1" },
      agent: { sessionId: LEAD, pid: process.pid, model: "m", version: "0" },
    } as unknown as HookHandlerContext)
    const end = Date.now() + 300
    while (probe.pidAlive(pid) && Date.now() < end) await Bun.sleep(5)
    return !probe.pidAlive(pid)
  }
  const later = (): number => Date.now() + 20_000

  it("a finished worker with a marker lives", async () => {
    expect(await killedAtLeadEnd((pid) => ({ pid, until: later() }))).toBe(false)
  })

  it("a finished worker with no marker is killed", async () => {
    expect(await killedAtLeadEnd(undefined)).toBe(true)
  })

  const running = (pid: number): SubagentRecord["status"] => ({
    kind: "running",
    pid,
    startedAt: "2026-05-30T12:00:00.000Z",
    progress: { tools: 0, tokens: 0 },
  })

  it("a running worker is killed", async () => {
    expect(await killedAtLeadEnd(undefined, running)).toBe(true)
    expect(await killedAtLeadEnd((pid) => ({ pid: pid + 1, until: later() }), running)).toBe(true)
  })

  it("a worker lives when its work ended and the lead did not see that yet", async () => {
    expect(await killedAtLeadEnd((pid) => ({ pid, until: later() }), running)).toBe(false)
  })

  it("the marker of a different process does not help", async () => {
    expect(await killedAtLeadEnd((pid) => ({ pid: pid + 1, until: later() }))).toBe(true)
  })

  it("a marker after its end time does not help", async () => {
    expect(await killedAtLeadEnd((pid) => ({ pid, until: Date.now() - 1 }))).toBe(true)
  })

  it("a marker with bad content does not help", async () => {
    expect(await killedAtLeadEnd(() => [])).toBe(true)
  })
})
