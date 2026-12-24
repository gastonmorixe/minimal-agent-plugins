/**
 * Tests of the guards around a stop of the helper: active calls of this
 * process, leases of other sessions, the recovery, a reused pid, and the spawn lock file.
 * All signals go to fakes. No helper runs.
 *
 * @module lib/daemon-guards.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { devNull, tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { acquireLease } from "@minimal-agent/core/plugin-api/utils/daemon-lease"

import {
  dispose,
  type HandlerDeps,
  recoverWithDeps,
  resetConsecutiveTimeouts,
  runWithDeps,
  spawnDaemon,
} from "../handlers/computer.ts"

import {
  ABSENT,
  type EnsureDeps,
  ensureDaemon,
  HELPER_PROTOCOL,
  HELPER_VERSION,
  HelperTimeoutError,
  REQUEST_TIMEOUT_MS,
  TIMEOUT,
} from "./client.ts"
import { daemonLockPathFor } from "./paths.ts"
import { tryAcquireLock } from "./spawn-lock.ts"
import { lockHolder, stopScopedDaemon } from "./stop-daemon.ts"
import type { ToolRecoveryContext, ToolRecoveryResult, TUIContext, TUIResult } from "./types.ts"

let dir = ""
let sock = ""
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cu-guards-"))
  sock = join(dir, "cud.sock")
  dispose()
  resetConsecutiveTimeouts()
})
afterEach(() => {
  dispose()
  resetConsecutiveTimeouts()
  rmSync(dir, { recursive: true, force: true })
})

function makeCtx(input: Record<string, unknown> = { action: "apps" }): TUIContext {
  return {
    trigger: { type: "tool", name: "Computer", input },
    packageDir: "/pkg",
    cwd: "/work",
  } as unknown as TUIContext
}

function deps(more: Partial<HandlerDeps> = {}): HandlerDeps {
  return {
    env: { CUD_DIR: dir },
    extract: () => ({ ok: true, path: "/bin/helper" }),
    ensure: async () => ({ ok: true }),
    socketFetch: async () => ({ status: 200, body: { apps: [] } }),
    lease: false,
    ...more,
  }
}

/** Start a call that waits in its request until `end` runs. */
async function openCall(ctx = makeCtx()): Promise<{ end: (e?: Error) => Promise<TUIResult> }> {
  const gate = Promise.withResolvers<void>()
  const sent = Promise.withResolvers<void>()
  const call = runWithDeps(
    ctx,
    deps({
      socketFetch: async () => {
        sent.resolve()
        await gate.promise
        return { status: 200, body: { apps: [] } }
      },
    }),
  )
  await sent.promise
  return {
    end: async (e) => {
      if (e) gate.reject(e)
      else gate.resolve()
      return await call
    },
  }
}

/** What the default boot sweep guard of a new call gives. */
async function bootSweepAllowed(): Promise<boolean | undefined> {
  let allowed: boolean | undefined
  await runWithDeps(
    makeCtx(),
    deps({
      ensure: async (d) => {
        allowed = d.canBootSweep?.()
        return { ok: true }
      },
    }),
  )
  return allowed
}

describe("F3: the boot sweep and the other calls of this process", () => {
  test("the boot sweep is refused while another call has a request open", async () => {
    acquireLease(sock, { pid: process.pid, startTime: null })
    expect(await bootSweepAllowed()).toBe(true)
    const a = await openCall()
    const b = await openCall()
    expect(await bootSweepAllowed()).toBe(false)
    await a.end()
    expect(await bootSweepAllowed()).toBe(false)
    await b.end(new Error("request failed"))
    expect(await bootSweepAllowed()).toBe(true)
  })
})

