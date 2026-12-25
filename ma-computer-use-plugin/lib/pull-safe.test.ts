/**
 * A `git pull` that brings a newer client must not make this client stop a
 * helper that works, when the binary on the disk cannot replace it.
 *
 * A `sleep` process is the old helper, and a fake server on a private socket
 * answers for it. No real helper runs, and only the `sleep` can get a signal.
 *
 * @module lib/pull-safe.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { leaseDirForSocket } from "@minimal-agent/core/plugin-api/utils/daemon-lease"

import { dispose, type HandlerDeps, recoverWithDeps, runWithDeps } from "../handlers/computer.ts"

import {
  binaryIdentityOf,
  canRestart,
  HELPER_PROTOCOL,
  HELPER_VERSION,
  HelperTimeoutError,
  MIN_READ_VERSION,
  PING_TIMEOUT_MS,
  readsOnly,
} from "./client.ts"
import { HELPER_KEY } from "./embedded-helper.ts"
import { type HelperStamp, hashFile, stampPath, writeStamp } from "./helper-stamp.ts"
import { daemonLockPathFor } from "./paths.ts"
import { ROUTES } from "./routes.ts"
import type { ToolRecoveryContext, TUIContext, TUIResult } from "./types.ts"

let dir = ""
let pkg = ""
let bin = ""
let sock = ""
let env: Record<string, string> = {}
const cleanups: Array<() => unknown> = []

beforeEach(() => {
  dispose()
  dir = realpathSync(mkdtempSync(join(tmpdir(), "cu-pull-")))
  pkg = join(dir, "pkg")
  bin = join(pkg, HELPER_KEY)
  sock = join(dir, "cud.sock")
  env = {
    CUD_DIR: dir,
    CUD_SOCK: sock,
    CUD_LOG: join(dir, "daemon.log"),
  }
  mkdirSync(join(pkg, "native", "Sources"), { recursive: true })
  mkdirSync(dirname(bin), { recursive: true })
  writeFileSync(join(pkg, "native", "Sources", "Router.swift"), "// sources\n")
  writeFileSync(bin, "the old helper binary")
})
afterEach(async () => {
  dispose()
  for (const f of cleanups.splice(0)) await f()
  rmSync(dir, { recursive: true, force: true })
})

/**
 * A `sleep` process, and a server that answers as the helper with its pid.
 * `answer` can give its own response for a route.
 */
function oldHelper(
  more: Record<string, unknown> = {},
  answer?: (route: string) => Promise<Response | undefined>,
) {
  const proc = Bun.spawn(["sleep", "60"])
  const requests: string[] = []
  const ping: Record<string, unknown> = {
    ok: true,
    protocol: HELPER_PROTOCOL,
    helperVersion: HELPER_VERSION - 1,
    pid: proc.pid,
    ...more,
  }
  const server = Bun.serve({
    unix: sock,
    async fetch(req) {
      const route = new URL(req.url).pathname.slice(1)
      requests.push(route)
      const own = await answer?.(route)
      if (own) return own
      if (route === "inputSession") {
        return Response.json({ ok: true, session: "s1", humanSeen: false })
      }
      return Response.json(route === "ping" ? ping : { ok: true, route })
    },
  })
  cleanups.push(
    () => proc.kill(),
    () => server.stop(true),
  )
  return {
    proc,
    /** The ping body. A test changes it when a new helper starts. */
    ping,
    requests,
    /** The requests that are not a ping. */
    work: () => requests.filter((r) => r !== "ping"),
  }
}

/** One tool call with the real `ensureDaemon`, the real `process.kill` and a start recorder. */
async function call(
  input: Record<string, unknown>,
  starts: string[] = [],
  more: Partial<HandlerDeps> = {},
): Promise<Extract<TUIResult, { kind: "tool_result" }>> {
  const ctx = {
    trigger: { type: "tool", name: "Computer", input },
    packageDir: pkg,
    cwd: dir,
  } as unknown as TUIContext
  const r = await runWithDeps(ctx, {
    env,
    compiledHost: () => false,
    spawnDaemon: (b) => void starts.push(b),
    ...more,
  })
  if (r.kind !== "tool_result") throw new Error(`unexpected result ${r.kind}`)
  return r
}

/** A stamp that makes the binary on the disk good. */
function stamp(more: Partial<HelperStamp> = {}): void {
  writeStamp(bin, {
    format: 1,
    binarySha256: hashFile(bin),
    sourcesSha256: "s",
    protocol: HELPER_PROTOCOL,
    helperVersion: HELPER_VERSION,
    ...more,
  })
}

