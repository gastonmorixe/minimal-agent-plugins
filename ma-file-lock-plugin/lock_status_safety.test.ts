/**
 * Safety tests for `LockStatus`: `clear-stale` must not remove a lock that is
 * in use, and `clear` must warn when it removes one.
 *
 * The rule numbers in the test names are:
 *
 * 1. `token` and `pidStartMs` are optional record fields.
 * 2. An empty file or a cut record is held while its mtime is recent. Only
 *    `clear` removes an empty file, because it can be a file of the user.
 * 3. An unreadable lock is reported as unreadable and is not removed.
 * 4. A live owner (same host, same pid, same start time) never expires.
 * 5. A dead pid is stale at each age. A reused pid and a zombie are stale only
 *    above the age limit. Other hosts and old records keep the age rule.
 * 6. A lock that a new owner took after the examination stays.
 * 7. `clear` removes the named lock, and warns when it is in use.
 * 8. A link, a pipe, or another special file is unreadable, and is never opened.
 * 9. A file that is not a record in exactly our form, or the cut start of one, is a
 *    file of the user. No action removes it, at any age. This includes a file
 *    above the size limit, which is not read, and what rule 8 names.
 *
 * Records are written as literal JSON, not with `buildHolder`, so a change to
 * the default fields of `buildHolder` cannot change what a test means.
 */

import * as fs from "node:fs"
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test"

import { readProcessStartTimeMs } from "@minimal-agent/core/plugin-api/utils/daemon-lease"

import { runCli } from "./cli.ts"
import {
  type RunDeps,
  type RunResult,
  runClear,
  runClearStale,
  runInspect,
  runList,
} from "./handlers/lock_status.ts"
import {
  _resetForTests,
  acquireLock,
  inspectLockFile,
  lockPathFor,
  parseHolder,
} from "./lib/file-lock.ts"

const STALE_MS = 60_000
const OLD_MS = 10 * STALE_MS
const HOST = "ourhost"
const DEAD_PID = 22_222
const REPLACEMENT_PID = 33_333

let dir: string
let now: number
let savedConfigEnv: string | undefined

// The first acquire of this copy adds listeners that end the process on a signal.
// They must not stay for the test files that run later in the same process.
const EVENTS = ["exit", "SIGINT", "SIGTERM"]
const listenerLists = (): unknown[][] =>
  EVENTS.map((event) => process.listeners(event as NodeJS.Signals))
let listenersBefore: unknown[][]

beforeAll(() => {
  listenersBefore = listenerLists()
})

afterAll(() => {
  // The next acquire in this process must add its listeners again.
  _resetForTests()
  for (const [i, now] of listenerLists().entries()) {
    for (const listener of now) {
      if (listenersBefore[i]?.includes(listener)) continue
      process.removeListener(EVENTS[i] as string, listener as () => void)
    }
  }
  const same = listenerLists().every(
    (now, i) =>
      now.length === listenersBefore[i]?.length &&
      now.every((listener, j) => listener === listenersBefore[i]?.[j]),
  )
  if (!same) throw new Error("the tests removed or moved a listener of a different owner")
})

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lock-status-safety-"))
  now = Date.now()
  savedConfigEnv = process.env.MINIMAL_AGENT_CONFIG
  process.env.MINIMAL_AGENT_CONFIG = join(dir, "config.jsonc")
})

afterEach(() => {
  if (savedConfigEnv === undefined) delete process.env.MINIMAL_AGENT_CONFIG
  else process.env.MINIMAL_AGENT_CONFIG = savedConfigEnv
  rmSync(dir, { recursive: true, force: true })
})

function deps(over: Partial<RunDeps> = {}): RunDeps {
  return {
    cwd: dir,
    hostname: () => HOST,
    staleAfterMs: STALE_MS,
    pidAlive: (pid) => pid !== DEAD_PID,
    now: () => now,
    ...over,
  }
}

/** One lock record. With no `token` and no `pidStartMs` it is an old record. */
function record(filePath: string, ageMs: number, over: Record<string, unknown> = {}) {
  const acquiredAtMs = now - ageMs
  return {
    v: 1,
    harness: "minimal-agent",
    sessionId: "owner",
    pid: process.pid,
    host: HOST,
    tool: "Edit",
    filePath,
    acquiredAt: new Date(acquiredAtMs).toISOString(),
    acquiredAtMs,
    ...over,
  }
}

/** Write the lock file of `name` with raw text and an mtime `ageMs` in the past. */
function plant(name: string, text: string | Buffer, ageMs: number): string {
  const filePath = join(dir, name)
  const lockPath = lockPathFor(filePath)
  writeFileSync(lockPath, text)
  const mtime = new Date(now - ageMs)
  utimesSync(lockPath, mtime, mtime)
  return filePath
}

