/**
 * Tests of review M3: a protocol-2 helper from another build holds the socket.
 * The helper `ping` gives the identity of its own binary file (resolved path,
 * size, mtime). `ensureDaemon` compares it with the binary that it would
 * start, and replaces a helper that differs or gives no identity. All daemon
 * effects are fakes: no daemon runs and no process gets a signal.
 *
 * @module lib/binary-identity.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { runWithDeps } from "../handlers/computer.ts"

import {
  ABSENT,
  type BinaryIdentity,
  binaryIdentityOf,
  type EnsureDeps,
  ensureDaemon,
  HELPER_PROTOCOL,
  HELPER_VERSION,
  judgePing,
  MTIME_TOLERANCE_S,
  type PingInfo,
  parsePing,
} from "./client.ts"
import { extractHelper } from "./embedded-helper.ts"
import type { TUIContext } from "./types.ts"

/** The binary that the fake handler would start. */
const BIN: BinaryIdentity = {
  path: "/pkg/native/build/ComputerUseHelper",
  size: 1000,
  mtime: 1_790_000_000.25,
}

/** The same file one second later (a rebuild, an extract, or a `touch`). */
const NEWER: BinaryIdentity = { ...BIN, mtime: BIN.mtime + 1 }

/**
 * A fake helper world. `answer` is the helper on the socket (null: none).
 * A spawn starts a helper that gives `spawned`.
 */
function world(answer: PingInfo | null, spawned: PingInfo) {
  const state = {
    answer,
    alive: answer !== null,
    kills: [] as Array<{ pid: number; signal: string }>,
    spawns: 0,
  }
  const deps: EnsureDeps = {
    sock: "/x.sock",
    socketExists: () => true,
    wait: async () => {},
    probe: async () => (state.answer === null ? ABSENT : { kind: "answer", info: state.answer }),
    spawn: () => {
      state.spawns++
      state.answer = spawned
      state.alive = true
    },
    kill: (pid, signal) => {
      state.kills.push({ pid, signal })
      state.answer = null
      state.alive = false
    },
    isPidAlive: () => state.alive,
    selfPid: 1000,
    attempts: 3,
    stopTimeoutMs: 500,
    killTimeoutMs: 100,
    binary: BIN,
    diskGood: () => true,
    oldBinaries: new Set(),
  }
  return { state, deps }
}

/**
 * A current helper (protocol {@link HELPER_PROTOCOL}, helperVersion {@link HELPER_VERSION}) that
 * started from `binary`. With no `binary`: an older build with no identity
 * and no helperVersion.
 */
function helper(pid: number, binary?: BinaryIdentity): PingInfo {
  return binary === undefined
    ? { protocol: HELPER_PROTOCOL, pid }
    : { protocol: HELPER_PROTOCOL, helperVersion: HELPER_VERSION, pid, binary }
}

