/**
 * Tests for `LockStatus` handler.
 *
 * The status-inference logic (`annotate`) is exercised in isolation :
 * status verdict = what the live acquirer would also conclude : and the
 * action functions (`runList`, `runInspect`, `runClearStale`, `runClear`)
 * are exercised end-to-end with controlled disk state under a tmp dir.
 *
 * The default export adapter (`TUIContext` → action) is exercised via a
 * smoke test that builds a synthetic context and asserts the result kind
 * + content shape.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import {
  buildHolder,
  type LockHolder,
  lockPathFor,
  parseHolder,
  serializeHolder,
} from "../lib/file-lock.ts"
import type { TUIContext } from "../lib/host-types.ts"

import lockStatusHandler, {
  annotate,
  type RunDeps,
  runClear,
  runClearStale,
  runInspect,
  runList,
} from "./lock_status.ts"

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lock-status-test-"))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

// Shared deps factory : `pidAlive` returns true unless we override.
function deps(over: Partial<RunDeps> = {}): RunDeps {
  return {
    cwd: dir,
    hostname: () => "ourhost",
    staleAfterMs: 60_000,
    pidAlive: () => true,
    now: () => 2_000_000,
    ...over,
  }
}

function writeLock(filePath: string, h: Partial<LockHolder> = {}): LockHolder {
  const holder: LockHolder = {
    ...buildHolder({
      sessionId: h.sessionId ?? "owner",
      tool: h.tool ?? "Edit",
      filePath,
      host: h.host ?? "ourhost",
      now: () => h.acquiredAtMs ?? 1_000_000,
    }),
    pid: h.pid ?? 11111,
    ...h,
  }
  writeFileSync(lockPathFor(filePath), serializeHolder(holder))
  return holder
}

/** Write raw text as the lock file. `mtimeMs` is on the scale of the test clock. */
function writeRawLock(filePath: string, text: string, mtimeMs: number): void {
  const mtime = new Date(mtimeMs)
  writeFileSync(lockPathFor(filePath), text)
  utimesSync(lockPathFor(filePath), mtime, mtime)
}

// ---------------------------------------------------------------------------
// annotate
// ---------------------------------------------------------------------------