describe("R2: the recovery and the other calls of this process", () => {
  const HELPER = 7777

  /** A helper that answers no ping until a new one starts. All signals go to a fake. */
  function stuckHelper(onWait: () => Promise<void> = async () => {}, diesOn = "SIGTERM") {
    const signals: string[] = []
    let alive = true
    let spawned = false
    const recover = (ctx: TUIContext, infraError = "helper_timeout"): Promise<ToolRecoveryResult> =>
      recoverWithDeps(
        {
          trigger: ctx.trigger,
          infraError,
          packageDir: "/pkg",
        } as unknown as ToolRecoveryContext,
        {
          env: { CUD_DIR: dir },
          extract: () => ({ ok: true, path: "/bin/helper" }),
          probe: async () =>
            spawned
              ? {
                  kind: "answer",
                  info: { protocol: HELPER_PROTOCOL, helperVersion: HELPER_VERSION, pid: 8888 },
                }
              : TIMEOUT,
          readDaemonPid: () => HELPER,
          kill: (pid, signal) => {
            signals.push(`${signal} ${pid}`)
            if (signal === diesOn) alive = false
          },
          isPidAlive: () => alive,
          spawnDaemon: () => {
            spawned = true
          },
          wait: onWait,
          stopTimeoutMs: 200,
          killTimeoutMs: 100,
          lease: false,
        },
      )
    return { recover, signals, spawned: () => spawned }
  }

  const timedOut = (): Error => new HelperTimeoutError("apps", REQUEST_TIMEOUT_MS)

  function text(r: TUIResult): string {
    return r.kind === "tool_result" ? r.content : ""
  }

  test("a busy call does not stop the helper while another call is open", async () => {
    const w = stuckHelper()
    const click = makeCtx({ action: "mouse", op: "click", x: 10, y: 10 })
    const a = await openCall(click)
    const ctx = makeCtx()
    const busy = await runWithDeps(
      ctx,
      deps({ ensure: async () => ({ ok: false, header: "helper busy", error: "busy" }) }),
    )
    expect(busy).toMatchObject({ is_error: true, infraError: "helper_timeout" })

    const refused = await w.recover(ctx)
    expect(w.signals).toEqual([])
    expect(w.spawned()).toBe(false)
    expect(refused.recovered).toBe(false)
    expect(refused.detail).toContain("busy with another call of this session")
    expect(text(busy)).toContain("busy with another call of this session")
    expect(text(busy)).toContain("Wait for that call to end")

    await a.end()
    expect(await w.recover(ctx)).toMatchObject({ recovered: true })
    expect(w.signals).toEqual([`SIGTERM ${HELPER}`])
  })

  test("two calls that time out together do not block each other for ever", async () => {
    const w = stuckHelper()
    const [ctxA, ctxB] = [makeCtx(), makeCtx()]
    const a = await openCall(ctxA)
    const b = await openCall(ctxB)

    const resultA = await a.end(timedOut())
    expect(resultA).toMatchObject({ infraError: "helper_timeout" })
    expect(text(resultA)).toContain("busy with another call of this session")
    expect(await w.recover(ctxA)).toMatchObject({ recovered: false })
    expect(w.signals).toEqual([])

    const resultB = await b.end(timedOut())
    expect(resultB).toMatchObject({ infraError: "helper_timeout" })
    expect(text(resultB)).not.toContain("another call")
    expect(await w.recover(ctxB)).toMatchObject({ recovered: true })
    expect(w.signals).toEqual([`SIGTERM ${HELPER}`])
  })

  test("the call that recovers does not count itself while its handler still runs", async () => {
    const w = stuckHelper()
    const ctx = makeCtx()
    // Core made the timeout result, and the handler did not end.
    const a = await openCall(ctx)
    expect(await w.recover(ctx, "timeout")).toMatchObject({ recovered: true })
    expect(w.signals).toEqual([`SIGTERM ${HELPER}`])
    await a.end()
  })

  test("a call that starts after SIGTERM stops the SIGKILL", async () => {
    let late: Awaited<ReturnType<typeof openCall>> | undefined
    const w = stuckHelper(async () => {
      late ??= await openCall()
    }, "SIGKILL")
    const ctx = makeCtx()
    expect(await w.recover(ctx)).toMatchObject({ recovered: false })
    expect(w.signals).toEqual([`SIGTERM ${HELPER}`])
    await late?.end()
    expect(await stuckHelper(undefined, "SIGKILL").recover(ctx)).toMatchObject({ recovered: true })
  })
})