describe("M3: ensureDaemon compares the binary identity", () => {
  test("the same binary is kept: no kill, no spawn", async () => {
    const { state, deps } = world(helper(111, BIN), helper(222, BIN))
    expect(await ensureDaemon(deps)).toEqual({ ok: true })
    expect(state.kills).toEqual([])
    expect(state.spawns).toBe(0)
  })

  test("a different mtime is another build: SIGTERM to the ping pid, then one spawn", async () => {
    const { state, deps } = world(helper(111, BIN), helper(222, NEWER))
    deps.binary = NEWER
    expect(await ensureDaemon(deps)).toEqual({ ok: true })
    expect(state.kills).toEqual([{ pid: 111, signal: "SIGTERM" }])
    expect(state.spawns).toBe(1)
  })

  test("the same path with another size, or a later mtime, is another build", async () => {
    for (const other of [
      { ...BIN, size: BIN.size + 1 },
      { ...BIN, mtime: BIN.mtime + 60 },
    ]) {
      const { state, deps } = world(helper(111, other), helper(222, BIN))
      expect(await ensureDaemon(deps)).toEqual({ ok: true })
      expect(state.kills).toEqual([{ pid: 111, signal: "SIGTERM" }])
      expect(state.spawns).toBe(1)
    }
  })

  test("N1: another path with an older mtime and the same helperVersion is kept", async () => {
    const other = { ...BIN, path: "/old/native/build/ComputerUseHelper", mtime: BIN.mtime - 60 }
    const { state, deps } = world(helper(111, other), helper(222, BIN))
    expect(await ensureDaemon(deps)).toEqual({ ok: true })
    expect(state.kills).toEqual([])
    expect(state.spawns).toBe(0)
  })

  test("another path with the same or a newer mtime is kept (no ping-pong of 2 checkouts)", async () => {
    for (const mtime of [BIN.mtime, BIN.mtime + 60]) {
      const other = { ...BIN, path: "/other/native/build/ComputerUseHelper", mtime }
      const { state, deps } = world(helper(111, other), helper(222, BIN))
      expect(await ensureDaemon(deps)).toEqual({ ok: true })
      expect(state.kills).toEqual([])
      expect(state.spawns).toBe(0)
    }
  })

  test("a mtime difference under the tolerance is the same file", async () => {
    const near = { ...BIN, mtime: BIN.mtime + MTIME_TOLERANCE_S / 10 }
    const { state, deps } = world(helper(111, near), helper(222, BIN))
    expect(await ensureDaemon(deps)).toEqual({ ok: true })
    expect(state.kills).toEqual([])
  })

  test("a protocol-2 ping with no binary and no helperVersion is an older build and is replaced", async () => {
    const { state, deps } = world(helper(111), helper(222, BIN))
    expect(await ensureDaemon(deps)).toEqual({ ok: true })
    expect(state.kills).toEqual([{ pid: 111, signal: "SIGTERM" }])
    expect(state.spawns).toBe(1)
  })

  test("the stop error names the two binaries, not the protocol", async () => {
    const { state, deps } = world(helper(111, BIN), helper(222, NEWER))
    deps.binary = NEWER
    deps.kill = (pid, signal) => {
      state.kills.push({ pid, signal })
    }
    const r = await ensureDaemon(deps)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.header).toBe("old helper")
    expect(r.error).toContain("a computer-use helper from another build")
    expect(r.error).toContain(`${BIN.path} (1000 bytes, mtime ${BIN.mtime})`)
    expect(r.error).toContain(`this plugin starts ${NEWER.path} (1000 bytes, mtime ${NEWER.mtime})`)
    expect(r.error).toContain("did not stop after SIGTERM and SIGKILL (pid 111)")
    expect(r.error).not.toContain("needs protocol")
    expect(state.spawns).toBe(0)
  })

  test("no kill loop: a spawned helper that still differs gives a clear error, one kill in 2 calls", async () => {
    let nextPid = 201
    const { state, deps } = world(helper(111), helper(0))
    deps.spawn = () => {
      state.spawns++
      state.answer = helper(nextPid++, { ...BIN, mtime: 5 })
    }
    const r1 = await ensureDaemon(deps)
    const r2 = await ensureDaemon(deps)
    expect(state.kills).toEqual([{ pid: 111, signal: "SIGTERM" }])
    expect(state.spawns).toBe(1)
    for (const r of [r1, r2]) {
      expect(r.ok).toBe(false)
      if (r.ok) continue
      expect(r.header).toBe("old helper")
      expect(r.error).toContain("does not give the binary that this plugin starts")
      expect(r.error).toContain(`expected ${BIN.path} (1000 bytes, mtime ${BIN.mtime})`)
      expect(r.error).toContain("Quit the ComputerUseHelper process (Activity Monitor)")
      expect(r.error).not.toContain("needs protocol")
    }
  })

  test("a changed binary (new identity) is tried again after a mismatch", async () => {
    let nextPid = 201
    const { state, deps } = world(helper(111), helper(0))
    deps.spawn = () => {
      state.spawns++
      state.answer = helper(nextPid++, { ...BIN, mtime: 5 })
    }
    expect((await ensureDaemon(deps)).ok).toBe(false)
    deps.binary = NEWER
    deps.spawn = () => {
      state.spawns++
      state.answer = helper(nextPid++, NEWER)
    }
    expect(await ensureDaemon(deps)).toEqual({ ok: true })
    expect(state.kills.map((k) => k.pid)).toEqual([111, 201])
    expect(state.spawns).toBe(2)
  })

  test("with no binary to compare (the file cannot be read), an older helper is refused, not stopped", async () => {
    const { state, deps } = world(helper(111), helper(222))
    delete deps.binary
    deps.diskGood = () => false
    expect(await ensureDaemon(deps)).toMatchObject({ ok: false, header: "old helper" })
    expect(state.kills).toEqual([])
    expect(state.spawns).toBe(0)
  })

  test("an old protocol still gives the protocol text", async () => {
    const { state, deps } = world({ protocol: 1, pid: 111, binary: BIN }, helper(222, BIN))
    deps.kill = () => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" })
    }
    const r = await ensureDaemon(deps)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.error).toContain(
      "an old computer-use helper (protocol 1, this plugin needs protocol 3)",
    )
    expect(state.spawns).toBe(0)
  })

  test("a helper with no helperVersion after the spawn gives the rebuild hint, no second kill", async () => {
    let nextPid = 201
    const { state, deps } = world(helper(111), helper(0))
    deps.binary = NEWER
    deps.spawn = () => {
      state.spawns++
      state.answer = helper(nextPid++)
    }
    deps.oldBinaryHint = "Build the helper again."
    const r1 = await ensureDaemon(deps)
    const r2 = await ensureDaemon(deps)
    expect(state.kills.map((k) => k.pid)).toEqual([111])
    for (const r of [r1, r2]) {
      expect(r.ok).toBe(false)
      if (r.ok) continue
      expect(r.error).toBe(
        `the computer-use helper answers with no helperVersion, but this plugin ships helperVersion ${HELPER_VERSION}. The helper binary is older than the plugin. Build the helper again.`,
      )
    }
  })
})