const buildCommand = (): string => `bun run '${join(pkg, "bin", "cud.ts")}' build --if-needed`
const KEY = { action: "key", combo: "cmd+s" }

describe("a pull does not stop a helper that works", () => {
  test("two calls with an old binary on the disk: the old helper lives and gets only pings", async () => {
    const helper = oldHelper()
    const starts: string[] = []
    const results = [await call(KEY, starts), await call(KEY, starts)]
    await Bun.sleep(50)
    expect(helper.proc.signalCode).toBeNull()
    expect(starts).toEqual([])
    expect(new Set(helper.requests)).toEqual(new Set(["ping"]))
    for (const r of results) {
      expect(r.is_error).toBe(true)
      expect(r.infraError).toBeUndefined()
      expect(r.content).toContain(buildCommand())
      expect(r.content).toContain(
        `The running helper is version ${HELPER_VERSION - 1}, and this plugin needs version ${HELPER_VERSION}.`,
      )
    }
  })

  test("a stamp that is bad, or of another binary, or of an older helper: no stop", async () => {
    const bad: Array<[string, () => void]> = [
      ["not JSON", () => writeFileSync(stampPath(bin), "{")],
      ["null", () => writeFileSync(stampPath(bin), "null")],
      ["no fields", () => writeFileSync(stampPath(bin), '{"format":1}')],
      ["another format", () => stamp({ format: 2 as 1 })],
      ["another binary", () => stamp({ binarySha256: "0".repeat(64) })],
      ["a lower version", () => stamp({ helperVersion: HELPER_VERSION - 1 })],
      ["a lower protocol", () => stamp({ protocol: HELPER_PROTOCOL - 1 })],
    ]
    const helper = oldHelper()
    const starts: string[] = []
    for (const [name, write] of bad) {
      write()
      expect((await call(KEY, starts)).content, name).toContain(buildCommand())
    }
    await Bun.sleep(50)
    expect(helper.proc.signalCode).toBeNull()
    expect(starts).toEqual([])
    expect(helper.work()).toEqual([])
  })

  test("an old protocol and a disk that is not good: no stop, and no read either", async () => {
    const helper = oldHelper({ protocol: HELPER_PROTOCOL - 1 })
    const r = await call({ action: "apps" })
    await Bun.sleep(50)
    expect(r.content).toContain(`this plugin needs protocol ${HELPER_PROTOCOL}`)
    expect(r.content).toContain("The helper was not stopped")
    expect(helper.proc.signalCode).toBeNull()
    expect(helper.work()).toEqual([])
  })

  test("a good stamp: the old helper is stopped one time, and the new one gets the call", async () => {
    stamp()
    const helper = oldHelper()
    const starts: string[] = []
    const r = await call(KEY, starts, {
      spawnDaemon: (b) => {
        starts.push(b)
        helper.ping.helperVersion = HELPER_VERSION
      },
    })
    expect(helper.proc.signalCode).toBe("SIGTERM")
    expect(starts).toEqual([bin])
    expect(r.is_error).toBe(false)
    expect(helper.work()).toEqual(["key"])
  })

  test("a helper that does not answer the ping is still stopped, with no good disk", async () => {
    const helper = oldHelper()
    writeFileSync(
      daemonLockPathFor(sock),
      JSON.stringify({ pid: helper.proc.pid, startTime: Date.now() }),
    )
    let started = false
    const r = await call({ action: "apps" }, [], {
      socketFetch: async (route) => {
        if (!started) throw new HelperTimeoutError(route, 2_000)
        const body = { ok: true, protocol: HELPER_PROTOCOL, helperVersion: HELPER_VERSION }
        return { status: 200, body }
      },
      spawnDaemon: () => {
        started = true
      },
    })
    expect(helper.proc.signalCode).toBe("SIGTERM")
    expect(started).toBe(true)
    expect(r.is_error).toBe(false)
  })

  test("no helper runs and the disk has the old one: it starts, serves a read, and gets no input", async () => {
    const starts: string[] = []
    let helper: ReturnType<typeof oldHelper> | undefined
    const start: Partial<HandlerDeps> = {
      spawnDaemon: (b) => {
        starts.push(b)
        helper = oldHelper()
      },
    }
    const refused = await call(KEY, starts, start)
    expect(refused.content).toContain(buildCommand())
    expect((await call({ action: "apps" }, starts, start)).is_error).toBe(false)
    await Bun.sleep(50)
    expect(starts).toEqual([bin])
    expect(helper?.work()).toEqual(["apps"])
    expect(helper?.proc.signalCode).toBeNull()
  })

  test("a compiled CLI gets no build command", async () => {
    const helper = oldHelper()
    const r = await call(KEY, [], { compiledHost: () => true })
    await Bun.sleep(50)
    expect(helper.proc.signalCode).toBeNull()
    expect(r.content).toContain("Do not send this call again.")
    for (const word of ["bun", "cud", "swiftc"]) expect(r.content).not.toContain(word)
  })
})