describe("F4: no SIGKILL for an old helper that another live session uses", () => {
  /** An old helper that exits only after SIGKILL. */
  function stuckOldHelper(more: Partial<EnsureDeps>) {
    const signals: string[] = []
    let alive = true
    let spawned = false
    const d: EnsureDeps = {
      sock,
      socketExists: () => true,
      probe: async () => ({
        kind: "answer",
        info: spawned
          ? { protocol: HELPER_PROTOCOL, helperVersion: HELPER_VERSION, pid: 7002 }
          : { protocol: 1, pid: 7001 },
      }),
      diskGood: () => true,
      kill: (_pid, signal) => {
        signals.push(signal)
        if (signal === "SIGKILL") alive = false
      },
      isPidAlive: () => alive,
      spawn: () => {
        spawned = true
      },
      wait: async () => {},
      stopTimeoutMs: 200,
      killTimeoutMs: 100,
      selfPid: 1000,
      ...more,
    }
    return { d, signals, spawned: () => spawned }
  }

  test("with a live lease: SIGTERM only, and the error names the pids and the fix", async () => {
    const w = stuckOldHelper({ otherLivePids: () => [4242] })
    const r = await ensureDaemon(w.d)
    expect(w.signals).toEqual(["SIGTERM"])
    expect(w.spawned()).toBe(false)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.header).toBe("old helper")
    expect(r.error).toContain("pid 7001")
    expect(r.error).toContain("pid 4242")
    expect(r.error).toContain("Close the other session, or end its process (pid 4242)")
    // A user of the compiled CLI has no `cud`.
    const cud = r.error.split(". ").filter((s) => s.includes("cud "))
    expect(cud).toEqual(["In a source checkout, you can also run `cud restart`."])
  })

  test("with no other live lease: SIGKILL stays", async () => {
    const w = stuckOldHelper({ otherLivePids: () => [] })
    expect(await ensureDaemon(w.d)).toEqual({ ok: true })
    expect(w.signals).toEqual(["SIGTERM", "SIGKILL"])
  })

  test("the handler gives the live leases of the other processes", async () => {
    acquireLease(sock, { pid: process.pid, startTime: null })
    acquireLease(sock, { pid: 1, startTime: null })
    let pids: readonly number[] | undefined
    await runWithDeps(
      makeCtx(),
      deps({
        ensure: async (d) => {
          pids = d.otherLivePids?.()
          return { ok: true }
        },
      }),
    )
    expect(pids).toEqual([1])
  })
})

describe("F6: a spawn lock file that cannot be made", () => {
  let locked = ""
  beforeEach(() => {
    locked = join(dir, "read-only")
    mkdirSync(locked)
    chmodSync(locked, 0o555)
  })
  afterEach(() => chmodSync(locked, 0o755))

  function expectClear(text: string, lockPath: string): void {
    expect(text).toContain(lockPath)
    expect(text).toContain("EACCES")
    expect(text).toContain(`can write to the folder ${dirname(lockPath)}`)
  }

  test("tryAcquireLock gives the path, the code and what to do", () => {
    const lockPath = join(locked, "cud.sock.spawn.lock")
    let error: unknown
    try {
      tryAcquireLock(lockPath)
    } catch (e) {
      error = e
    }
    expectClear(String(error), lockPath)
  })

  test("ensureDaemon gives an error result and starts no helper", async () => {
    const lockPath = join(locked, "cud.sock.spawn.lock")
    let spawns = 0
    const r = await ensureDaemon({
      sock,
      lockPath,
      probe: async () => ABSENT,
      spawn: () => {
        spawns++
      },
    }).catch((e: unknown) => ({ ok: false as const, header: "thrown", error: String(e) }))
    expect(spawns).toBe(0)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.header).toBe("spawn lock")
    expectClear(r.error, lockPath)
  })
})