function plantRecord(name: string, ageMs: number, over: Record<string, unknown> = {}): string {
  return plant(name, `${JSON.stringify(record(join(dir, name), ageMs, over))}\n`, ageMs)
}

function isLocked(filePath: string): boolean {
  return existsSync(lockPathFor(filePath))
}

/** The real start time of this test process, in the format of the core lock. */
function ownStartMs(): number {
  const ms = readProcessStartTimeMs(process.pid)
  if (ms === null) throw new Error("no start time for this process: `ps` is not available")
  return ms
}

function clearStale(over: Partial<RunDeps> = {}) {
  const r = runClearStale({ action: "clear-stale", format: "json" }, deps(over))
  expect(r.is_error).toBeFalsy()
  return JSON.parse(r.content) as {
    removed: number
    kept: number
    keptLocks: Array<{ filePath: string; status: string }>
  }
}

function clear(filePath: string, format: "text" | "json"): RunResult {
  return runClear({ action: "clear", path: filePath, format }, deps())
}

describe("rule 1: record format", () => {
  it("parses a record with token and pidStartMs, and keeps both values", () => {
    const text = JSON.stringify(record("/x", 0, { token: "op-1", pidStartMs: 1234 }))
    expect(parseHolder(text)).toMatchObject({ token: "op-1", pidStartMs: 1234 })
  })

  it("parses a record with pidStartMs null", () => {
    const text = JSON.stringify(record("/x", 0, { token: "op-1", pidStartMs: null }))
    expect(parseHolder(text)).toMatchObject({ token: "op-1", pidStartMs: null })
  })

  it("parses an old record with no token and no pidStartMs", () => {
    const old = record("/x", 0)
    expect(parseHolder(JSON.stringify(old))).toMatchObject(old)
  })
})

describe("rule 2: an empty or malformed lock file is in progress", () => {
  it("clear-stale keeps a fresh empty lock file", () => {
    const f = plant("empty.txt", "", 1000)
    const r = clearStale()
    expect(isLocked(f)).toBe(true)
    expect(r).toMatchObject({ removed: 0, kept: 1 })
  })

  it("clear-stale keeps a fresh malformed lock file", () => {
    const f = plant("partial.txt", '{"v":1,"harness":"minimal-ag', 1000)
    const r = clearStale()
    expect(isLocked(f)).toBe(true)
    expect(r).toMatchObject({ removed: 0, kept: 1 })
  })

  it("inspect reports a fresh empty lock file as in progress", () => {
    const f = plant("empty.txt", "", 1000)
    const r = runInspect({ action: "inspect", path: f, format: "text" }, deps())
    expect(r.content).toMatch(/in[ -]progress/i)
  })

  it("clear-stale keeps an empty file above the stale limit, and shows it as empty", () => {
    for (const ageMs of [OLD_MS, 1000 * OLD_MS]) {
      const f = plant("empty-old.txt", "", ageMs)
      expect(clearStale()).toMatchObject({ removed: 0, kept: 1, keptLocks: [{ status: "empty" }] })
      expect(isLocked(f)).toBe(true)
    }
    const all = runList({ action: "list", format: "text" }, deps())
    expect(all.content).toContain("the file is empty")
  })

  it("clear removes an old empty file, with a warning", () => {
    const f = plant("empty-old.txt", "", OLD_MS)
    const r = clear(f, "text")
    expect(isLocked(f)).toBe(false)
    expect(r.content).toMatch(/WARNING.*empty/)
  })

  it("the acquire code of this copy keeps an empty file, and says what is in the way", async () => {
    const id = { sessionId: "s", tool: "Edit" }
    const opts = { timeoutMs: 40, backoffMs: [5] }
    const old = plant("empty-old.txt", "", 3_600_000)
    const refused = await acquireLock(old, id, opts).catch((e) => e)
    expect(refused.name).toBe("Error")
    expect(refused.message).toContain(`${lockPathFor(old)} is empty`)
    expect(refused.message).toContain("`LockStatus clear` for this file")
    expect(isLocked(old)).toBe(true)
    for (const [text, shown] of [
      ["", "is empty"],
      ['{"v":1,', "has only the start of a lock record"],
    ] as const) {
      const f = plant("fresh.txt", text, 0)
      const timeout = await acquireLock(f, id, opts).catch((e) => e)
      expect(timeout.name).toBe("LockTimeoutError")
      expect(timeout.message).toContain(`the lock file ${lockPathFor(f)} ${shown}`)
      expect(timeout.message).toContain("`LockStatus clear` for this file")
      expect(timeout.message).not.toContain("unreadable")
      expect(isLocked(f)).toBe(true)
    }
  })

  it("clear-stale removes a malformed lock file above the stale limit", () => {
    const f = plant("partial-old.txt", '{"v":1,', OLD_MS)
    clearStale()
    expect(isLocked(f)).toBe(false)
  })
})

