/**
 * Tests of a call that comes while the helper stops itself. The helper stops
 * 10 s after the last session closed (`LeaseMonitor` in DaemonState.swift). A
 * fake helper has the same rule: it stops only while no lease file exists, and
 * then it answers nothing. No real helper runs.
 *
 * @module lib/lease-exit.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { leaseDirForSocket } from "@minimal-agent/core/plugin-api/utils/daemon-lease"

import { dispose, runWithDeps } from "../handlers/computer.ts"

import { HELPER_PROTOCOL, HELPER_VERSION } from "./client.ts"
import type { TUIContext, TUIResult } from "./types.ts"

let dir = ""
let sock = ""
let leaseFile = ""
beforeEach(() => {
  dispose()
  dir = mkdtempSync(join(tmpdir(), "cu-exit-"))
  sock = join(dir, "cud.sock")
  leaseFile = join(leaseDirForSocket(sock), String(process.pid))
})
afterEach(() => {
  dispose()
  rmSync(dir, { recursive: true, force: true })
})

/** A helper that can stop at a given moment, with the count of its starts. */
function fakeHelper() {
  const seen: string[] = []
  let pid = 100
  let up = true
  /** The socket still answers, and each ping gets a 503. */
  let closing = false
  /** Runs after the answer to each ping. */
  let afterPing = (): void => {}
  writeFileSync(sock, "")
  const stop = (): void => {
    if (existsSync(leaseFile)) return
    up = false
    rmSync(sock, { force: true })
  }
  const call = (): Promise<TUIResult> =>
    runWithDeps(
      {
        trigger: { type: "tool", name: "Computer", input: { action: "apps" } },
        packageDir: "/pkg",
        cwd: "/work",
      } as unknown as TUIContext,
      {
        env: { CUD_DIR: dir },
        extract: () => ({ ok: true, path: "/bin/helper" }),
        diskGood: () => false,
        spawnDaemon: () => {
          seen.push("start")
          pid++
          up = true
          closing = false
          writeFileSync(sock, "")
        },
        socketFetch: async (route) => {
          if (!up) throw Object.assign(new Error("no socket"), { code: "ENOENT" })
          if (closing && route === "ping") {
            seen.push("503")
            return { status: 503, body: { error: "the helper stops now" } }
          }
          seen.push(route)
          if (route !== "ping") return { status: 200, body: { apps: [] } }
          const body = { protocol: HELPER_PROTOCOL, helperVersion: HELPER_VERSION, pid }
          queueMicrotask(afterPing)
          return { status: 200, body }
        },
      },
    )
  return {
    seen,
    call,
    stop,
    stopAfterPing: () => {
      afterPing = () => {
        afterPing = () => {}
        stop()
      }
    },
    closeAfterPing: () => {
      afterPing = () => {
        afterPing = () => {}
        closing = true
      }
    },
  }
}

describe("a call while the helper stops itself", () => {
  test("the helper stops between the ping and the lease: a new helper runs the call", async () => {
    const h = fakeHelper()
    h.stopAfterPing()
    expect(await h.call()).toMatchObject({ kind: "tool_result", is_error: false })
    expect(h.seen).toEqual(["ping", "start", "ping", "apps"])
  })

  test("the ping after the lease gets a 503: a new helper runs the call", async () => {
    const h = fakeHelper()
    h.closeAfterPing()
    expect(await h.call()).toMatchObject({ is_error: false })
    // The second 503 is the ping with the spawn lock.
    expect(h.seen).toEqual(["ping", "503", "503", "start", "ping", "apps"])
  })

  test("a lease that the helper can remove soon is renewed, with a second ping", async () => {
    const h = fakeHelper()
    await h.call()
    for (const [hours, pings] of [
      [22.9, ["ping"]],
      [23.1, ["ping", "ping"]],
    ] as const) {
      const at = Date.now() / 1000 - hours * 3600
      utimesSync(leaseFile, at, at)
      h.seen.length = 0
      expect(await h.call()).toMatchObject({ is_error: false })
      expect(h.seen, `${hours} h`).toEqual([...pings, "apps"])
    }
  })

  test("the first call pings again after its lease, and a later call does not", async () => {
    const h = fakeHelper()
    await h.call()
    expect(h.seen).toEqual(["ping", "ping", "apps"])
    h.seen.length = 0
    h.stopAfterPing()
    expect(await h.call()).toMatchObject({ is_error: false })
    expect(h.seen).toEqual(["ping", "apps"])
  })

  test("a session with no call for 24 h: the helper stopped, and the next call starts it", async () => {
    const h = fakeHelper()
    await h.call()
    // The helper removes a lease that is 24 h old, also of a live process.
    rmSync(leaseFile)
    h.stop()
    h.seen.length = 0
    expect(await h.call()).toMatchObject({ is_error: false })
    expect(h.seen).toEqual(["start", "ping", "ping", "apps"])
    expect(existsSync(leaseFile)).toBe(true)

    // The same, but it stops during the call.
    rmSync(leaseFile)
    h.seen.length = 0
    h.stopAfterPing()
    expect(await h.call()).toMatchObject({ is_error: false })
    expect(h.seen).toEqual(["ping", "start", "ping", "apps"])
  })
})