describe("M3 and N1: judgePing, one test for each rule", () => {
  const V = HELPER_VERSION
  const OTHER: BinaryIdentity = { ...BIN, path: "/other/native/build/ComputerUseHelper" }

  test("a: no protocol, or a lower protocol, is replaced", () => {
    expect(judgePing({ helperVersion: V, binary: BIN }, 2, BIN, V)).toBe("protocol")
    expect(judgePing({ protocol: 1, helperVersion: V, binary: BIN }, 2, BIN, V)).toBe("protocol")
    expect(judgePing({ protocol: 1 }, 2)).toBe("protocol")
  })

  test("b: a higher protocol is kept, also with a lower helperVersion or a rebuild", () => {
    expect(judgePing({ protocol: 3, binary: NEWER }, 2, BIN, V)).toBe("ok")
    expect(judgePing({ protocol: 3, helperVersion: 1, binary: BIN }, 2, BIN, V)).toBe("ok")
  })

  test("c: no helperVersion reads as 0", () => {
    expect(judgePing({ protocol: 2, binary: BIN }, 2, BIN, 1)).toBe("old-version")
    expect(judgePing({ protocol: 2, binary: BIN }, 2, BIN, 0)).toBe("ok")
    expect(judgePing({ protocol: 2 }, 2, BIN, V)).toBe("old-version")
  })

  test("d: a lower helperVersion is replaced, at any path and mtime", () => {
    for (const binary of [BIN, OTHER, { ...OTHER, mtime: BIN.mtime + 600 }]) {
      expect(judgePing({ protocol: 2, helperVersion: V - 1, binary }, 2, BIN, V)).toBe(
        "old-version",
      )
    }
  })

  test("e: a higher helperVersion is kept, at any path and mtime", () => {
    for (const binary of [BIN, NEWER, { ...OTHER, mtime: BIN.mtime - 600 }]) {
      expect(judgePing({ protocol: 2, helperVersion: V + 1, binary }, 2, BIN, V)).toBe("ok")
    }
  })

  test("f: the same version at the same path with another size or mtime is replaced", () => {
    expect(judgePing({ protocol: 2, helperVersion: V, binary: BIN }, 2, NEWER, V)).toBe(
      "other-build",
    )
    const bigger = { ...BIN, size: BIN.size + 1 }
    expect(judgePing({ protocol: 2, helperVersion: V, binary: bigger }, 2, BIN, V)).toBe(
      "other-build",
    )
    expect(judgePing({ protocol: 2, helperVersion: V, binary: BIN }, 2, BIN, V)).toBe("ok")
  })

  test("g: the same version at another path is kept, older or newer mtime", () => {
    for (const mtime of [BIN.mtime - 600, BIN.mtime, BIN.mtime + 600]) {
      const binary = { ...OTHER, mtime }
      expect(judgePing({ protocol: 2, helperVersion: V, binary }, 2, BIN, V)).toBe("ok")
    }
  })

  test("with no binary to compare, the version still counts", () => {
    expect(judgePing({ protocol: 2 }, 2)).toBe("old-version")
    expect(judgePing({ protocol: 2, helperVersion: V - 1 }, 2, undefined, V)).toBe("old-version")
    expect(judgePing({ protocol: 2, helperVersion: V, binary: BIN }, 2, undefined, V)).toBe("ok")
  })

  test("the default version is HELPER_VERSION", () => {
    expect(HELPER_VERSION).toBe(11)
    expect(judgePing({ protocol: 2, helperVersion: 3, binary: BIN }, 2, BIN)).toBe("old-version")
    expect(judgePing({ protocol: 2, helperVersion: 10, binary: BIN }, 2, BIN)).toBe("old-version")
    expect(judgePing({ protocol: 2, helperVersion: 11, binary: BIN }, 2, BIN)).toBe("ok")
  })

  test("a helper with no human detector is refused, also when the binary cannot be read", () => {
    const before = { protocol: 2, helperVersion: 5 }
    expect(judgePing(before, HELPER_PROTOCOL, undefined)).toBe("protocol")
    expect(judgePing({ ...before, binary: BIN }, HELPER_PROTOCOL, BIN)).toBe("protocol")
  })
})