describe("cud stop: the process that the lock names", () => {
  const WRITTEN = 1_760_000_000_000
  beforeEach(() => {
    writeFileSync(daemonLockPathFor(sock), JSON.stringify({ pid: 4321, startTime: WRITTEN }))
  })

  function world(startedAt: number, alive = true) {
    const stopped: number[] = []
    return {
      stopped,
      deps: {
        pingPid: async () => undefined,
        readStartTime: () => startedAt,
        isPidAlive: () => alive,
        stop: async (pid: number) => {
          stopped.push(pid)
          return { stopped: true as const }
        },
      },
    }
  }

  test("a live pid that started after the lock write gets no signal and a clear text", async () => {
    const w = world(WRITTEN + 60_000)
    const r = await stopScopedDaemon(sock, w.deps)
    expect(w.stopped).toEqual([])
    expect(r.detail).not.toContain("not running")
    expect(r.detail).toContain("no signal was sent")
    expect(r.detail).toContain("pid 4321")
    expect(r.detail).toContain(daemonLockPathFor(sock))
    expect(r.kind).toBe("refused")
    expect(lockHolder(sock, w.deps)).toEqual({ kind: "refused", pid: 4321 })
  })

  test("a helper that started slowly is stopped", async () => {
    const w = world(WRITTEN - 5_000)
    expect(await stopScopedDaemon(sock, w.deps)).toEqual({
      kind: "stopped",
      detail: "stopped (pid 4321)",
    })
    expect(w.stopped).toEqual([4321])
  })

  test("a dead pid gives: not running", async () => {
    const w = world(WRITTEN + 60_000, false)
    expect(await stopScopedDaemon(sock, w.deps)).toEqual({
      kind: "not-running",
      detail: "not running",
    })
  })
})

describe("spawnDaemon", () => {
  test("closes the log file when spawn throws", () => {
    /** The lowest free fd: `open` always gives this one. */
    const nextFd = (): number => {
      const fd = openSync(devNull, "r")
      closeSync(fd)
      return fd
    }
    const log = join(dir, "d.log")
    const before = nextFd()
    expect(() => spawnDaemon("bad\0name", { CUD_DIR: dir, CUD_LOG: log })).toThrow()
    expect(existsSync(log)).toBe(true)
    expect(nextFd()).toBe(before)
  })
})

describe("tests-preload.ts", () => {
  test("clears the helper settings, and a second load keeps the same folder", async () => {
    const script = `
      await import("./tests-preload.ts")
      const first = process.env.CUD_DIR
      await import("./tests-preload.ts?second")
      const { CUD_DIR, CUD_SOCK, MA_CU_TEST_ROOT, CUD_HELPER, CUD_DISABLED_FLAG } = process.env
      console.log(JSON.stringify({ first, CUD_DIR, CUD_SOCK, MA_CU_TEST_ROOT, CUD_HELPER, CUD_DISABLED_FLAG }))
    `
    const child = Bun.spawn([process.execPath, "-e", script], {
      cwd: join(import.meta.dir, ".."),
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        TMPDIR: dir,
        CUD_HELPER: "/x/helper",
        CUD_DISABLED_FLAG: "/x/disabled",
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const out = await new Response(child.stdout).text()
    expect(await child.exited, await new Response(child.stderr).text()).toBe(0)
    const seen = JSON.parse(out) as Record<string, string>
    expect(seen.CUD_HELPER).toBeUndefined()
    expect(seen.CUD_DISABLED_FLAG).toBeUndefined()
    expect(basename(seen.first ?? "")).toStartWith("cu-test-home-")
    expect(seen.CUD_DIR).toBe(seen.first ?? "")
    expect(seen.MA_CU_TEST_ROOT).toBe(seen.first ?? "")
    expect(seen.CUD_SOCK).toBe(join(seen.first ?? "", "cud.sock"))
    expect(readdirSync(dir).filter((f) => f.startsWith("cu-test-home-"))).toEqual([])
  })
})
