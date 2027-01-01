/**
 * The wait for the old process of a worker before a continue, with real
 * processes (review C2).
 *
 * @module sub-agents/lib/old-process.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import { waitForOldProcess } from "./old-process.ts"

const SID = "9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978"
const children: Bun.Subprocess[] = []

afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL")
})

const FOREVER = "while :; do sleep 0.1; done"
const COMMAND = `ma --session-id ${SID} --prompt x`

/** `ps` is setuid on macOS, so it possibly cannot start in a sandbox. */
function havePs(): boolean {
  try {
    return Bun.spawnSync(["ps", "-o", "command=", "-p", String(process.pid)]).exitCode === 0
  } catch {
    return false
  }
}

/** A process with the worker sid in its argv, as each real worker has. */
function worker(script: string): Bun.Subprocess {
  const c = Bun.spawn(["/bin/sh", "-c", script, "--session-id", SID], {
    stdio: ["ignore", "ignore", "ignore"],
  })
  children.push(c)
  return c
}

const live = (c: Bun.Subprocess): boolean => c.exitCode === null && c.signalCode === null

describe("waitForOldProcess", () => {
  it("returns after the process ended by itself, with no kill", async () => {
    const c = worker("sleep 0.3; :")
    expect(await waitForOldProcess(c.pid, SID, { commandOf: () => COMMAND })).toBe("ended")
    expect(await c.exited).toBe(0)
    expect(c.signalCode).toBeNull()
  })

  it("kills the process at the limit", async () => {
    const c = worker(FOREVER)
    const wait = waitForOldProcess(c.pid, SID, { limitMs: 100, commandOf: () => COMMAND })
    expect(await wait).toBe("ended")
    await c.exited
    expect(c.signalCode).toBe("SIGKILL")
  })

  it.skipIf(!havePs())("identifies the worker by its real command line", async () => {
    const c = worker(FOREVER)
    const other = "00000000-0000-4000-8000-000000000000"
    expect(await waitForOldProcess(c.pid, other, { limitMs: 60_000 })).toBe("ended")
    expect(live(c)).toBe(true)
    expect(await waitForOldProcess(c.pid, SID, { limitMs: 100 })).toBe("ended")
    await c.exited
    expect(c.signalCode).toBe("SIGKILL")
  })

  it("does not wait for, and does not kill, a different process with the same pid", async () => {
    const c = worker(FOREVER)
    const wait = waitForOldProcess(c.pid, SID, { limitMs: 60_000, commandOf: () => "vim notes" })
    expect(await wait).toBe("ended")
    expect(live(c)).toBe(true)
  })

  it("does not kill a process that it cannot identify", async () => {
    const c = worker(FOREVER)
    const wait = waitForOldProcess(c.pid, SID, { limitMs: 100, commandOf: () => undefined })
    expect(await wait).toBe("alive")
    expect(live(c)).toBe(true)
  })

  it("stops at an abort, with no kill", async () => {
    const c = worker(FOREVER)
    const user = new AbortController()
    const wait = waitForOldProcess(c.pid, SID, { signal: user.signal, commandOf: () => COMMAND })
    user.abort()
    expect(await wait).toBe("aborted")
    expect(live(c)).toBe(true)
  })
})