describe("rule 3: an unreadable lock is reported and stays", () => {
  // Root can read a file with mode 000, so the file cases need a normal user.
  const itAsUser = process.getuid?.() === 0 ? it.skip : it

  /** An old lock file with no read permission. Age must not permit a removal. */
  function plantNoRead(name: string): string {
    const f = plantRecord(name, OLD_MS)
    chmodSync(lockPathFor(f), 0o000)
    expect(() => readFileSync(lockPathFor(f))).toThrow(/EACCES/)
    return f
  }

  itAsUser("clear-stale keeps a lock file with no read permission", () => {
    const f = plantNoRead("noread.txt")
    clearStale()
    expect(isLocked(f)).toBe(true)
  })

  itAsUser("inspect gives a lock file with no read permission the status unreadable", () => {
    const f = plantNoRead("noread.txt")
    const r = runInspect({ action: "inspect", path: f, format: "json" }, deps())
    expect((JSON.parse(r.content) as { status: string }).status).toBe("unreadable")
  })

  it("clear-stale does not remove a folder with the lock name", () => {
    const f = join(dir, "folder.txt")
    mkdirSync(lockPathFor(f))
    clearStale()
    expect(isLocked(f)).toBe(true)
  })

  it("clear-stale reports a folder with the lock name as unreadable", () => {
    const f = join(dir, "folder.txt")
    mkdirSync(lockPathFor(f))
    expect(clearStale().keptLocks).toContainEqual(
      expect.objectContaining({ filePath: f, status: "unreadable" }),
    )
  })
})

describe("rule 4: a live owner never expires", () => {
  it("clear-stale keeps an old lock whose pid and start time are live", () => {
    const f = plantRecord("live.txt", OLD_MS, { token: "op-1", pidStartMs: ownStartMs() })
    const r = clearStale({ pidAlive: undefined })
    expect(isLocked(f)).toBe(true)
    expect(r).toMatchObject({ removed: 0, kept: 1 })
  })

  it("the CLI clear-stale keeps the same lock with the real host name", () => {
    // The CLI has no seam for the limit: 1 h is above its 5 min default.
    const f = plantRecord("live-cli.txt", 3_600_000, {
      host: hostname(),
      token: "op-1",
      pidStartMs: ownStartMs(),
    })
    expect(runCli(["clear-stale", dir]).exitCode).toBe(0)
    expect(isLocked(f)).toBe(true)
  })
})

describe("rule 5: a dead pid is stale, and the age rule stays for the rest", () => {
  it("removes a fresh lock of a dead pid", () => {
    const f = plantRecord("dead.txt", 1000, { pid: DEAD_PID, token: "op-1", pidStartMs: 1234 })
    clearStale()
    expect(isLocked(f)).toBe(false)
  })

  it("removes an old lock of another host, and keeps a fresh one", () => {
    const remote = { host: "elsewhere", token: "op-1", pidStartMs: 1234 }
    const old = plantRecord("remote-old.txt", OLD_MS, remote)
    const fresh = plantRecord("remote-fresh.txt", 1000, remote)
    clearStale()
    expect(isLocked(old)).toBe(false)
    expect(isLocked(fresh)).toBe(true)
  })

  it("uses the age rule for a live pid when the record has no pidStartMs", () => {
    const old = plantRecord("legacy-old.txt", OLD_MS)
    const fresh = plantRecord("legacy-fresh.txt", 1000)
    clearStale()
    expect(isLocked(old)).toBe(false)
    expect(isLocked(fresh)).toBe(true)
  })
})