describe("a helper of the correct version with no stamp works as before", () => {
  test("input goes through, also when the file changed after the start", async () => {
    const helper = oldHelper({ helperVersion: HELPER_VERSION, binary: binaryIdentityOf(bin) })
    const starts: string[] = []
    expect((await call(KEY, starts)).is_error).toBe(false)
    utimesSync(bin, 1_700_000_000, 1_700_000_000)
    expect((await call(KEY, starts)).is_error).toBe(false)
    const batch = { action: "batch", sequence: [{ action: "apps" }, KEY] }
    expect((await call(batch, starts)).is_error).toBe(false)
    await Bun.sleep(50)
    expect(helper.proc.signalCode).toBeNull()
    expect(starts).toEqual([])
    expect(helper.work()).toEqual(["key", "key", "apps", "inputSession", "key", "inputSession"])
  })

  test("with no binary on the disk: the helper on the socket is used", async () => {
    rmSync(bin)
    const helper = oldHelper({ helperVersion: HELPER_VERSION })
    expect((await call(KEY)).is_error).toBe(false)
    expect(helper.work()).toEqual(["key"])
    helper.ping.helperVersion = HELPER_VERSION - 1
    expect((await call({ action: "apps" })).is_error).toBe(false)
    expect((await call(KEY)).content).toContain(buildCommand())
    expect(helper.work()).toEqual(["key", "apps"])
    expect(helper.proc.signalCode).toBeNull()
  })

  test("with no binary and no helper: the build text, and no start", async () => {
    rmSync(bin)
    const starts: string[] = []
    const r = await call({ action: "apps" }, starts)
    expect(r.content).toContain("the helper is not built")
    expect(r.content).toContain(buildCommand())
    expect(starts).toEqual([])
  })
})