describe("M3: parsePing reads the binary field", () => {
  test("a full field is read", () => {
    const body = { ok: true, protocol: 2, pid: 9, binary: { ...BIN, extra: 1 } }
    expect(parsePing({ status: 200, body })).toEqual({ protocol: 2, pid: 9, binary: BIN })
  })

  test("N1: helperVersion is read when it is a number", () => {
    const body = { ok: true, protocol: 2, helperVersion: 3, pid: 9 }
    expect(parsePing({ status: 200, body })).toEqual({ protocol: 2, helperVersion: 3, pid: 9 })
    const bad = { ok: true, protocol: 2, helperVersion: "3", pid: 9 }
    expect(parsePing({ status: 200, body: bad })).toEqual({ protocol: 2, pid: 9 })
  })

  test("a field with a missing or wrong part is ignored", () => {
    for (const binary of [null, "x", { path: "/a", size: 1 }, { path: 1, size: 1, mtime: 1 }]) {
      expect(parsePing({ status: 200, body: { protocol: 2, pid: 9, binary } })).toEqual({
        protocol: 2,
        pid: 9,
      })
    }
  })
})

describe("M3: binaryIdentityOf", () => {
  let dir = ""
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "cu-bid-")))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  test("a file: the real path, the size, and the mtime in seconds", () => {
    const file = join(dir, "ComputerUseHelper")
    writeFileSync(file, "12345")
    utimesSync(file, 1_700_000_000, 1_700_000_000.5)
    expect(binaryIdentityOf(file)).toEqual({ path: file, size: 5, mtime: 1_700_000_000.5 })
  })

  test("a symlink gives the identity of its target", () => {
    const file = join(dir, "ComputerUseHelper")
    writeFileSync(file, "12345")
    const link = join(dir, "link")
    symlinkSync(file, link)
    expect(binaryIdentityOf(link)?.path).toBe(file)
  })

  test("a missing file gives undefined", () => {
    expect(binaryIdentityOf(join(dir, "missing"))).toBeUndefined()
  })

  test("the injected file calls are used", () => {
    const id = binaryIdentityOf("/a", {
      realpath: () => "/real/a",
      stat: () => ({ size: 3, mtimeMs: 1500 }),
    })
    expect(id).toEqual({ path: "/real/a", size: 3, mtime: 1.5 })
  })
})

describe("M3: the handler passes the identity of the binary that it starts", () => {
  test("CUD_HELPER (the extract path) is the compared file", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "cu-bid-handler-")))
    try {
      const file = join(dir, "MyHelper")
      writeFileSync(file, "abc")
      const seen: { binary?: BinaryIdentity } = {}
      await runWithDeps(
        {
          trigger: { type: "tool", name: "Computer", input: { action: "ping" } },
          packageDir: "/pkg",
          cwd: "/work",
        } as unknown as TUIContext,
        {
          socketFetch: async () => ({ status: 200, body: {} }),
          extract: (d) => extractHelper(d, { env: { CUD_HELPER: file }, cache: new Map() }),
          ensure: async (d) => {
            seen.binary = d.binary
            return { ok: true }
          },
        },
      )
      expect(seen.binary).toEqual(binaryIdentityOf(file))
      expect(seen.binary?.path).toBe(file)
      expect(seen.binary?.size).toBe(3)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("M3: the Swift side", () => {
  const src = (name: string) =>
    readFileSync(join(import.meta.dir, "..", "native", "Sources", name), "utf8")

  test("ping adds the binary field and gives protocol 3", () => {
    const router = src("Router.swift")
    expect(router).toContain("static let protocolVersion = 3")
    expect(router).toContain('info["binary"] = binary')
    expect(router).toContain('"path": resolved, "size": size, "mtime": mtime.timeIntervalSince1970')
  })

  test("N1: ping gives helperVersion, the same number as HELPER_VERSION", () => {
    const router = src("Router.swift")
    expect(router).toContain(`static let helperVersion = ${HELPER_VERSION}`)
    expect(router).toContain('"helperVersion": helperVersion')
    expect(src("SelfTest.swift")).toContain(`"ping gives helperVersion ${HELPER_VERSION}"`)
  })

  test("the daemon reads the identity at start, and the selftest checks it", () => {
    expect(src("main.swift")).toContain("HelperBinary.identity == nil")
    expect(src("SelfTest.swift")).toContain("binaryChecks(ping.json")
  })
})
