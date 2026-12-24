/**
 * Unit tests for Layer 2 self-healing, multi-session leases, spawn-lock
 * fail-closed hardening, `ctx.abort` propagation, passive `/ping` telemetry,
 * `recover()`, `dispose()`, and `bin/cud.ts` / `manifest.json` hardening.
 *
 * All daemon effects are mocked or scoped to temp dirs from `os.tmpdir()`:
 * no real daemon runs and no real process receives a signal.
 *
 * @module lib/lifecycle.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import {
  acquireLease,
  leaseDirForSocket,
  shouldBootSweep,
} from "@minimal-agent/core/plugin-api/utils/daemon-lease"

import {
  dispose,
  getConsecutiveTimeouts,
  recoverWithDeps,
  resetConsecutiveTimeouts,
  runWithDeps,
  spawnDaemon,
} from "../handlers/computer.ts"

import {
  ABSENT,
  type EnsureDeps,
  ensureDaemon,
  type FetchImpl,
  HELPER_PROTOCOL,
  HELPER_VERSION,
  HelperTimeoutError,
  isCaptureTimeoutBody,
  makeBunSocketFetch,
  parsePing,
  readDaemonLockPid,
  stopPidWithEscalation,
  TIMEOUT,
} from "./client.ts"
import { daemonLockPathFor, spawnLockPathFor } from "./paths.ts"
import {
  acquireLockWait,
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_LOCK_WAIT_MS,
  releaseLock,
  SpawnLockBusyError,
  tryAcquireLock,
} from "./spawn-lock.ts"
import type { ToolRecoveryContext, TUIContext } from "./types.ts"

let dir = ""
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cu-lifecycle-"))
  dispose()
  resetConsecutiveTimeouts()
})
afterEach(() => {
  dispose()
  resetConsecutiveTimeouts()
  rmSync(dir, { recursive: true, force: true })
})

function makeCtx(input: Record<string, unknown>, abort?: AbortSignal): TUIContext {
  return {
    trigger: { type: "tool", name: "Computer", input },
    packageDir: "/pkg",
    cwd: "/work",
    env: {},
    abort: abort ?? new AbortController().signal,
  } as unknown as TUIContext
}

function makeRecoveryCtx(infraError: string, abort?: AbortSignal): ToolRecoveryContext {
  return {
    trigger: { type: "tool", name: "Computer", input: { action: "screenshot" }, tool_use_id: "t1" },
    infraError,
    consecutiveFailures: 1,
    packageDir: "/pkg",
    cwd: "/work",
    abort: abort ?? new AbortController().signal,
    log: {
      emergency() {},
      alert() {},
      critical() {},
      error() {},
      warn() {},
      notice() {},
      info() {},
      debug() {},
    },
  }
}

describe("Item 2.1: passive /ping telemetry and HELPER_VERSION 11", () => {
  test("HELPER_VERSION is 11 and HELPER_PROTOCOL is 3", () => {
    expect(HELPER_VERSION).toBe(11)
    expect(HELPER_PROTOCOL).toBe(3)
  })

  test("parsePing reads all passive telemetry fields without triggering captures", () => {
    const body = {
      ok: true,
      protocol: 2,
      helperVersion: 4,
      pid: 4242,
      lastCaptureOkAt: 1_760_000_000_000,
      consecutiveTimeouts: 2,
      activeWorkerPid: 4300,
      socketInode: 987_654,
      leaseCount: 3,
    }
    expect(parsePing({ status: 200, body })).toEqual({
      protocol: 2,
      helperVersion: 4,
      pid: 4242,
      lastCaptureOkAt: 1_760_000_000_000,
      consecutiveTimeouts: 2,
      activeWorkerPid: 4300,
      socketInode: 987_654,
      leaseCount: 3,
    })
  })

  test("parsePing preserves null lastCaptureOkAt and activeWorkerPid", () => {
    const body = {
      ok: true,
      protocol: 2,
      helperVersion: 4,
      pid: 4242,
      lastCaptureOkAt: null,
      consecutiveTimeouts: 0,
      activeWorkerPid: null,
      socketInode: 123,
      leaseCount: 0,
    }
    expect(parsePing({ status: 200, body })).toEqual({
      protocol: 2,
      helperVersion: 4,
      pid: 4242,
      lastCaptureOkAt: null,
      consecutiveTimeouts: 0,
      activeWorkerPid: null,
      socketInode: 123,
      leaseCount: 0,
    })
  })
})

describe("Items 2.3 & 2.4: spawn-lock stale window and fail-closed behavior", () => {
  test("DEFAULT_LOCK_STALE_MS exceeds worst-case ensureFrom hold time (~30 s)", () => {
    expect(DEFAULT_LOCK_STALE_MS).toBeGreaterThanOrEqual(45_000)
    expect(DEFAULT_LOCK_WAIT_MS).toBeGreaterThan(DEFAULT_LOCK_STALE_MS)
  })

  test("acquireLockWait fails closed with SpawnLockBusyError when a live holder keeps the lock", async () => {
    const lockPath = spawnLockPathFor(join(dir, "cud.sock"))
    const release = tryAcquireLock(lockPath)
    expect(release).toBeDefined()
    try {
      const err = await acquireLockWait(lockPath, 80, 15, DEFAULT_LOCK_STALE_MS).catch(
        (e: unknown) => e,
      )
      expect(err).toBeInstanceOf(SpawnLockBusyError)
      expect((err as SpawnLockBusyError).holderPid).toBe(process.pid)
      expect(existsSync(lockPath)).toBe(true)
    } finally {
      release?.()
    }
  })

  test("ensureDaemon fails closed (no second spawn) when spawn lock stays held by a live holder", async () => {
    const sock = join(dir, "cud.sock")
    const lockPath = spawnLockPathFor(sock)
    const release = tryAcquireLock(lockPath)
    expect(release).toBeDefined()
    let spawns = 0
    try {
      const r = await ensureDaemon({
        sock,
        lockPath,
        lockTimeoutMs: 60,
        lockStaleMs: DEFAULT_LOCK_STALE_MS,
        socketExists: () => false,
        probe: async () => ABSENT,
        spawn: () => {
          spawns++
        },
      })
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.header).toBe("helper busy")
      expect(spawns).toBe(0)
    } finally {
      release?.()
    }
  })

  test("readDaemonLockPid reads JSON pid from <sock>.lock without touching <sock>.spawn.lock", () => {
    const sock = join(dir, "cud.sock")
    writeFileSync(daemonLockPathFor(sock), `${JSON.stringify({ pid: 55123, startTime: 1 })}\n`)
    expect(readDaemonLockPid(sock, () => 1)).toBe(55123)
    expect(existsSync(spawnLockPathFor(sock))).toBe(false)
  })
})

describe("Item 2.5: ctx.abort cancellation propagation", () => {
  test("makeBunSocketFetch aborts immediately when caller signal fires (not HelperTimeoutError)", async () => {
    const ctrl = new AbortController()
    const hangingFetch: FetchImpl = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason))
      })
    const sf = makeBunSocketFetch("/x.sock", hangingFetch)
    const p = sf("screenshot", {}, { timeoutMs: 30_000, signal: ctrl.signal })
    ctrl.abort(new Error("user canceled"))
    const err = await p.catch((e: unknown) => e)
    expect(err).not.toBeInstanceOf(HelperTimeoutError)
    expect((err as Error).message).toBe("user canceled")
  })

  test("ensureDaemon stops immediately on caller abort without spawning or killing", async () => {
    const ctrl = new AbortController()
    let spawns = 0
    let kills = 0
    const lockPath = spawnLockPathFor(join(dir, "cud.sock"))
    const release = tryAcquireLock(lockPath)
    try {
      const p = ensureDaemon({
        sock: join(dir, "cud.sock"),
        lockPath,
        lockTimeoutMs: 5_000,
        signal: ctrl.signal,
        socketExists: () => false,
        probe: async () => ABSENT,
        spawn: () => {
          spawns++
        },
        kill: () => {
          kills++
        },
      })
      ctrl.abort()
      const res = await p
      expect(res).toEqual({ ok: false, header: "canceled", error: "canceled" })
      expect(spawns).toBe(0)
      expect(kills).toBe(0)
    } finally {
      release?.()
    }
  })

  test("runWithDeps returns canceled without infraError on user abort, and infraError timeout on TimeoutError abort", async () => {
    const userCtrl = new AbortController()
    userCtrl.abort(new Error("user stopped"))
    const r1 = await runWithDeps(makeCtx({ action: "apps" }, userCtrl.signal), {
      env: { CUD_DIR: dir },
      socketFetch: async () => ({ status: 200, body: { ok: true } }),
      ensure: async () => ({ ok: true }),
    })
    expect(r1.kind).toBe("tool_result")
    if (r1.kind === "tool_result") {
      expect(r1.is_error).toBe(true)
      expect(r1.infraError).toBeUndefined()
    }

    const timeoutSignal = AbortSignal.timeout(1)
    await new Promise((r) => setTimeout(r, 15))
    const r2 = await runWithDeps(makeCtx({ action: "apps" }, timeoutSignal), {
      env: { CUD_DIR: dir },
      socketFetch: async () => ({ status: 200, body: { ok: true } }),
      ensure: async () => ({ ok: true }),
    })
    expect(r2.kind).toBe("tool_result")
    if (r2.kind === "tool_result") {
      expect(r2.is_error).toBe(true)
      expect(r2.infraError).toBe("timeout")
    }
  })
})

describe("Item 2.2: timeout detection, recover(), and dispose() lease lifecycle", () => {
  test("detects HTTP 200 { code: 'capture_timeout' } and sets infraError: 'capture_timeout'", async () => {
    const env = { CUD_DIR: dir }
    const sock = join(dir, "cud.sock")
    expect(isCaptureTimeoutBody({ ok: false, code: "capture_timeout", error: "timed out" })).toBe(
      true,
    )
    expect(isCaptureTimeoutBody({ ok: false, error: "other" })).toBe(false)

    const r = await runWithDeps(makeCtx({ action: "screenshot" }), {
      env,
      socketFetch: async () => ({
        status: 200,
        body: { ok: false, code: "capture_timeout", error: "screen capture timed out" },
      }),
      extract: () => ({ ok: true, path: "/bin/helper" }),
      ensure: async () => ({ ok: true }),
    })
    expect(r.kind).toBe("tool_result")
    if (r.kind === "tool_result") {
      expect(r.is_error).toBe(true)
      expect(r.infraError).toBe("capture_timeout")
    }
    expect(getConsecutiveTimeouts(sock)).toBe(1)
  })

  test("detects HelperTimeoutError, sets infraError: 'helper_timeout', and resets counter on success", async () => {
    const env = { CUD_DIR: dir }
    const sock = join(dir, "cud.sock")

    const r1 = await runWithDeps(makeCtx({ action: "screenshot" }), {
      env,
      socketFetch: async (route) => {
        throw new HelperTimeoutError(route, 30_000)
      },
      extract: () => ({ ok: true, path: "/bin/helper" }),
      ensure: async () => ({ ok: true }),
    })
    expect(r1.kind).toBe("tool_result")
    if (r1.kind === "tool_result") {
      expect(r1.is_error).toBe(true)
      expect(r1.infraError).toBe("helper_timeout")
    }
    expect(getConsecutiveTimeouts(sock)).toBe(1)

    const r2 = await runWithDeps(makeCtx({ action: "apps" }), {
      env,
      socketFetch: async () => ({ status: 200, body: { apps: [] } }),
      extract: () => ({ ok: true, path: "/bin/helper" }),
      ensure: async () => ({ ok: true }),
    })
    expect(r2.kind).toBe("tool_result")
    if (r2.kind === "tool_result") {
      expect(r2.is_error).toBe(false)
      expect(r2.infraError).toBeUndefined()
    }
    expect(getConsecutiveTimeouts(sock)).toBe(0)
  })

  test("tool call acquires session lease in <sock>.leases/<pid> and dispose() releases it", async () => {
    const env = { CUD_DIR: dir }
    const sock = join(dir, "cud.sock")
    const leaseFile = join(leaseDirForSocket(sock), String(process.pid))
    const exitListenersBefore = process.listenerCount("exit")

    await runWithDeps(makeCtx({ action: "apps" }), {
      env,
      socketFetch: async () => ({ status: 200, body: { apps: [] } }),
      extract: () => ({ ok: true, path: "/bin/helper" }),
      ensure: async () => ({ ok: true }),
    })

    expect(existsSync(leaseFile)).toBe(true)
    expect(process.listenerCount("exit")).toBe(exitListenersBefore + 1)
    const parsed = JSON.parse(readFileSync(leaseFile, "utf8")) as { pid: number; time: number }
    expect(parsed.pid).toBe(process.pid)

    dispose()
    expect(existsSync(leaseFile)).toBe(false)
    expect(process.listenerCount("exit")).toBe(exitListenersBefore)
  })

  test("recover() acquires spawn lock, escalates SIGTERM -> SIGKILL if stuck, respawns, and verifies /ping", async () => {
    const env = { CUD_DIR: dir }
    const sock = join(dir, "cud.sock")
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = []
    let alive = true
    let spawned = 0

    const res = await recoverWithDeps(makeRecoveryCtx("capture_timeout"), {
      env,
      extract: () => ({ ok: true, path: "/bin/helper" }),
      diskGood: () => true,
      probe: async () =>
        spawned > 0
          ? {
              kind: "answer",
              info: { protocol: HELPER_PROTOCOL, helperVersion: HELPER_VERSION, pid: 8888 },
            }
          : {
              kind: "answer",
              info: { protocol: HELPER_PROTOCOL, helperVersion: HELPER_VERSION, pid: 7777 },
            },
      kill: (pid, signal) => {
        signals.push({ pid, signal })
        if (signal === "SIGKILL") alive = false
      },
      isPidAlive: () => alive,
      spawnDaemon: () => {
        spawned++
      },
      wait: async () => {},
      stopTimeoutMs: 200,
      killTimeoutMs: 200,
      selfPid: 1000,
      attempts: 3,
      lease: false,
    })

    expect(res.recovered).toBe(true)
    expect(signals).toEqual([
      { pid: 7777, signal: "SIGTERM" },
      { pid: 7777, signal: "SIGKILL" },
    ])
    expect(spawned).toBe(1)
    expect(existsSync(spawnLockPathFor(sock))).toBe(false)
  })

  test("stopPidWithEscalation stops on SIGTERM without SIGKILL when process exits promptly", async () => {
    const signals: NodeJS.Signals[] = []
    let alive = true
    const r = await stopPidWithEscalation(4444, {
      selfPid: 1000,
      kill: (_pid, sig) => {
        signals.push(sig)
        alive = false
      },
      isPidAlive: () => alive,
      wait: async () => {},
      stopTimeoutMs: 300,
    })
    expect(r).toEqual({ stopped: true })
    expect(signals).toEqual(["SIGTERM"])
  })
})

describe("Multi-session safety: boot sweep and sibling leases", () => {
  test("boot sweep refuses to kill a wedged daemon while another live PID holds a lease", async () => {
    const sock = join(dir, "cud.sock")
    const otherPid = 42424
    acquireLease(sock, { pid: otherPid, startTime: null, now: Date.now() })
    writeFileSync(daemonLockPathFor(sock), JSON.stringify({ pid: 9001 }))

    const kills: number[] = []
    let spawns = 0
    const deps: EnsureDeps = {
      sock,
      lockPath: spawnLockPathFor(sock),
      socketExists: () => true,
      probe: async () => TIMEOUT,
      canBootSweep: () => shouldBootSweep(sock, true, { isPidAlive: (p) => p === otherPid }),
      readDaemonPid: () => readDaemonLockPid(sock),
      kill: (pid) => {
        kills.push(pid)
      },
      spawn: () => {
        spawns++
      },
      wait: async () => {},
      selfPid: 1000,
    }

    const r = await ensureDaemon(deps)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.header).toBe("helper busy")
    expect(kills).toEqual([])
    expect(spawns).toBe(0)
  })

  test("boot sweep kills and respawns a wedged daemon when 0 live leases exist (dead lease swept)", async () => {
    const sock = join(dir, "cud.sock")
    const deadPid = 999_999
    acquireLease(sock, { pid: deadPid, startTime: null, now: Date.now() })
    writeFileSync(daemonLockPathFor(sock), JSON.stringify({ pid: 9001 }))

    const kills: Array<{ pid: number; signal: NodeJS.Signals }> = []
    let daemonAlive = true
    let spawned = 0
    const deps: EnsureDeps = {
      sock,
      lockPath: spawnLockPathFor(sock),
      socketExists: () => true,
      probe: async () =>
        spawned > 0
          ? {
              kind: "answer",
              info: { protocol: HELPER_PROTOCOL, helperVersion: HELPER_VERSION, pid: 9002 },
            }
          : TIMEOUT,
      canBootSweep: () => shouldBootSweep(sock, true, { isPidAlive: () => false }),
      readDaemonPid: () => readDaemonLockPid(sock),
      kill: (pid, signal) => {
        kills.push({ pid, signal })
        daemonAlive = false
      },
      isPidAlive: () => daemonAlive,
      spawn: () => {
        spawned++
      },
      wait: async () => {},
      selfPid: 1000,
      attempts: 3,
      stopTimeoutMs: 200,
    }

    const r = await ensureDaemon(deps)
    expect(r).toEqual({ ok: true })
    expect(kills).toEqual([{ pid: 9001, signal: "SIGTERM" }])
    expect(spawned).toBe(1)
  })

  test("recover() on helper_timeout refuses to kill daemon while another live sibling holds a lease", async () => {
    const env = { CUD_DIR: dir }
    const sock = join(dir, "cud.sock")
    const siblingPid = 33333
    acquireLease(sock, { pid: siblingPid, startTime: null, now: Date.now() })
    writeFileSync(daemonLockPathFor(sock), JSON.stringify({ pid: 7777 }))

    const kills: number[] = []
    const res = await recoverWithDeps(makeRecoveryCtx("helper_timeout"), {
      env,
      extract: () => ({ ok: true, path: "/bin/helper" }),
      probe: async () => TIMEOUT,
      readDaemonPid: () => readDaemonLockPid(sock),
      kill: (pid) => {
        kills.push(pid)
      },
      sweepOpts: { isPidAlive: (p) => p === siblingPid },
      selfPid: 1000,
      lease: false,
    })

    expect(res.recovered).toBe(false)
    expect(res.detail).toContain("other live session")
    expect(kills).toEqual([])
  })

  test("concurrent recovery: Session B does not double-kill a daemon already restarted by Session A while waiting on spawn lock", async () => {
    const env = { CUD_DIR: dir }
    const sock = join(dir, "cud.sock")
    const lockPath = spawnLockPathFor(sock)

    // Session B first observes daemon PID 7777 failing with capture_timeout.
    writeFileSync(daemonLockPathFor(sock), JSON.stringify({ pid: 7777 }))
    const failRes = await runWithDeps(makeCtx({ action: "screenshot" }), {
      env,
      extract: () => ({ ok: true, path: "/bin/helper" }),
      ensure: async () => ({ ok: true }),
      socketFetch: async () => ({
        status: 200,
        body: { ok: false, code: "capture_timeout", error: "timed out" },
      }),
      lease: false,
    })
    expect(failRes.kind === "tool_result" && failRes.infraError).toBe("capture_timeout")

    // Session A holds <sock>.spawn.lock while restarting 7777 -> 8888.
    const releaseA = tryAcquireLock(lockPath)
    expect(releaseA).toBeDefined()

    let activeDaemonPid = 7777
    let consecutiveTimeouts = 1
    const kills: Array<{ pid: number; signal: NodeJS.Signals }> = []
    let spawns = 0

    // Session B starts recover() and waits on <sock>.spawn.lock.
    const sessionBRecovery = recoverWithDeps(makeRecoveryCtx("capture_timeout"), {
      env,
      extract: () => ({ ok: true, path: "/bin/helper" }),
      lockTimeoutMs: 2_000,
      probe: async () => ({
        kind: "answer",
        info: {
          protocol: HELPER_PROTOCOL,
          helperVersion: HELPER_VERSION,
          pid: activeDaemonPid,
          consecutiveTimeouts,
        },
      }),
      kill: (pid, signal) => {
        kills.push({ pid, signal })
      },
      spawnDaemon: () => {
        spawns++
      },
      selfPid: 1000,
      lease: false,
    })

    // Simulate Session A finishing its restart and releasing the lock.
    await new Promise((r) => setTimeout(r, 40))
    activeDaemonPid = 8888
    consecutiveTimeouts = 0
    writeFileSync(daemonLockPathFor(sock), JSON.stringify({ pid: 8888 }))
    releaseA?.()

    const resB = await sessionBRecovery
    expect(resB.recovered).toBe(true)
    expect(resB.detail).toContain("already healthy/restarted by peer")
    expect(resB.detail).toContain("8888")
    expect(kills).toEqual([])
    expect(spawns).toBe(0)
    expect(getConsecutiveTimeouts(sock)).toBe(0)
  })
})

describe("Item 2.5: dynamic env paths, spawnDaemon error handler, manifest.json, and bin/cud.ts", () => {
  test("runWithDeps resolves CUD_DIR / CUD_SOCK dynamically per call", async () => {
    const dirA = join(dir, "a")
    const dirB = join(dir, "b")
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    const seenSocks: string[] = []

    for (const d of [dirA, dirB]) {
      await runWithDeps(makeCtx({ action: "apps" }), {
        env: { CUD_DIR: d },
        socketFetch: async () => ({ status: 200, body: { apps: [] } }),
        extract: () => ({ ok: true, path: "/bin/helper" }),
        ensure: async (ed) => {
          seenSocks.push(ed.sock)
          return { ok: true }
        },
        lease: false,
      })
    }
    expect(seenSocks).toEqual([join(dirA, "cud.sock"), join(dirB, "cud.sock")])
  })

  test("spawnDaemon attaches an error listener so a missing binary never causes an unhandled error", async () => {
    const warnings: string[] = []
    const log = {
      emergency() {},
      alert() {},
      critical() {},
      error() {},
      warn(source: string, msg: string) {
        warnings.push(`${source}:${msg}`)
      },
      notice() {},
      info() {},
      debug() {},
    }
    spawnDaemon(
      join(dir, "definitely-missing-binary"),
      { CUD_DIR: dir, CUD_LOG: join(dir, "d.log") },
      log,
    )
    await new Promise((r) => setTimeout(r, 80))
    expect(warnings).toContain("spawn:helper spawn failed")
  })

  test("manifest.json sets timeoutMs: 45000 on the Computer tool handler", () => {
    const manifest = JSON.parse(
      readFileSync(join(import.meta.dir, "..", "manifest.json"), "utf8"),
    ) as { headless: { tools: Array<{ id: string; timeoutMs?: number }> } }
    const tool = manifest.headless.tools.find((t) => t.id === "computer")
    expect(tool?.timeoutMs).toBe(45_000)
  })

  test("bin/cud.ts uses atomic temp build rename, ping timeout, spawnLockPath, and no global pkill", () => {
    const cudSrc = readFileSync(join(import.meta.dir, "..", "bin", "cud.ts"), "utf8")
    expect(cudSrc).toContain("await buildHelper({")
    const buildSrc = readFileSync(join(import.meta.dir, "build-helper.ts"), "utf8")
    expect(buildSrc).toContain("renameSync(tmpBin, bin)")
    expect(cudSrc).toContain("AbortSignal.timeout(PING_TIMEOUT_MS)")
    expect(cudSrc).toContain("spawnLockPath()")
    expect(cudSrc).toContain("stopScopedDaemon(sock, { pingPid })")
    expect(cudSrc).not.toContain("process.kill(")
    expect(cudSrc).not.toContain('spawnSync("pkill"')
  })
})

describe("T3, T4, and T6 hardening regressions", () => {
  test("T3: tryAcquireLock throws on non-EEXIST filesystem error instead of failing open", () => {
    const blocker = join(dir, "not-a-dir")
    writeFileSync(blocker, "file")
    expect(() => tryAcquireLock(join(blocker, "cud.sock.spawn.lock"))).toThrow()
  })

  test("T3: releaseLock does not delete a replacement lock with a different token", () => {
    const lockPath = spawnLockPathFor(join(dir, "cud.sock"))
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, time: Date.now(), token: "tok-a" }))
    releaseLock(lockPath, "tok-a", () => {
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, time: Date.now(), token: "tok-b" }),
      )
    })
    expect(existsSync(lockPath)).toBe(true)
    const after = JSON.parse(readFileSync(lockPath, "utf8")) as { token: string }
    expect(after.token).toBe("tok-b")
  })

  test("T4: default canBootSweep ignores process.pid own lease and blocks on sibling lease", async () => {
    const env = { CUD_DIR: dir }
    const sock = join(dir, "cud.sock")
    acquireLease(sock, { pid: process.pid, startTime: null, now: Date.now() })
    let canSweepOwnOnly = false
    await runWithDeps(makeCtx({ action: "apps" }), {
      env,
      extract: () => ({ ok: true, path: "/bin/helper" }),
      socketFetch: async () => ({ status: 200, body: { apps: [] } }),
      ensure: async (ed) => {
        canSweepOwnOnly = ed.canBootSweep?.() ?? false
        return { ok: true }
      },
      lease: false,
    })
    expect(canSweepOwnOnly).toBe(true)

    acquireLease(sock, { pid: 1, startTime: null, now: Date.now() })
    let canSweepWithSibling = true
    await runWithDeps(makeCtx({ action: "apps" }), {
      env,
      extract: () => ({ ok: true, path: "/bin/helper" }),
      socketFetch: async () => ({ status: 200, body: { apps: [] } }),
      ensure: async (ed) => {
        canSweepWithSibling = ed.canBootSweep?.() ?? true
        return { ok: true }
      },
      lease: false,
    })
    expect(canSweepWithSibling).toBe(false)
  })

  test("T4: dispose clears consecutiveTimeoutsBySock", async () => {
    const env = { CUD_DIR: dir }
    const sock = join(dir, "cud.sock")
    await runWithDeps(makeCtx({ action: "screenshot" }), {
      env,
      extract: () => ({ ok: true, path: "/bin/helper" }),
      ensure: async () => ({ ok: true }),
      socketFetch: async () => ({
        status: 200,
        body: { ok: false, code: "capture_timeout", error: "timed out" },
      }),
      lease: false,
    })
    expect(getConsecutiveTimeouts(sock)).toBe(1)
    dispose()
    expect(getConsecutiveTimeouts(sock)).toBe(0)
  })

  test("T4: runWithDeps and recoverWithDeps forward env to extract", async () => {
    const env = { CUD_DIR: dir, CUD_HELPER: "/custom/helper" }
    const seenEnvs: Array<Record<string, string | undefined> | undefined> = []
    await runWithDeps(makeCtx({ action: "apps" }), {
      env,
      extract: (_dir, d) => {
        seenEnvs.push(d?.env)
        return { ok: true, path: "/custom/helper" }
      },
      ensure: async () => ({ ok: true }),
      socketFetch: async () => ({ status: 200, body: { apps: [] } }),
      lease: false,
    })
    await recoverWithDeps(makeRecoveryCtx("daemon_unreachable"), {
      env,
      extract: (_dir, d) => {
        seenEnvs.push(d?.env)
        return { ok: true, path: "/custom/helper" }
      },
      probe: async () => ({
        kind: "answer",
        info: { protocol: HELPER_PROTOCOL, helperVersion: HELPER_VERSION, pid: 5000 },
      }),
      lease: false,
    })
    expect(seenEnvs).toEqual([env, env])
  })

  test("T4: with no pid seen before, recoverWithDeps does not take a healthy ping as a peer restart", async () => {
    const env = { CUD_DIR: dir }
    const kills: number[] = []
    let alive = true
    let spawned = 0
    const res = await recoverWithDeps(makeRecoveryCtx("capture_timeout"), {
      env,
      extract: () => ({ ok: true, path: "/bin/helper" }),
      diskGood: () => true,
      readDaemonPid: () => undefined,
      probe: async () => ({
        kind: "answer",
        info: {
          protocol: HELPER_PROTOCOL,
          helperVersion: HELPER_VERSION,
          pid: spawned > 0 ? 8888 : 7777,
          consecutiveTimeouts: 0,
        },
      }),
      kill: (pid) => {
        kills.push(pid)
        alive = false
      },
      isPidAlive: () => alive,
      spawnDaemon: () => {
        spawned += 1
      },
      wait: async () => {},
      selfPid: 1000,
      lease: false,
    })
    expect(res.recovered).toBe(true)
    expect(kills).toEqual([7777])
    expect(spawned).toBe(1)
  })

  test("T4: an abort ends the wait of recoverWithDeps", async () => {
    const env = { CUD_DIR: dir }
    const ctrl = new AbortController()
    const abortRun = recoverWithDeps(makeRecoveryCtx("daemon_unreachable", ctrl.signal), {
      env,
      extract: () => ({ ok: true, path: "/bin/helper" }),
      probe: async () => ABSENT,
      spawnDaemon: () => {},
      wait: () => new Promise<void>(() => {}),
      selfPid: 1000,
      lease: false,
    })
    setTimeout(() => ctrl.abort(new Error("cancel wait")), 20)
    const abortRes = await abortRun
    expect(abortRes).toEqual({ recovered: false, detail: "recovery aborted" })
  })

  test("T6: cud start releases spawn lock on missing helper and rejects old-protocol daemon", async () => {
    const cudPath = join(import.meta.dir, "..", "bin", "cud.ts")
    const sock = join(dir, "cud.sock")
    const lockFile = spawnLockPathFor(sock)

    const missing = Bun.spawn(["bun", "run", cudPath, "start"], {
      env: {
        ...process.env,
        CUD_DIR: dir,
        CUD_SOCK: sock,
        CUD_LOG: join(dir, "daemon.log"),
        CUD_HELPER: join(dir, "missing-helper"),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(await missing.exited).toBe(1)
    expect(existsSync(lockFile)).toBe(false)

    const server = Bun.serve({
      unix: sock,
      fetch() {
        return Response.json({ ok: true, protocol: 2, helperVersion: 5, pid: 12345 })
      },
    })
    try {
      const outdated = Bun.spawn(["bun", "run", cudPath, "start"], {
        env: {
          ...process.env,
          CUD_DIR: dir,
          CUD_SOCK: sock,
          CUD_LOG: join(dir, "daemon.log"),
          CUD_HELPER: join(dir, "missing-helper"),
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const exitCode = await outdated.exited
      const stderr = await new Response(outdated.stderr).text()
      expect(exitCode).toBe(1)
      expect(stderr).toContain("outdated")
      expect(existsSync(lockFile)).toBe(false)
    } finally {
      await server.stop(true)
    }
  })
})