describe("an older helper of the same protocol gets reads and no input", () => {
  /** One valid call for each route, and if it only reads. */
  const CALLS: Record<(typeof ROUTES)[number], [reads: boolean, params: Record<string, unknown>]> =
    {
      ping: [true, {}],
      perms: [true, {}],
      apps: [true, {}],
      activate: [false, { bundleId: "a.b" }],
      open: [false, { bundleId: "a.b" }],
      windows: [true, {}],
      snapshot: [true, {}],
      find: [true, { role: "AXButton" }],
      elementAtPoint: [true, { x: 1, y: 1 }],
      focused: [true, {}],
      describe: [true, { el: "e1" }],
      getValue: [true, { el: "e1" }],
      setValue: [false, { el: "e1", value: "x" }],
      perform: [false, { el: "e1", axAction: "AXPress" }],
      mouse: [false, { op: "click", x: 1, y: 1 }],
      type: [false, { text: "x" }],
      key: [false, { combo: "cmd+s" }],
      keypress: [false, { combo: "cmd+s" }],
      screenshot: [true, {}],
      targets: [true, {}],
      wait: [true, { for: "gone", role: "AXButton" }],
      batch: [true, { sequence: [{ action: "apps" }] }],
    }
  const INPUTS = ROUTES.filter((r) => !CALLS[r][0])

  for (const route of ROUTES.filter((r) => CALLS[r][0])) {
    test(`read: ${route}`, async () => {
      const helper = oldHelper()
      const r = await call({ action: route, ...CALLS[route][1] })
      expect(r.content).not.toContain("this call did nothing")
      const sent = { wait: "find", batch: "apps" }[route as string] ?? route
      // The first call of a session pings again after its lease.
      expect(helper.requests).toEqual(["ping", "ping", sent])
      expect(helper.proc.signalCode).toBeNull()
    })
  }

  for (const route of INPUTS) {
    test(`refused, nothing sent: ${route}`, async () => {
      const helper = oldHelper()
      const r = await call({ action: route, ...CALLS[route][1] })
      expect(helper.work()).toEqual([])
      expect(r.content).toContain("this call did nothing")
      expect(r.content).toContain("calls that only read still work")
      expect(r.infraError).toBeUndefined()
    })

    test(`refused, nothing sent: a batch with a read and then ${route}`, async () => {
      const helper = oldHelper()
      const sequence = [{ action: "apps" }, { action: route, ...CALLS[route][1] }]
      const r = await call({ action: "batch", sequence, stopOnError: false })
      expect(helper.work()).toEqual([])
      expect(r.content).toContain("this call did nothing")
    })
  }

  test("a refused input makes no lease, and a read makes one", async () => {
    const helper = oldHelper()
    const lease = join(leaseDirForSocket(sock), String(process.pid))
    await call(KEY)
    expect(helper.requests).toEqual(["ping"])
    expect(existsSync(lease)).toBe(false)
    await call({ action: "apps" })
    expect(existsSync(lease)).toBe(true)
  })

  test("refused, nothing sent: perms with a prompt, alone and in a batch", async () => {
    const helper = oldHelper()
    const perms = { action: "perms", prompt: true }
    for (const input of [perms, { action: "batch", sequence: [{ action: "apps" }, perms] }]) {
      expect((await call(input)).content).toContain("this call did nothing")
    }
    expect(helper.work()).toEqual([])
    expect((await call({ action: "perms", prompt: false })).is_error).toBe(false)
    expect(helper.work()).toEqual(["perms"])
  })

  test("the transport refuses each input route, inputSession and an unknown route", async () => {
    const sent: string[] = []
    const fetch = readsOnly(async (route) => {
      sent.push(route)
      return { status: 200, body: {} }
    }, "refused")
    for (const route of [...INPUTS, "inputSession", "aNewRoute", "batch", "wait"]) {
      expect(await fetch(route, {}).catch((e: Error) => e.message), route).toBe("refused")
    }
    for (const prompt of [true, 1, "yes", null]) {
      expect(await fetch("perms", { prompt }).catch((e: Error) => e.message)).toBe("refused")
    }
    expect(sent).toEqual([])
    await fetch("apps")
    expect(sent).toEqual(["apps"])
  })

  test("a batch: no input after an older helper replaced the first one during a wait", async () => {
    const older = Bun.spawn(["sleep", "60"])
    cleanups.push(() => older.kill())
    const helper = oldHelper({ helperVersion: HELPER_VERSION }, async (route) => {
      if (route !== "find") return undefined
      Object.assign(helper.ping, { helperVersion: HELPER_VERSION - 1, pid: older.pid })
      return Response.json({ matches: [{ el: "e1", bbox: [0, 0, 1, 1], center: [0, 0] }] })
    })
    const sequence = [
      { action: "wait", for: "element", role: "AXButton" },
      { action: "type", text: "hello" },
    ]
    const r = await call({ action: "batch", sequence })
    expect(helper.requests).toContain("find")
    expect(helper.requests).not.toContain("type")
    expect(r.is_error).toBe(true)
  })

  test("a batch: another pid of the same version also stops it, with stopOnError false", async () => {
    const helper = oldHelper({ helperVersion: HELPER_VERSION }, async (route) => {
      if (route === "apps") helper.ping.pid = 99_999_999
      return undefined
    })
    const sequence = [{ action: "apps" }, KEY, { action: "windows" }]
    const r = await call({ action: "batch", sequence, stopOnError: false })
    expect(helper.requests).toEqual(["ping", "ping", "apps", "ping"])
    expect(r.content).toContain("helper_changed")
    expect(r.infraError).toBeUndefined()
  })

  test("a batch with two inputs pings one time before its first input", async () => {
    const helper = oldHelper({ helperVersion: HELPER_VERSION })
    const r = await call({ action: "batch", sequence: [{ action: "apps" }, KEY, KEY] })
    expect(r.is_error).toBe(false)
    const input = ["inputSession", "key", "key", "inputSession"]
    expect(helper.requests).toEqual(["ping", "ping", "apps", "ping", ...input])
  })

  test("a helper with no password redaction gets no read", async () => {
    const helper = oldHelper({ helperVersion: MIN_READ_VERSION - 1 })
    expect((await call({ action: "focused" })).content).toContain("this call did nothing")
    expect(helper.work()).toEqual([])
    expect(helper.proc.signalCode).toBeNull()
  })
})

