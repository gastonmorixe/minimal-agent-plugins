/**
 * Tests of the socket transport time limit (review R1). The fetch is a fake,
 * so no daemon runs.
 *
 * @module lib/client.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, test } from "bun:test"

import { runWithDeps } from "../handlers/computer.ts"

import {
  ABSENT,
  DAEMON_START_TIME_TOLERANCE_MS,
  ensureDaemon,
  type FetchImpl,
  HELPER_PROTOCOL,
  HELPER_VERSION,
  HelperTimeoutError,
  isExpectedDaemonPid,
  makeBunSocketFetch,
  PING_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  readDaemonLockMeta,
  readDaemonLockPid,
  type SocketFetch,
  waitWithAbort,
} from "./client.ts"
import { daemonLockPathFor } from "./paths.ts"
import type { TUIContext } from "./types.ts"

/** A fetch that never answers, but rejects when its signal aborts (as Bun's fetch does). */
const hangingFetch: FetchImpl = (_url, init) =>
  new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason))
  })

/** The init of each call of a fetch that answers `{ ok: true }`. */
function recordingFetch(): { fetchImpl: FetchImpl; calls: Array<RequestInit & { unix: string }> } {
  const calls: Array<RequestInit & { unix: string }> = []
  const fetchImpl: FetchImpl = async (_url, init) => {
    calls.push(init)
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  return { fetchImpl, calls }
}

describe("makeBunSocketFetch: time limit", () => {
  test("the default limit is 30 s and ping uses a short limit", () => {
    expect(REQUEST_TIMEOUT_MS).toBe(30_000)
    expect(PING_TIMEOUT_MS).toBeLessThan(REQUEST_TIMEOUT_MS)
  })

  test("each request has an abort signal and goes to the socket", async () => {
    const { fetchImpl, calls } = recordingFetch()
    const sf = makeBunSocketFetch("/x.sock", fetchImpl)
    const r = await sf("ping")
    expect(r).toEqual({ status: 200, body: { ok: true } })
    expect(calls[0]?.unix).toBe("/x.sock")
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal)
  })

  test("each request tells the helper its time limit in ms", async () => {
    const { fetchImpl, calls } = recordingFetch()
    const sf = makeBunSocketFetch("/x.sock", fetchImpl)
    await sf("ping")
    await sf("type", { text: "x" }, { timeoutMs: 1234 })
    await sf("type", { text: "x" }, { timeoutMs: 99.7 })
    await sf("type", { text: "x" }, { timeoutMs: 0.4 })
    expect(calls.map((c) => new Headers(c.headers).get("x-timeout-ms"))).toEqual([
      "30000",
      "1234",
      "99",
      "1",
    ])
  })

  test("a request with no answer rejects with HelperTimeoutError", async () => {
    const sf = makeBunSocketFetch("/x.sock", hangingFetch)
    const err = await sf("screenshot", {}, { timeoutMs: 20 }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(HelperTimeoutError)
    const msg = (err as Error).message
    expect(msg).toContain("did not answer in 0.02 s")
    expect(msg).toContain("check the helper log:")
    expect(msg).not.toContain("bun ")
    expect(msg).not.toContain("cud")
  })

  test("another fetch error is not a timeout", async () => {
    const boom: FetchImpl = async () => {
      throw new Error("ECONNREFUSED")
    }
    const err = await makeBunSocketFetch("/x.sock", boom)("ping").catch((e: unknown) => e)
    expect(err).not.toBeInstanceOf(HelperTimeoutError)
    expect((err as Error).message).toBe("ECONNREFUSED")
  })

  test("a body that is not JSON gives a null body on non-2xx", async () => {
    const text: FetchImpl = async () => new Response("nope", { status: 500 })
    expect(await makeBunSocketFetch("/x.sock", text)("ping")).toEqual({ status: 500, body: null })
  })

  test("T5: malformed JSON on HTTP 200 throws instead of returning null", async () => {
    const bad200: FetchImpl = async () => new Response("{not-json", { status: 200 })
    const err = await makeBunSocketFetch("/x.sock", bad200)("apps").catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain("malformed JSON response from helper")
  })
})

describe("T2 & T5: PID reuse guard, waitWithAbort, and stopOldDaemon escalation", () => {
  /** The guard result for a process that started `offsetMs` after the lock write. */
  function lockPidFor(offsetMs: number, meta: Record<string, unknown> = {}): number | undefined {
    const dir = mkdtempSync(join(tmpdir(), "cu-client-lock-"))
    try {
      const sock = join(dir, "cud.sock")
      const written = 1_760_000_000_000
      const body = { pid: 4321, startTime: written, ...meta }
      writeFileSync(daemonLockPathFor(sock), JSON.stringify(body))
      expect(readDaemonLockMeta(sock)?.pid).toBe(4321)
      return readDaemonLockPid(sock, () => written + offsetMs)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  test("F2: a helper that wrote its lock 5 s or 60 s after its start is accepted", () => {
    expect(lockPidFor(-5_000)).toBe(4321)
    expect(lockPidFor(-60_000)).toBe(4321)
  })

  test("a process that started after the lock write is a reused pid", () => {
    expect(lockPidFor(60_000)).toBeUndefined()
    expect(lockPidFor(DAEMON_START_TIME_TOLERANCE_MS + 1)).toBeUndefined()
    expect(lockPidFor(DAEMON_START_TIME_TOLERANCE_MS)).toBe(4321)
  })

  test("a lock with no startTime, or a ps with no answer, is accepted", () => {
    expect(lockPidFor(60_000, { startTime: undefined })).toBe(4321)
    expect(isExpectedDaemonPid({ pid: 4321, startTime: 1 }, () => null)).toBe(true)
  })

  test("waitWithAbort ends on abort, also when the injected wait never ends", async () => {
    const ctrl = new AbortController()
    const p = waitWithAbort(1_000, () => new Promise<void>(() => {}), ctrl.signal)
    ctrl.abort(new Error("stopped early"))
    const err = await p.catch((e: unknown) => e)
    expect((err as Error).message).toBe("stopped early")
  })

  test("stopOldDaemon waits for PID exit, ignores probe throws, and escalates to SIGKILL", async () => {
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = []
    let alive = true
    let spawned = 0
    let probeCalls = 0
    const res = await ensureDaemon({
      sock: "/x.sock",
      socketExists: () => true,
      probe: async () => {
        probeCalls += 1
        if (probeCalls === 1) return { kind: "answer", info: { protocol: 1, pid: 7001 } }
        if (spawned === 0) throw new Error("transient socket error")
        return {
          kind: "answer",
          info: { protocol: HELPER_PROTOCOL, helperVersion: HELPER_VERSION, pid: 7002 },
        }
      },
      diskGood: () => true,
      kill: (pid, signal) => {
        signals.push({ pid, signal })
        if (signal === "SIGKILL") alive = false
      },
      isPidAlive: () => alive,
      spawn: () => {
        spawned += 1
      },
      wait: async () => {},
      stopTimeoutMs: 200,
      killTimeoutMs: 200,
      selfPid: 1000,
      attempts: 3,
    })
    expect(res).toEqual({ ok: true })
    expect(signals).toEqual([
      { pid: 7001, signal: "SIGTERM" },
      { pid: 7001, signal: "SIGKILL" },
    ])
    expect(spawned).toBe(1)
    expect(ABSENT.kind).toBe("absent")
  })
})

/** A tool context for the handler. */
function ctx(input: Record<string, unknown>): TUIContext {
  return {
    trigger: { type: "tool", name: "Computer", input },
    packageDir: "/pkg",
    cwd: "/work",
  } as unknown as TUIContext
}

describe("runWithDeps: time limit and cwd", () => {
  test("a timeout gives a clear tool error", async () => {
    const socketFetch: SocketFetch = async (route) => {
      if (route === "ping") return { status: 200, body: { ok: true } }
      throw new HelperTimeoutError(route, REQUEST_TIMEOUT_MS)
    }
    const r = await runWithDeps(ctx({ action: "screenshot" }), {
      socketFetch,
      ensure: async () => ({ ok: true }),
    })
    expect(r.kind).toBe("tool_result")
    if (r.kind !== "tool_result") return
    expect(r.is_error).toBe(true)
    expect(r.content).toContain("the helper did not answer in 30 s")
    expect(r.content).toContain("check the helper log:")
    expect(r.content).not.toContain("bun run")
  })

  test("ping goes with the short limit", async () => {
    const seen: Array<number | undefined> = []
    const socketFetch: SocketFetch = async (_route, _body, opts) => {
      seen.push(opts?.timeoutMs)
      return { status: 200, body: { ok: true } }
    }
    await runWithDeps(ctx({ action: "apps" }), {
      socketFetch,
      ensure: async (deps) =>
        (await deps.probe?.()) == null ? { ok: false, header: "x", error: "x" } : { ok: true },
    })
    expect(seen[0]).toBe(PING_TIMEOUT_MS)
    expect(seen[1]).toBeUndefined()
  })

  test("a relative outputDir goes to the daemon as a path in the agent cwd", async () => {
    const bodies: unknown[] = []
    const socketFetch: SocketFetch = async (route, body) => {
      if (route === "screenshot") bodies.push(body)
      return { status: 200, body: { path: "/work/shots/a.png" } }
    }
    await runWithDeps(ctx({ action: "screenshot", outputDir: "shots" }), {
      socketFetch,
      ensure: async () => ({ ok: true }),
    })
    expect(bodies).toEqual([{ outputDir: "/work/shots", maxSize: 3000 }])
  })
})