describe("rule 5: a reused pid and a zombie are stale only above the age limit", () => {
  it("keeps a fresh lock of a live pid when its start time moved by 3 s", () => {
    // On Linux a step of the wall clock moves the start time that `ps` shows.
    const startMs = ownStartMs()
    const f = plantRecord("clock-step.txt", 1000, { token: "op-1", pidStartMs: startMs })
    const r = clearStale({ readStartTime: () => startMs + 3000 })
    expect(isLocked(f)).toBe(true)
    expect(r).toMatchObject({ removed: 0, kept: 1 })
  })

  it("removes an old lock of a live pid with a different start time", () => {
    const startMs = ownStartMs()
    const f = plantRecord("reused.txt", OLD_MS, { token: "op-1", pidStartMs: startMs })
    clearStale({ readStartTime: () => startMs + 3000 })
    expect(isLocked(f)).toBe(false)
  })

  it("removes an old lock of a zombie, and keeps a fresh one", async () => {
    // The shell becomes `sleep`, which never collects its child. The child must
    // end only after that: a shell can collect it, and then there is no zombie.
    const parent = Bun.spawn(["sh", "-c", "sleep 30 & echo $!; exec sleep 30"], { stdout: "pipe" })
    const ps = (pid: number, column: string) =>
      Bun.spawnSync(["ps", "-o", `${column}=`, "-p", String(pid)])
        .stdout.toString()
        .trim()
    const until = async (what: string, done: () => boolean) => {
      const end = performance.now() + 10_000
      while (!done()) {
        if (performance.now() > end) throw new Error(`not in time: ${what}`)
        await Bun.sleep(5)
      }
    }
    try {
      const { value } = await parent.stdout.getReader().read()
      const pid = Number(new TextDecoder().decode(value).trim())
      await until("the shell is sleep", () => ps(parent.pid, "comm").endsWith("sleep"))
      let pidStartMs: number | null = null
      await until("the start time", () => (pidStartMs = readProcessStartTimeMs(pid)) !== null)
      process.kill(pid, "SIGKILL")
      await until("the child is a zombie", () => ps(pid, "stat").startsWith("Z"))

      const owner = { pid, token: "op-1", pidStartMs }
      const old = plantRecord("zombie-old.txt", OLD_MS, owner)
      const fresh = plantRecord("zombie-fresh.txt", 1000, owner)
      // A `ps` that fails in the product keeps the lock, and the next call sees it.
      await until("the old lock is gone", () => {
        clearStale({ pidAlive: undefined })
        return !isLocked(old)
      })
      expect(isLocked(fresh)).toBe(true)
    } finally {
      parent.kill()
      await parent.exited
    }
  }, 45_000)
})

describe("rule 6: a replacement lock stays", () => {
  it("clear-stale keeps a lock that a new owner took after the examination", () => {
    const f = plantRecord("raced.txt", 1000, { pid: DEAD_PID, token: "op-1", pidStartMs: 1234 })
    const replacement = JSON.stringify(
      record(f, 0, {
        sessionId: "new-owner",
        pid: REPLACEMENT_PID,
        token: "op-2",
        pidStartMs: null,
      }),
    )
    // `pidAlive` runs after the read of the record and before the removal. The
    // first probe is thus a fixed point to put the new owner in place.
    let probes = 0
    clearStale({
      pidAlive: (pid) => {
        probes++
        if (probes === 1) {
          expect(pid).toBe(DEAD_PID)
          rmSync(lockPathFor(f))
          writeFileSync(lockPathFor(f), replacement)
        }
        return pid !== DEAD_PID
      },
    })
    expect(probes).toBeGreaterThan(0)
    expect(isLocked(f)).toBe(true)
    expect(readFileSync(lockPathFor(f), "utf-8")).toBe(replacement)
  })
})

describe("rule 7: clear removes the named lock and warns when it is in use", () => {
  it("removes a fresh empty lock with a warning verdict", () => {
    const f = plant("empty.txt", "", 1000)
    const r = clear(f, "json")
    expect(isLocked(f)).toBe(false)
    expect((JSON.parse(r.content) as { verdict: string }).verdict).toMatch(/WARNING/)
  })

  it("shows the warning for a fresh empty lock in the text output", () => {
    const f = plant("empty.txt", "", 1000)
    const r = clear(f, "text")
    expect(isLocked(f)).toBe(false)
    expect(r.content).toMatch(/WARNING/)
  })

  it("removes an old lock of a live owner with a warning verdict", () => {
    const f = plantRecord("live.txt", OLD_MS, { token: "op-1", pidStartMs: ownStartMs() })
    const r = clear(f, "json")
    expect(isLocked(f)).toBe(false)
    expect((JSON.parse(r.content) as { verdict: string }).verdict).toMatch(/WARNING/)
  })

  it("removes only the lock that the operator names", () => {
    const named = plantRecord("named.txt", 1000)
    const other = plantRecord("other.txt", 1000)
    clear(named, "json")
    expect(isLocked(named)).toBe(false)
    expect(isLocked(other)).toBe(true)
  })
})