describe("a restart needs a binary that is as good", () => {
  const info = (helperVersion: number) => ({ protocol: HELPER_PROTOCOL, helperVersion })
  const good = () => true
  const notGood = () => false

  test("canRestart: the same file, or a good disk, and never a newer helper", () => {
    const binary = binaryIdentityOf(bin)
    if (binary === undefined) throw new Error("no binary")
    const other = { ...binary, mtime: binary.mtime + 5 }
    expect(canRestart({ ...info(HELPER_VERSION), binary }, binary, notGood)).toBe(true)
    expect(canRestart({ ...info(HELPER_VERSION), binary: other }, binary, notGood)).toBe(false)
    expect(canRestart({ ...info(HELPER_VERSION - 1), binary }, binary, notGood)).toBe(false)
    expect(canRestart(info(HELPER_VERSION), undefined, notGood)).toBe(false)
    expect(canRestart(info(HELPER_VERSION - 1), binary, good)).toBe(true)
    expect(canRestart({}, binary, good)).toBe(true)
    expect(canRestart(info(HELPER_VERSION + 1), binary, good)).toBe(false)
    expect(canRestart({ protocol: HELPER_PROTOCOL + 1 }, binary, good)).toBe(false)
  })

  test("recover after a capture_timeout: no stop of a helper that the disk cannot replace", async () => {
    const helper = oldHelper()
    const starts: string[] = []
    const recover = () =>
      recoverWithDeps(
        {
          trigger: { type: "tool", name: "Computer", input: { action: "screenshot" } },
          infraError: "capture_timeout",
          packageDir: pkg,
        } as unknown as ToolRecoveryContext,
        {
          env,
          lease: false,
          spawnDaemon: (b) => {
            starts.push(b)
            helper.ping.pid = 99_999_999
          },
        },
      )
    const refused = await recover()
    await Bun.sleep(50)
    expect(refused.recovered).toBe(false)
    expect(refused.detail).toContain("refused to stop daemon")
    expect(helper.proc.signalCode).toBeNull()
    expect(starts).toEqual([])

    // The live version 7 has no stamp. It runs the file on the disk, so the recovery stays.
    Object.assign(helper.ping, { helperVersion: HELPER_VERSION, binary: binaryIdentityOf(bin) })
    expect(await recover()).toMatchObject({ recovered: true })
    expect(helper.proc.signalCode).toBe("SIGTERM")
    expect(starts).toEqual([bin])
  })

  /** Run `cud restart` on the private socket. The "binary" is a script that ends at once. */
  async function restart(...args: string[]): Promise<{ code: number; err: string }> {
    const cud = join(import.meta.dir, "..", "bin", "cud.ts")
    const child = Bun.spawn([process.execPath, "run", cud, "restart", ...args], {
      env: { ...process.env, ...env, CUD_HELPER: bin },
      stdout: "pipe",
      stderr: "pipe",
    })
    return { err: await new Response(child.stderr).text(), code: await child.exited }
  }

  test("cud restart: refused with an old binary, and --force skips the check", async () => {
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    const helper = oldHelper()
    const refused = await restart()
    await Bun.sleep(50)
    expect(refused.code).toBe(1)
    expect(refused.err).toContain("was not stopped")
    expect(refused.err).toContain("cud build --if-needed")
    expect(helper.proc.signalCode).toBeNull()

    await restart("--force")
    await helper.proc.exited
    expect(helper.proc.signalCode).toBe("SIGTERM")
  }, 20_000)

  test("cud restart: refused also when the helper is slow to answer the first ping", async () => {
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    let pings = 0
    const helper = oldHelper({}, async () => {
      pings++
      if (pings === 1) await Bun.sleep(PING_TIMEOUT_MS + 500)
      return undefined
    })
    const r = await restart()
    await Bun.sleep(50)
    expect(helper.proc.signalCode).toBeNull()
    expect(r.code).toBe(1)
    expect(r.err).toContain("was not stopped")
  }, 20_000)

  test("cud restart: a helper that answers no ping is still stopped", async () => {
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    let pings = 0
    const helper = oldHelper({}, async () => {
      pings++
      if (pings <= 2) await Bun.sleep(PING_TIMEOUT_MS + 500)
      return undefined
    })
    const lock = JSON.stringify({ pid: helper.proc.pid, startTime: Date.now() })
    writeFileSync(daemonLockPathFor(sock), lock)
    await restart()
    await helper.proc.exited
    expect(helper.proc.signalCode).toBe("SIGTERM")
  }, 20_000)

  test("cud restart: a good stamp permits the stop", async () => {
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    stamp()
    const helper = oldHelper()
    await restart()
    await helper.proc.exited
    expect(helper.proc.signalCode).toBe("SIGTERM")
    expect(readFileSync(stampPath(bin), "utf8")).toContain(hashFile(bin))
  }, 20_000)
})