describe("annotate", () => {
  it("held: same-host alive PID, recent", () => {
    const h = buildHolder({
      sessionId: "x",
      tool: "Edit",
      filePath: "/x",
      host: "ourhost",
      now: () => 1_999_000,
    })
    const a = annotate(
      { lockPath: "/x.locked", filePath: "/x", holder: h },
      "ourhost",
      60_000,
      () => true,
      () => 2_000_000,
    )
    expect(a.status).toBe("held")
    expect(a.ageMs).toBe(1000)
  })

  it("stale-pid: same-host but pid gone", () => {
    const h = buildHolder({
      sessionId: "x",
      tool: "Edit",
      filePath: "/x",
      host: "ourhost",
      now: () => 1_999_000,
    })
    const a = annotate(
      { lockPath: "/x.locked", filePath: "/x", holder: h },
      "ourhost",
      60_000,
      () => false,
      () => 2_000_000,
    )
    expect(a.status).toBe("stale-pid")
    expect(a.reason).toMatch(/not alive/)
  })

  it("stale-time: same-host, alive PID, but old", () => {
    const h = buildHolder({
      sessionId: "x",
      tool: "Edit",
      filePath: "/x",
      host: "ourhost",
      now: () => 1,
    })
    const a = annotate(
      { lockPath: "/x.locked", filePath: "/x", holder: h },
      "ourhost",
      60_000,
      () => true,
      () => 2_000_000,
    )
    expect(a.status).toBe("stale-time")
    expect(a.reason).toMatch(/old/)
  })

  it("cross-host: different host, recent : held but unprobed", () => {
    const h = buildHolder({
      sessionId: "x",
      tool: "Edit",
      filePath: "/x",
      host: "elsewhere",
      now: () => 1_999_000,
    })
    const a = annotate(
      { lockPath: "/x.locked", filePath: "/x", holder: h },
      "ourhost",
      60_000,
      () => false, // even pidAlive=false: cross-host doesn't probe
      () => 2_000_000,
    )
    expect(a.status).toBe("cross-host")
  })

  it("cross-host stale-time: different host, old", () => {
    const h = buildHolder({
      sessionId: "x",
      tool: "Edit",
      filePath: "/x",
      host: "elsewhere",
      now: () => 1,
    })
    const a = annotate(
      { lockPath: "/x.locked", filePath: "/x", holder: h },
      "ourhost",
      60_000,
      () => true,
      () => 2_000_000,
    )
    expect(a.status).toBe("stale-time")
    expect(a.reason).toMatch(/elsewhere/)
  })

  it("corrupt: holder=null", () => {
    const a = annotate(
      { lockPath: "/x.locked", filePath: "/x", holder: null },
      "ourhost",
      60_000,
      () => true,
      () => 2_000_000,
    )
    expect(a.status).toBe("corrupt")
    expect(a.ageMs).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// runList
// ---------------------------------------------------------------------------

describe("runList", () => {
  it("empty dir → no locks", () => {
    const r = runList({ action: "list", format: "text" }, deps())
    expect(r.is_error).toBeFalsy()
    expect(r.content).toMatch(/No locks/)
  })

  it("returns text rendering with status badges by default", () => {
    const f = join(dir, "a.txt")
    writeLock(f, { sessionId: "owner", host: "ourhost" })
    const r = runList({ action: "list", format: "text" }, deps())
    expect(r.content).toContain(f)
    expect(r.content).toMatch(/held|stale|corrupt|cross-host/)
  })

  it("format=json returns parseable JSON in `content`", () => {
    const f = join(dir, "b.txt")
    writeLock(f, { sessionId: "owner", host: "ourhost" })
    const r = runList({ action: "list", format: "json" }, deps())
    const parsed = JSON.parse(r.content) as { count: number; locks: unknown[] }
    expect(parsed.count).toBe(1)
    expect(parsed.locks).toHaveLength(1)
    // display is still ANSI text : distinct from content.
    expect(r.display).not.toBe(r.content)
  })

  it("returns is_error when path doesn't exist", () => {
    const r = runList({ action: "list", path: "/no/such/path/xyz", format: "text" }, deps())
    expect(r.is_error).toBe(true)
    expect(r.content).toMatch(/does not exist/)
  })

  it("classifies locks by status across the listing", () => {
    const aliveSameHost = join(dir, "alive.txt")
    const deadSameHost = join(dir, "dead.txt")
    const oldSameHost = join(dir, "old.txt")
    const elsewhere = join(dir, "elsewhere.txt")
    const corruptFile = join(dir, "corrupt.txt")
    const partialFile = join(dir, "partial.txt")
    writeLock(aliveSameHost, { pid: 1001, host: "ourhost", acquiredAtMs: 1_999_000 })
    writeLock(deadSameHost, { pid: 1002, host: "ourhost", acquiredAtMs: 1_999_000 })
    writeLock(oldSameHost, { pid: 1003, host: "ourhost", acquiredAtMs: 1 })
    writeLock(elsewhere, { pid: 1004, host: "elsewhere", acquiredAtMs: 1_999_000 })
    writeRawLock(corruptFile, '{"v":1,', 1000)
    writeRawLock(partialFile, '{"v":1,', 1_999_000)

    const r = runList(
      { action: "list", format: "json" },
      deps({
        pidAlive: (pid) => pid !== 1002, // 1002 dead, 1001/1003/1004 alive
      }),
    )
    expect(r.is_error).toBeFalsy()
    const parsed = JSON.parse(r.content) as {
      locks: Array<{ filePath: string; status: string }>
    }
    const byPath = new Map(parsed.locks.map((l) => [l.filePath, l.status]))
    expect(byPath.get(aliveSameHost)).toBe("held")
    expect(byPath.get(deadSameHost)).toBe("stale-pid")
    expect(byPath.get(oldSameHost)).toBe("stale-time")
    expect(byPath.get(elsewhere)).toBe("cross-host")
    expect(byPath.get(corruptFile)).toBe("corrupt")
    expect(byPath.get(partialFile)).toBe("in-progress")
  })

  it("an incomplete lock with an mtime in the future is in progress, with age 0", () => {
    const f = join(dir, "future.txt")
    writeRawLock(f, "", 9_000_000)
    const r = runList({ action: "list", format: "json" }, deps())
    const parsed = JSON.parse(r.content) as { locks: Array<{ status: string; ageMs: number }> }
    expect(parsed.locks).toEqual([expect.objectContaining({ status: "in-progress", ageMs: 0 })])
  })

  it("lists a folder with the lock name, and the locks in it", () => {
    const folder = join(dir, "folder.txt")
    mkdirSync(lockPathFor(folder))
    const inner = join(lockPathFor(folder), "inner.txt")
    writeLock(inner, { acquiredAtMs: 1_999_000 })
    const r = runList({ action: "list", format: "json" }, deps())
    const parsed = JSON.parse(r.content) as {
      locks: Array<{ filePath: string; status: string }>
    }
    expect(parsed.locks.map((l) => [l.filePath, l.status])).toEqual([
      [folder, "unreadable"],
      [inner, "held"],
    ])
  })
})

// ---------------------------------------------------------------------------
// Core record format
// ---------------------------------------------------------------------------

// The package exports of core have no path to its lock code. So this is a
// literal copy of a record that core `buildHolder` + `serializeHolder` write.
const CORE_START_MS = 1_500_000
const CORE_RECORD = {
  v: 1,
  harness: "minimal-agent",
  sessionId: "18e1e9e6-0000-4000-8000-000000000000",
  pid: 12345,
  host: "ourhost",
  tool: "Edit",
  callId: "toolu_01abc",
  filePath: "/abs/foo.ts",
  acquiredAt: "1970-01-01T00:00:00.001Z",
  acquiredAtMs: 1,
  token: "5f0c0000-0000-4000-8000-000000000000",
  pidStartMs: CORE_START_MS,
}

describe("core record format", () => {
  function statusOf(
    over: Record<string, unknown>,
    alive: boolean,
    startMs: number | null,
    zombie = false,
  ): { status: string; reason?: string } {
    const holder = parseHolder(`${JSON.stringify({ ...CORE_RECORD, ...over })}\n`)
    expect(holder).not.toBeNull()
    return annotate(
      { lockPath: "/abs/foo.ts.locked", filePath: "/abs/foo.ts", holder },
      "ourhost",
      60_000,
      () => alive,
      () => 2_000_000,
      () => startMs,
      () => zombie,
    )
  }

  it("parses to the same fields", () => {
    expect(parseHolder(`${JSON.stringify(CORE_RECORD)}\n`)).toEqual(CORE_RECORD)
  })

  it("rejects a wrong type of token or pidStartMs, as core does", () => {
    expect(parseHolder(JSON.stringify({ ...CORE_RECORD, token: 1 }))).toBeNull()
    expect(parseHolder(JSON.stringify({ ...CORE_RECORD, token: null }))).toBeNull()
    expect(parseHolder(JSON.stringify({ ...CORE_RECORD, pidStartMs: "1" }))).toBeNull()
  })

  it("an old lock of a live owner is held, up to a start time difference of 2 s", () => {
    expect(statusOf({}, true, CORE_START_MS).status).toBe("held")
    expect(statusOf({}, true, CORE_START_MS + 2000).status).toBe("held")
    expect(statusOf({}, true, CORE_START_MS - 2000).status).toBe("held")
  })

  it("an old lock is held when the start time cannot be read now", () => {
    expect(statusOf({}, true, null).status).toBe("held")
  })

  it("a live pid with a different start time is stale only above the age limit", () => {
    const old = statusOf({ acquiredAtMs: 1 }, true, CORE_START_MS + 2001)
    expect(old.status).toBe("stale-pid")
    expect(old.reason).toMatch(/different process/)
    // At the limit (60 s) the lock is still held. 1 ms later it is stale.
    const at = (acquiredAtMs: number) => statusOf({ acquiredAtMs }, true, CORE_START_MS + 2001)
    expect(at(1_999_000).status).toBe("held")
    expect(at(1_940_000).status).toBe("held")
    expect(at(1_939_999).status).toBe("stale-pid")
  })

  it("a zombie is stale only above the age limit", () => {
    const old = statusOf({}, true, CORE_START_MS, true)
    expect(old.status).toBe("stale-pid")
    expect(old.reason).toMatch(/zombie/)
    expect(statusOf({}, true, null, true).status).toBe("stale-pid")
    expect(statusOf({ acquiredAtMs: 1_999_000 }, true, CORE_START_MS, true).status).toBe("held")
  })

  it("a dead pid is stale at each age", () => {
    expect(statusOf({ acquiredAtMs: 1_999_000 }, false, null).status).toBe("stale-pid")
  })

  it("the age rule applies with pidStartMs null, and on another host", () => {
    expect(statusOf({ pidStartMs: null }, true, CORE_START_MS).status).toBe("stale-time")
    expect(statusOf({ pidStartMs: null, acquiredAtMs: 1_999_000 }, true, 0).status).toBe("held")
    expect(statusOf({ host: "elsewhere" }, true, CORE_START_MS).status).toBe("stale-time")
  })
})

// ---------------------------------------------------------------------------
// runInspect
// ---------------------------------------------------------------------------

describe("runInspect", () => {
  it("absent lock → benign 'No lock at ...' message (not is_error)", () => {
    const f = join(dir, "absent.txt")
    const r = runInspect({ action: "inspect", path: f, format: "text" }, deps())
    expect(r.is_error).toBeFalsy()
    expect(r.content).toMatch(/No lock at/)
  })

  it("text mode: pretty-prints holder", () => {
    const f = join(dir, "i1.txt")
    writeLock(f, { sessionId: "alpha", pid: 12345, host: "ourhost", acquiredAtMs: 1_999_000 })
    const r = runInspect({ action: "inspect", path: f, format: "text" }, deps())
    expect(r.content).toContain("alpha")
    expect(r.content).toContain("12345")
    expect(r.content).toContain("ourhost")
  })

  it("json mode: returns the full annotated holder", () => {
    const f = join(dir, "i2.txt")
    writeLock(f, { sessionId: "beta", pid: 999, host: "ourhost", acquiredAtMs: 1_999_000 })
    const r = runInspect({ action: "inspect", path: f, format: "json" }, deps())
    const parsed = JSON.parse(r.content) as { status: string; holder: LockHolder }
    expect(parsed.status).toBe("held")
    expect(parsed.holder.sessionId).toBe("beta")
  })
})

// ---------------------------------------------------------------------------
// runClearStale
// ---------------------------------------------------------------------------

describe("runClearStale", () => {
  it("removes only stale-pid / stale-time / corrupt; keeps held", () => {
    const aliveF = join(dir, "alive.txt")
    const deadF = join(dir, "dead.txt")
    const oldF = join(dir, "old.txt")
    const corruptF = join(dir, "corrupt.txt")
    writeLock(aliveF, { pid: 1, host: "ourhost", acquiredAtMs: 1_999_000 })
    writeLock(deadF, { pid: 2, host: "ourhost", acquiredAtMs: 1_999_000 })
    writeLock(oldF, { pid: 3, host: "ourhost", acquiredAtMs: 1 })
    writeRawLock(corruptF, '{"v":1,', 1000)

    const r = runClearStale(
      { action: "clear-stale", format: "json" },
      deps({ pidAlive: (pid) => pid === 1 }),
    )
    expect(r.is_error).toBeFalsy()
    const parsed = JSON.parse(r.content) as { removed: number; kept: number }
    expect(parsed.removed).toBe(3)
    expect(parsed.kept).toBe(1)
    expect(existsSync(lockPathFor(aliveF))).toBe(true)
    expect(existsSync(lockPathFor(deadF))).toBe(false)
    expect(existsSync(lockPathFor(oldF))).toBe(false)
    expect(existsSync(lockPathFor(corruptF))).toBe(false)
  })

  it("text mode summarizes counts and per-file results", () => {
    const a = join(dir, "a.txt")
    writeLock(a, { pid: 99999, host: "ourhost" })
    const r = runClearStale(
      { action: "clear-stale", format: "text" },
      deps({ pidAlive: () => false }),
    )
    expect(r.content).toContain("removed: 1")
    expect(r.content).toContain("kept:")
  })

  it("returns is_error when path doesn't exist", () => {
    const r = runClearStale(
      { action: "clear-stale", path: "/no/such/dir-xyz", format: "text" },
      deps(),
    )
    expect(r.is_error).toBe(true)
  })
})

describe("runClearStale : final check before the removal", () => {
  // Root can write in a read-only folder.
  const itAsUser = process.getuid?.() === 0 ? it.skip : it

  function clearStale(over: Partial<RunDeps>) {
    const r = runClearStale({ action: "clear-stale", format: "json" }, deps(over))
    expect(r.is_error).toBeFalsy()
    return JSON.parse(r.content) as {
      removed: number
      kept: number
      keptLocks: Array<{ status: string; reason?: string }>
    }
  }

  /** A `beforeRemove` that puts a different file in place, as a new owner does. */
  function replaceWith(text: string, mtimeMs?: number) {
    return (lockPath: string): void => {
      const next = join(dir, "next.tmp")
      writeFileSync(next, text)
      if (mtimeMs !== undefined) utimesSync(next, new Date(mtimeMs), new Date(mtimeMs))
      renameSync(next, lockPath)
    }
  }

  it("keeps a valid lock that replaced a stale record", () => {
    const f = join(dir, "raced.txt")
    writeLock(f, { pid: 2, acquiredAtMs: 1_999_000, token: "op-1" })
    const fresh = serializeHolder({
      ...buildHolder({ sessionId: "new", tool: "Edit", filePath: f, host: "ourhost" }),
      pid: 1,
      acquiredAtMs: 1_999_500,
      token: "op-2",
    })
    const r = clearStale({ pidAlive: (pid) => pid === 1, beforeRemove: replaceWith(fresh) })
    expect(r).toMatchObject({ removed: 0, kept: 1 })
    expect(r.keptLocks[0]?.status).toBe("held")
    expect(readFileSync(lockPathFor(f), "utf-8")).toBe(fresh)
  })

  it("keeps a valid lock that replaced an old incomplete lock", () => {
    const f = join(dir, "raced.txt")
    writeRawLock(f, '{"v":1,', 1000)
    const fresh = serializeHolder({ ...CORE_RECORD, acquiredAtMs: 1_999_500 })
    const r = clearStale({ readStartTime: () => null, beforeRemove: replaceWith(fresh) })
    expect(r).toMatchObject({ removed: 0, kept: 1 })
    expect(readFileSync(lockPathFor(f), "utf-8")).toBe(fresh)
  })

  it("keeps a new incomplete lock with the same text as the old one", () => {
    const f = join(dir, "raced.txt")
    writeRawLock(f, '{"v":1,', 1000)
    const r = clearStale({ beforeRemove: replaceWith('{"v":1,', 1_999_000) })
    expect(r).toMatchObject({ removed: 0, kept: 1 })
    expect(r.keptLocks[0]?.status).toBe("in-progress")
    expect(existsSync(lockPathFor(f))).toBe(true)
  })

  it("keeps a lock with new text in the same inode and with the same mtime", () => {
    const f = join(dir, "raced.txt")
    const lockPath = lockPathFor(f)
    const mtime = new Date(1_999_000)
    writeLock(f, { pid: 2, acquiredAtMs: 1_999_000, token: "op-1" })
    utimesSync(lockPath, mtime, mtime)
    const before = statSync(lockPath, { bigint: true })
    const r = clearStale({
      pidAlive: (pid) => pid === 1,
      beforeRemove: () => {
        writeLock(f, { pid: 1, acquiredAtMs: 1_999_000, token: "op-2" })
        utimesSync(lockPath, mtime, mtime)
        // Only the text can show the change.
        const after = statSync(lockPath, { bigint: true })
        expect([after.dev, after.ino, after.mtimeNs]).toEqual([
          before.dev,
          before.ino,
          before.mtimeNs,
        ])
      },
    })
    expect(r).toMatchObject({ removed: 0, kept: 1 })
    expect(parseHolder(readFileSync(lockPath, "utf-8"))?.token).toBe("op-2")
  })

  it("does not count a lock that its owner removed", () => {
    writeLock(join(dir, "gone.txt"), { pid: 2, acquiredAtMs: 1_999_000 })
    const r = clearStale({ pidAlive: () => false, beforeRemove: (p) => rmSync(p) })
    expect(r).toMatchObject({ removed: 0, kept: 0 })
  })

  it("calls beforeRemove only for a stale lock, and removes one that did not change", () => {
    const stale = join(dir, "stale.txt")
    writeLock(stale, { pid: 2, acquiredAtMs: 1_999_000 })
    writeLock(join(dir, "held.txt"), { pid: 1, acquiredAtMs: 1_999_000 })
    const seen: string[] = []
    const r = clearStale({ pidAlive: (pid) => pid === 1, beforeRemove: (p) => seen.push(p) })
    expect(seen).toEqual([lockPathFor(stale)])
    expect(r).toMatchObject({ removed: 1, kept: 1 })
  })

  itAsUser("reports a stale lock that it cannot unlink as kept, with the error", () => {
    const sub = join(dir, "readonly")
    mkdirSync(sub)
    writeLock(join(sub, "a.txt"), { pid: 2, acquiredAtMs: 1_999_000 })
    chmodSync(sub, 0o555)
    try {
      const r = clearStale({ pidAlive: () => false })
      expect(r).toMatchObject({ removed: 0, kept: 1 })
      expect(r.keptLocks[0]?.reason).toMatch(/unlink failed/)
    } finally {
      chmodSync(sub, 0o755)
    }
  })
})

// ---------------------------------------------------------------------------
// runClear
// ---------------------------------------------------------------------------

describe("runClear", () => {
  it("removes the lock and reports verdict=OK for stale", () => {
    const f = join(dir, "x.txt")
    writeLock(f, { pid: 99999, host: "ourhost" })
    const r = runClear(
      { action: "clear", path: f, format: "json" },
      deps({ pidAlive: () => false }),
    )
    expect(r.is_error).toBeFalsy()
    expect(existsSync(lockPathFor(f))).toBe(false)
    const parsed = JSON.parse(r.content) as { removed: boolean; verdict: string }
    expect(parsed.removed).toBe(true)
    expect(parsed.verdict).toBe("OK")
  })

  it("clearing a HELD lock reports WARNING verdict (lock still removed)", () => {
    const f = join(dir, "y.txt")
    writeLock(f, { pid: 1, host: "ourhost", acquiredAtMs: 1_999_000 })
    const r = runClear({ action: "clear", path: f, format: "json" }, deps({ pidAlive: () => true }))
    expect(r.is_error).toBeFalsy()
    expect(existsSync(lockPathFor(f))).toBe(false)
    const parsed = JSON.parse(r.content) as { verdict: string }
    expect(parsed.verdict).toMatch(/WARNING/)
  })

  it("absent lock → benign message, not is_error", () => {
    const f = join(dir, "absent.txt")
    const r = runClear({ action: "clear", path: f, format: "text" }, deps())
    expect(r.is_error).toBeFalsy()
    expect(r.content).toMatch(/No lock to clear/)
  })

  it("gives the normal no-lock result when the owner releases during the clear", () => {
    const f = join(dir, "released.txt")
    writeLock(f, { pid: 1, acquiredAtMs: 1_999_000 })
    const r = runClear(
      { action: "clear", path: f, format: "text" },
      deps({
        pidAlive: () => {
          rmSync(lockPathFor(f))
          return true
        },
      }),
    )
    expect(r.is_error).toBeFalsy()
    expect(r.content).toBe(`No lock to clear at ${lockPathFor(f)}`)
  })

  it("keeps a lock file that it cannot read, with an error", () => {
    const f = join(dir, "noread.txt")
    writeLock(f)
    chmodSync(lockPathFor(f), 0o000)
    // Root can read the file: then the lock is stale and goes.
    if (process.getuid?.() === 0) return
    const r = runClear({ action: "clear", path: f, format: "json" }, deps())
    expect(r.is_error).toBe(true)
    expect(r.content).toContain("cannot be read (EACCES)")
    expect(r.content).toContain("It can be a lock of another user of this computer")
    expect(r.content).toContain("Nothing was changed. The user must examine it first.")
    expect(r.content).not.toContain("move or rename")
    expect(existsSync(lockPathFor(f))).toBe(true)
  })

  it("gives a clear error for a folder with the lock name, and keeps it", () => {
    const f = join(dir, "folder.txt")
    mkdirSync(lockPathFor(f))
    const r = runClear({ action: "clear", path: f, format: "text" }, deps())
    expect(r.is_error).toBe(true)
    expect(r.content).toContain(`lock not removed: ${lockPathFor(f)} is a folder`)
    expect(r.content).toContain("Nothing was changed")
    expect(existsSync(lockPathFor(f))).toBe(true)
  })

  it("clearing a recent lock of another host reports WARNING", () => {
    const f = join(dir, "remote.txt")
    writeLock(f, { host: "elsewhere", acquiredAtMs: 1_999_000 })
    const r = runClear({ action: "clear", path: f, format: "json" }, deps())
    expect((JSON.parse(r.content) as { verdict: string }).verdict).toMatch(/WARNING.*another host/)
  })

  it("reports WARNING when a new owner took the lock during the examination", () => {
    const f = join(dir, "raced.txt")
    writeLock(f, { pid: 2, token: "op-1" })
    const r = runClear(
      { action: "clear", path: f, format: "json" },
      deps({
        pidAlive: () => {
          writeLock(f, { pid: 1, token: "op-2" })
          return false
        },
      }),
    )
    expect(existsSync(lockPathFor(f))).toBe(false)
    expect((JSON.parse(r.content) as { verdict: string }).verdict).toMatch(/WARNING.*changed/)
  })
})

// ---------------------------------------------------------------------------
// A lock file that is a symlink to a missing file
// ---------------------------------------------------------------------------

describe("dangling symlink with the lock name", () => {
  let f: string

  beforeEach(() => {
    f = join(dir, "link.txt")
    symlinkSync(join(dir, "no-such-target"), lockPathFor(f))
  })

  /** `existsSync` follows the link, so look at the names in the folder. */
  function linkExists(): boolean {
    return readdirSync(dir).includes("link.txt.locked")
  }

  it("list and inspect report it as unreadable", () => {
    const list = JSON.parse(runList({ action: "list", format: "json" }, deps()).content) as {
      locks: Array<{ filePath: string; status: string; reason: string }>
    }
    expect(list.locks).toEqual([expect.objectContaining({ filePath: f, status: "unreadable" })])
    expect(list.locks[0]?.reason).toMatch(/a symlink has the name/)
    const one = runInspect({ action: "inspect", path: f, format: "json" }, deps())
    expect((JSON.parse(one.content) as { status: string }).status).toBe("unreadable")
  })

  it("clear-stale keeps it and reports it", () => {
    const r = runClearStale({ action: "clear-stale", format: "json" }, deps())
    expect(JSON.parse(r.content)).toMatchObject({
      removed: 0,
      kept: 1,
      keptLocks: [{ filePath: f, status: "unreadable" }],
    })
    expect(linkExists()).toBe(true)
  })

  it("clear keeps the link, with an error", () => {
    const r = runClear({ action: "clear", path: f, format: "json" }, deps())
    expect(linkExists()).toBe(true)
    expect(r.is_error).toBe(true)
    expect(r.content).toContain("is a symlink")
  })
})

// ---------------------------------------------------------------------------
// Default-export adapter (TUIContext → run*)
// ---------------------------------------------------------------------------

describe("default export adapter", () => {
  function buildCtx(input: Record<string, unknown>): TUIContext {
    return {
      trigger: { type: "tool", name: "LockStatus", input, tool_use_id: "toolu_test" },
      packageDir: dir,
      cwd: dir,
      env: {},
      abort: new AbortController().signal,
      stdout: process.stdout,
      stdin: process.stdin,
      stderr: process.stderr,
      log: (() => {
        const noop = () => {}
        return {
          emergency: noop,
          alert: noop,
          critical: noop,
          error: noop,
          warn: noop,
          notice: noop,
          info: noop,
          debug: noop,
        }
      })(),
    }
  }

  it("returns kind=tool_result with content+display", async () => {
    const r = await lockStatusHandler(buildCtx({ action: "list" }))
    expect(r.kind).toBe("tool_result")
    if (r.kind !== "tool_result") return
    expect(r.content).toBeDefined()
    expect(r.display).toBeDefined()
  })

  it("rejects unknown action with is_error", async () => {
    const r = await lockStatusHandler(buildCtx({ action: "frobnicate" }))
    expect(r.kind).toBe("tool_result")
    if (r.kind !== "tool_result") return
    expect(r.is_error).toBe(true)
    expect(r.content).toMatch(/action/)
  })

  it("rejects inspect without path", async () => {
    const r = await lockStatusHandler(buildCtx({ action: "inspect" }))
    if (r.kind !== "tool_result") throw new Error("wrong kind")
    expect(r.is_error).toBe(true)
    expect(r.content).toMatch(/required/)
  })

  it("rejects inspect with relative path", async () => {
    const r = await lockStatusHandler(buildCtx({ action: "inspect", path: "rel/path.txt" }))
    if (r.kind !== "tool_result") throw new Error("wrong kind")
    expect(r.is_error).toBe(true)
    expect(r.content).toMatch(/absolute/)
  })

  it("rejects bad format value", async () => {
    const r = await lockStatusHandler(buildCtx({ action: "list", format: "yaml" }))
    if (r.kind !== "tool_result") throw new Error("wrong kind")
    expect(r.is_error).toBe(true)
  })

  it("non-tool trigger returns error", async () => {
    const ctx = buildCtx({ action: "list" })
    ;(ctx.trigger as unknown as { type: string }).type = "inline_tag"
    const r = await lockStatusHandler(ctx)
    if (r.kind !== "tool_result") throw new Error("wrong kind")
    expect(r.is_error).toBe(true)
  })
})

// Make sure the readdirSync-based listing has at least one matched file :
// a sanity check the test scaffolding writes lock files where we expect.
describe("test scaffolding sanity", () => {
  it("writeLock + listLocksUnder roundtrip", () => {
    const f = join(dir, "z.txt")
    writeLock(f)
    const listed = readdirSync(dir).filter((n) => n.endsWith(".locked"))
    expect(listed.length).toBe(1)
  })
})