describe("rule 9: a file that is not a lock stays", () => {
  const CUT = '{"v":1,"harness":"minimal-agent","sessionId":"ow'
  const bytes = (...parts: Array<string | number[]>) =>
    Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p) : Buffer.from(p))))
  /** A record that `clear-stale` removes at each age: its owner is dead. */
  const DEAD = `{"v":1,"harness":"minimal-agent","sessionId":"owner","pid":${DEAD_PID},"host":"${HOST}","tool":"Edit","filePath":"/x","acquiredAt":"1970-01-01T00:00:00.001Z","acquiredAtMs":1}\n`
  const { v, harness, ...rest } = JSON.parse(DEAD)
  const USER_TEXTS: Record<string, string | Buffer> = {
    "a record with line breaks and spaces": JSON.stringify(JSON.parse(DEAD), null, 2),
    "a record with an extra key": DEAD.replace("}\n", ',"note":"mine"}\n'),
    "a record of a different harness": DEAD.replace('"minimal-agent"', '"other"'),
    "a record of a different version": DEAD.replace('"v":1', '"v":2'),
    "a record with a different key order": JSON.stringify({ harness, v, ...rest }),
    "a record with a different escape": DEAD.replace('"Edit"', '"\\u0045dit"'),
    "a record with a pair of escapes for one character": DEAD.replace('"Edit"', '"\\ud83d\\ude00"'),
    "a record with a number that is too large": DEAD.replace(
      '"acquiredAtMs":1}',
      '"acquiredAtMs":99999999999999999999999}',
    ),
    "a cut record with a zero before the pid": `${CUT}","pid":007`,
    "a cut record with a zero before the start time": DEAD.replace(
      "}\n",
      ',"token":"op-1","pidStartMs":07',
    ),
    "a cut record with an escape that we do not write": `${CUT}\\u0041 notes`,
    "a cut record with the start of an escape that we do not write": `${CUT}\\u00e`,
    "a byte order mark": "\uFEFF",
    "a record after a byte order mark": `\uFEFF${DEAD}`,
    "a record and two line breaks": `${DEAD}\n`,
    "a record with a byte that is not UTF-8": bytes(DEAD.slice(0, 50), [0xff], DEAD.slice(50)),
    "a cut record, then bytes that are not UTF-8": bytes(CUT, [0xff, 0xfe]),
    "a cut record with a part of a character in it": bytes(CUT, [0xc3], " notes"),
    "a part of a character outside a text value": bytes('{"v"', [0xc3]),
    "normal text": "my notes\n",
    "white space": " \n",
    "NUL bytes": "\0".repeat(64),
    "a JSON object": '{"name":"mine","pid":4}\n',
    "a cut record with other spaces": '{ "v": 1, "harness": "min',
    "a cut record and more text": `${CUT}\nmy notes`,
  }

  for (const [what, text] of Object.entries(USER_TEXTS)) {
    for (const ageMs of [0, OLD_MS]) {
      it(`no action removes it: ${what}, age ${ageMs} ms`, () => {
        const f = plant("notes", text, ageMs)
        const lockPath = lockPathFor(f)
        const before = lstatSync(lockPath, { bigint: true })

        expect(clearStale()).toMatchObject({
          removed: 0,
          kept: 1,
          keptLocks: [{ filePath: f, status: "not-a-lock" }],
        })
        for (const format of ["text", "json"] as const) {
          const r = clear(f, format)
          expect(existsSync(lockPath)).toBe(true)
          expect(r.is_error).toBe(true)
          expect(r.content).toContain(`lock not removed: ${lockPath} is not a lock of ours`)
          expect(r.content).toContain("Nothing was changed")
        }
        const cli = runCli(["clear", f])
        expect(cli.exitCode).toBe(1)
        expect(cli.stderr).toContain("is not a lock of ours")

        const after = lstatSync(lockPath, { bigint: true })
        expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs])
        expect(readFileSync(lockPath)).toEqual(Buffer.from(text))
      })
    }
  }

  it("the acquire code of this copy keeps each of them", async () => {
    for (const text of Object.values(USER_TEXTS)) {
      const f = plant("notes", text, 3_600_000)
      const err = await acquireLock(f, { sessionId: "s", tool: "Edit" }).catch((e) => e)
      expect(readFileSync(lockPathFor(f))).toEqual(Buffer.from(text))
      expect(err.message).toContain("is not a lock")
    }
  })

  it("control: the exact record is a lock, also with U+FFFD in its path", () => {
    for (const text of [DEAD, DEAD.trimEnd(), DEAD.replace("/x", "/\uFFFD")]) {
      const f = plant("notes", text, 1000)
      expect(clearStale()).toMatchObject({ removed: 1, kept: 0 })
      expect(isLocked(f)).toBe(false)
    }
  })

  it("a record above the size limit is a user file, and one at the limit is a lock", () => {
    const limit = 256 * 1024
    // A longer path keeps the form, so only the size makes the difference.
    const withSize = (size: number) =>
      DEAD.replace('"/x"', `"/${"x".repeat(size - DEAD.length + 1)}"`)
    const f = plant("notes", withSize(limit + 1), 1000)
    expect(clearStale()).toMatchObject({ removed: 0, keptLocks: [{ status: "not-a-lock" }] })
    expect(clear(f, "text").is_error).toBe(true)
    expect(isLocked(f)).toBe(true)
    plant("notes", withSize(limit), 1000)
    expect(lstatSync(lockPathFor(f)).size).toBe(limit)
    expect(clearStale()).toMatchObject({ removed: 1, kept: 0 })
  })

  it("no action reads or removes a large file", async () => {
    const f = plant("notes", "my notes\n", OLD_MS)
    const lockPath = lockPathFor(f)
    truncateSync(lockPath, 64 * 1024 * 1024) // Sparse: it uses no space on the disk.
    const spy = spyOn(fs, "readFileSync")
    try {
      const all = runList({ action: "list", format: "json" }, deps())
      expect(all.content).toContain("not-a-lock")
      expect(clearStale()).toMatchObject({ removed: 0, kept: 1 })
      expect(clear(f, "text").content).toContain("is not a lock of ours")
      const err = await acquireLock(f, { sessionId: "s", tool: "Edit" }).catch((e) => e)
      expect(err.message).toContain("is not a lock")
      const reads = spy.mock.calls.filter(([t]) => typeof t === "number" || t === lockPath)
      expect(reads).toHaveLength(0)
    } finally {
      spy.mockRestore()
    }
    expect(lstatSync(lockPath).size).toBe(64 * 1024 * 1024)
  })

  it("list and inspect show it as not a lock", () => {
    const f = plant("notes", "my notes\n", OLD_MS)
    const all = runList({ action: "list", format: "text" }, deps())
    expect(all.content).toContain("not a lock")
    expect(all.content).toContain(f)
    const one = runInspect({ action: "inspect", path: f, format: "json" }, deps())
    expect(JSON.parse(one.content)).toMatchObject({ status: "not-a-lock", holder: null })
  })

  it("clear-stale and clear keep a user file that replaced the lock", () => {
    const f = plantRecord("notes", 1000, { pid: DEAD_PID })
    const replace = () => writeFileSync(lockPathFor(f), "my notes\n")
    expect(clearStale({ beforeRemove: replace })).toMatchObject({ removed: 0, kept: 1 })
    expect(readFileSync(lockPathFor(f), "utf-8")).toBe("my notes\n")

    plantRecord("notes", 1000)
    const pidAlive = () => {
      replace()
      return true
    }
    const input = { action: "clear", path: f, format: "text" } as const
    expect(runClear(input, deps({ pidAlive })).is_error).toBe(true)
    expect(readFileSync(lockPathFor(f), "utf-8")).toBe("my notes\n")
  })

  it("the acquire and release code of this copy keeps it too", async () => {
    const id = { sessionId: "s", tool: "Edit" }
    const f = plant("notes", "my notes\n", OLD_MS)
    const err = await acquireLock(f, id).catch((e) => e)
    expect(err.message).toContain("is not a lock")
    expect(readFileSync(lockPathFor(f), "utf-8")).toBe("my notes\n")
    rmSync(lockPathFor(f))
    const lock = await acquireLock(f, id)
    writeFileSync(lock.lockPath, "my notes\n")
    lock.release()
    expect(readFileSync(lock.lockPath, "utf-8")).toBe("my notes\n")
    plant("notes", CUT, 3_600_000)
    ;(await acquireLock(f, id)).release()
    expect(isLocked(f)).toBe(false)
  })

  it("a cut record stays a lock: kept when new, removed when old or by clear", () => {
    const f = plant("notes", CUT, 1000)
    expect(clearStale()).toMatchObject({ removed: 0, keptLocks: [{ status: "in-progress" }] })
    plant("notes", CUT, OLD_MS)
    expect(clearStale()).toMatchObject({ removed: 1, kept: 0 })
    plant("notes", CUT, 1000)
    expect(clear(f, "text").is_error).toBeFalsy()
    expect(isLocked(f)).toBe(false)
  })

  it("an old record of a dead owner with no token is still removed", () => {
    const f = plantRecord("notes", 1000, { pid: DEAD_PID })
    expect(clearStale()).toMatchObject({ removed: 1, kept: 0 })
    expect(isLocked(f)).toBe(false)
  })

  it("each cut start of a record is incomplete, and a changed one is not", () => {
    const path = join(dir, "x.locked")
    const old = record('/abs/"q" \\ \u001f \uFFFD ñ 😀.ts', 0, { callId: undefined })
    const { filePath, acquiredAt, acquiredAtMs, ...head } = old
    const records = [
      old,
      { ...head, callId: "toolu_01abc", filePath, acquiredAt, acquiredAtMs },
      { ...old, token: "op-1", pidStartMs: 1234 },
      { ...old, token: "op-1", pidStartMs: null },
    ]
    for (const r of records) {
      const bytes = Buffer.from(JSON.stringify(r))
      for (let end = 0; end < bytes.length; end++) {
        writeFileSync(path, bytes.subarray(0, end))
        expect(`${end} ${inspectLockFile(path).kind}`).toBe(`${end} incomplete`)
        writeFileSync(path, Buffer.concat([bytes.subarray(0, end), Buffer.from("\n")]))
        expect(`${end} ${inspectLockFile(path).kind}`).toBe(`${end} foreign`)
      }
    }
  })
})

describe("rule 8: a link or a special file is unreadable and is never opened", () => {
  let outside: string

  beforeEach(() => {
    outside = mkdtempSync(join(tmpdir(), "lock-status-outside-"))
  })

  afterEach(() => {
    rmSync(outside, { recursive: true, force: true })
  })

  /** Make the lock name of `name` a symlink to `target`. */
  function plantLink(name: string, target: string): string {
    const f = join(dir, name)
    symlinkSync(target, lockPathFor(f))
    return f
  }

  function makePipe(path: string): void {
    expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0)
  }

  function isLink(filePath: string): boolean {
    return lstatSync(lockPathFor(filePath), { throwIfNoEntry: false })?.isSymbolicLink() ?? false
  }

  /** Run the CLI in a child with a time limit: an open of a pipe can block. */
  function cliInChild(...args: string[]): { exitCode: number | null; stdout: string } {
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts"), ...args], {
      env: process.env,
      timeout: 3000,
      killSignal: "SIGKILL",
    })
    return { exitCode: r.exitCode, stdout: r.stdout.toString() }
  }

  it("the content of a link target outside the tree does not change the result", () => {
    const target = join(outside, "record.json")
    const f = plantLink("link.txt", target)
    const contents = [
      JSON.stringify(record(f, 1000, { pid: DEAD_PID })), // read: stale-pid
      JSON.stringify(record(f, 1000)), // read: held
      "", // read: in-progress
    ]
    for (const text of contents) {
      writeFileSync(target, text)
      const one = runInspect({ action: "inspect", path: f, format: "json" }, deps())
      expect(JSON.parse(one.content)).toMatchObject({ status: "unreadable", holder: null })
      const all = runList({ action: "list", format: "json" }, deps())
      expect((JSON.parse(all.content) as { locks: unknown[] }).locks).toEqual([
        expect.objectContaining({ filePath: f, status: "unreadable", holder: null }),
      ])
      expect(clearStale()).toMatchObject({ removed: 0, kept: 1 })
      expect(isLink(f)).toBe(true)
      expect(readFileSync(target, "utf-8")).toBe(text)
    }
  })

  it("a link to a pipe does not block", () => {
    const pipe = join(outside, "pipe")
    makePipe(pipe)
    const f = plantLink("piped.txt", pipe)
    const r = cliInChild("clear-stale", dir, "--json")
    expect(r.exitCode).toBe(0)
    expect(JSON.parse(r.stdout)).toMatchObject({
      removed: 0,
      keptLocks: [{ filePath: f, status: "unreadable" }],
    })
    expect(isLink(f)).toBe(true)
  }, 10_000)

  it("a pipe with the lock name does not block, and is listed", () => {
    const f = join(dir, "pipe.txt")
    makePipe(lockPathFor(f))
    const one = cliInChild("inspect", f, "--json")
    expect(one.exitCode).toBe(0)
    expect(JSON.parse(one.stdout)).toMatchObject({ status: "unreadable" })
    const all = cliInChild("clear-stale", dir, "--json")
    expect(all.exitCode).toBe(0)
    expect(JSON.parse(all.stdout)).toMatchObject({
      removed: 0,
      keptLocks: [{ filePath: f, status: "unreadable" }],
    })
  }, 10_000)

  it("clear-stale keeps a link to the same inode that replaced the lock", () => {
    const f = plantRecord("swapped.txt", 1000, { pid: DEAD_PID, token: "op-1" })
    const kept = join(outside, "same-inode")
    const r = clearStale({
      beforeRemove: (lockPath) => {
        const before = lstatSync(lockPath, { bigint: true })
        linkSync(lockPath, kept)
        rmSync(lockPath)
        symlinkSync(kept, lockPath)
        // Device, inode, mtime and text of the target are the same as before.
        const after = lstatSync(kept, { bigint: true })
        expect([after.dev, after.ino, after.mtimeNs]).toEqual([
          before.dev,
          before.ino,
          before.mtimeNs,
        ])
      },
    })
    expect(isLink(f)).toBe(true)
    expect(r).toMatchObject({ removed: 0, kept: 1, keptLocks: [{ status: "unreadable" }] })
  })

  it("reports a change when a link to the same inode takes the name before the open", () => {
    const lockPath = lockPathFor(plantRecord("swapped.txt", 1000))
    const kept = join(outside, "same-inode")
    const state = inspectLockFile(lockPath, () => {
      linkSync(lockPath, kept)
      rmSync(lockPath)
      symlinkSync(kept, lockPath)
    })
    expect(state).toEqual({ kind: "changed" })
  })

  it("reports a change when a different file takes the name before the open", () => {
    const f = plantRecord("swapped.txt", 1000)
    const next = plantRecord("next.txt", 1000)
    const state = inspectLockFile(lockPathFor(f), () => {
      renameSync(lockPathFor(next), lockPathFor(f))
    })
    expect(state).toEqual({ kind: "changed" })
  })

  it("reports a change, and does not block, when a pipe takes the name before the open", () => {
    const lockPath = lockPathFor(plantRecord("swapped.txt", 1000))
    const script = `
      const { inspectLockFile } = await import(${JSON.stringify(join(import.meta.dir, "lib/file-lock.ts"))})
      const { rmSync } = await import("node:fs")
      const path = ${JSON.stringify(lockPath)}
      const state = inspectLockFile(path, () => {
        rmSync(path)
        Bun.spawnSync(["mkfifo", path])
      })
      console.log(JSON.stringify(state))`
    const r = Bun.spawnSync([process.execPath, "-e", script], {
      timeout: 3000,
      killSignal: "SIGKILL",
    })
    expect(r.exitCode).toBe(0)
    expect(JSON.parse(r.stdout.toString())).toEqual({ kind: "changed" })
  }, 10_000)

  /** `clear` refuses, names `type`, and gives the way out. The CLI exits with 1. */
  function expectClearKeeps(f: string, type: string): void {
    const before = lstatSync(lockPathFor(f), { bigint: true })
    for (const format of ["text", "json"] as const) {
      const r = clear(f, format)
      expect(r.is_error).toBe(true)
      expect(r.content).toContain(`lock not removed: ${lockPathFor(f)} is a ${type}`)
      expect(r.content).toContain("Nothing was changed. The user must examine it")
      expect(r.content).toContain("move or rename it")
    }
    expect(runCli(["clear", f])).toMatchObject({ exitCode: 1, stdout: "" })
    const after = lstatSync(lockPathFor(f), { bigint: true })
    expect([after.ino, after.mode]).toEqual([before.ino, before.mode])
  }

  it("clear keeps a link and its target, also when the target is a stale record", () => {
    const target = join(outside, "record.json")
    for (const text of ["my notes\n", JSON.stringify(record("/x", OLD_MS, { pid: DEAD_PID }))]) {
      writeFileSync(target, text)
      const f = plantLink("link.txt", target)
      expectClearKeeps(f, "symlink")
      expect(readFileSync(target, "utf-8")).toBe(text)
      rmSync(lockPathFor(f))
    }
  })

  it("clear keeps a pipe", () => {
    const f = join(dir, "pipe.txt")
    makePipe(lockPathFor(f))
    expectClearKeeps(f, "special file")
  })

  it("clear keeps a link that replaced the lock during the examination", () => {
    const f = plantRecord("swapped.txt", 1000)
    const pidAlive = () => {
      rmSync(lockPathFor(f), { force: true })
      plantLink("swapped.txt", join(outside, "none"))
      return false
    }
    const r = runClear({ action: "clear", path: f, format: "text" }, deps({ pidAlive }))
    expect(isLink(f)).toBe(true)
    expect(r.is_error).toBe(true)
  })

  it("the usage text of the CLI names the refusal of clear", () => {
    expect(runCli(["--help"]).stdout).toMatch(/clear <FILE>[^\n]*\n[^\n]*refuse[^\n]*not a lock/i)
  })
})
