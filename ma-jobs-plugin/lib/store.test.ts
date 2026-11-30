import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { compareJobIds, idOfSeq, type JobRecord, pid, seqOf } from "./model.ts"
import { archiveIndexOf, JobStore, realStoreFs, type StoreFs } from "./store.ts"

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ma-jobs-store-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function rec(store: JobStore, over: Partial<JobRecord> = {}): JobRecord {
  const id = store.mint()
  const r: JobRecord = {
    id,
    kind: "process",
    tool: "Bash",
    title: "t",
    inputSummary: "t",
    cwd: dir,
    ownerPid: pid(process.pid),
    ownerStartedAt: 1,
    timeoutMs: null,
    spawnedAt: 1,
    spec: { kind: "process", argv: ["true"], host: "in-process" },
    state: { status: "running" },
    ...over,
  }
  store.put(r)
  return r
}

function done(r: JobRecord): JobRecord {
  return { ...r, state: { status: "exited", endedAt: 2, exitCode: 0 } }
}

describe("ids", () => {
  test("numeric order: j10 sorts after j9", () => {
    const ids: string[] = ["j10", "j9", "j1", "j100", "j2"]
    expect(ids.sort(compareJobIds)).toEqual(["j1", "j2", "j9", "j10", "j100"])
    expect(seqOf("j10")).toBe(10)
    expect(seqOf("x10")).toBeUndefined()
    expect(idOfSeq(42)).toBe(idOfSeq(42))
  })

  test("listActive is in numeric order", () => {
    const s = new JobStore(dir, "sid").open()
    for (let i = 0; i < 12; i++) rec(s)
    expect(s.listActive().map((r): string => r.id)).toEqual(
      Array.from({ length: 12 }, (_, i) => `j${i + 1}`),
    )
  })
})

describe("meta.json", () => {
  test("pins idsPerFile at creation, a later option does not change it", () => {
    const a = new JobStore(dir, "sid", { idsPerFile: 100 }).open()
    expect(a.idsPerFile).toBe(100)
    const b = new JobStore(dir, "sid", { idsPerFile: 5000 }).open()
    expect(b.idsPerFile).toBe(100)
    const meta = JSON.parse(readFileSync(join(dir, "sid.jobs", "meta.json"), "utf8"))
    expect(meta.idsPerFile).toBe(100)
  })

  test("ids come from nextSeq and are never reused after archive", () => {
    const s = new JobStore(dir, "sid").open()
    const a = rec(s)
    const b = rec(s)
    s.put(done(a))
    s.put(done(b))
    expect(s.archive(a.id)).toBe(true)
    expect(s.archive(b.id)).toBe(true)
    expect(s.listActive()).toEqual([])
    const again = new JobStore(dir, "sid").open()
    expect(again.mint()).toBe(idOfSeq(3))
  })

  test("a lost meta.json is rebuilt past the largest id on disk", () => {
    const s = new JobStore(dir, "sid", { idsPerFile: 100 }).open()
    const a = rec(s)
    rec(s)
    s.put(done(a))
    s.archive(a.id)
    rmSync(join(dir, "sid.jobs", "meta.json"))
    const again = new JobStore(dir, "sid").open()
    expect(again.mint()).toBe(idOfSeq(3))
  })

  test("a meta.json behind the records does not reuse an id", () => {
    const s = new JobStore(dir, "sid").open()
    rec(s)
    rec(s)
    realStoreFs.writeAtomic(
      join(dir, "sid.jobs", "meta.json"),
      JSON.stringify({ v: 1, nextSeq: 1, idsPerFile: 1000 }),
    )
    expect(new JobStore(dir, "sid").open().mint()).toBe(idOfSeq(3))
  })
})

describe("archive", () => {
  test("an old id is found in its archive file", () => {
    const s = new JobStore(dir, "sid", { idsPerFile: 100 }).open()
    const ids: string[] = []
    for (let i = 0; i < 250; i++) {
      const r = rec(s, { title: `job ${i + 1}` })
      s.put(done(r))
      s.archive(r.id)
      ids.push(r.id)
    }
    expect(s.listActive()).toEqual([])
    expect(archiveIndexOf(42, 100)).toBe(0)
    expect(archiveIndexOf(150, 100)).toBe(1)
    expect(existsSync(join(dir, "sid.jobs", "archive", "0000.jsonl"))).toBe(true)
    expect(existsSync(join(dir, "sid.jobs", "archive", "0001.jsonl"))).toBe(true)
    expect(existsSync(join(dir, "sid.jobs", "archive", "0002.jsonl"))).toBe(true)
    const fresh = new JobStore(dir, "sid", { idsPerFile: 1000 }).open()
    expect(fresh.get("j150")?.title).toBe("job 150")
    expect(fresh.get("j7")?.title).toBe("job 7")
    expect(fresh.get("j250")?.state.status).toBe("exited")
    expect(fresh.get("j999")).toBeUndefined()
  })

  test("only terminal records move to the archive", () => {
    const s = new JobStore(dir, "sid").open()
    const r = rec(s)
    expect(s.archive(r.id)).toBe(false)
    expect(s.listActive()).toHaveLength(1)
  })

  test("active.jsonl keeps only active jobs", () => {
    const s = new JobStore(dir, "sid").open()
    const a = rec(s)
    rec(s)
    s.put(done(a))
    s.archive(a.id)
    const text = readFileSync(join(dir, "sid.jobs", "active.jsonl"), "utf8")
    expect(text.trim().split("\n")).toHaveLength(1)
    expect(text).toContain('"j2"')
  })
})

describe("failed writes", () => {
  test("a failed write keeps the record in memory and does not throw", () => {
    let fail = false
    const fs: StoreFs = {
      ...realStoreFs,
      writeAtomic(p, t) {
        if (fail) throw Object.assign(new Error("no space"), { code: "ENOSPC" })
        realStoreFs.writeAtomic(p, t)
      },
    }
    const s = new JobStore(dir, "sid", { fs }).open()
    fail = true
    const r = rec(s)
    expect(s.dirty).toBe(true)
    expect(s.get(r.id)?.id).toBe(r.id)
    fail = false
    expect(s.flush()).toBe(true)
    expect(new JobStore(dir, "sid").open().get(r.id)?.id).toBe(r.id)
  })

  test("a failed archive append keeps the record active", () => {
    let fail = true
    const fs: StoreFs = {
      ...realStoreFs,
      append(p, t) {
        if (fail) throw Object.assign(new Error("too many files"), { code: "EMFILE" })
        realStoreFs.append(p, t)
      },
    }
    const s = new JobStore(dir, "sid", { fs }).open()
    const r = rec(s)
    s.put(done(r))
    expect(s.archive(r.id)).toBe(true)
    expect(s.listActive().map((x) => x.id)).toEqual([r.id])
    fail = false
    s.flush()
    expect(s.listActive()).toEqual([])
    expect(s.get(r.id)?.state.status).toBe("exited")
  })
})

describe("result.json", () => {
  test("is written once and never deleted for an undelivered id", () => {
    const s = new JobStore(dir, "sid").open()
    const r = rec(s)
    const base = {
      v: 1 as const,
      id: r.id,
      tool: "Bash",
      title: "t",
      state: { status: "exited" as const, endedAt: 2, exitCode: 0 },
      isError: false,
      startedAt: 1,
      settledAt: 2,
    }
    const path = s.writeResult({ ...base, content: "first" })
    expect(path).toBeDefined()
    s.writeResult({ ...base, content: "second" })
    expect(s.readResult(r.id)?.content).toBe("first")
    s.put(done(r))
    s.archive(r.id)
    realStoreFs.append(s.paths.log(r.id), "log")
    expect(s.pruneLogs([r.id], () => false)).toEqual([])
    expect(existsSync(s.paths.log(r.id))).toBe(true)
    expect(s.pruneLogs([r.id], () => true)).toEqual([r.id])
    expect(existsSync(s.paths.log(r.id))).toBe(false)
    expect(s.readResult(r.id)?.content).toBe("first")
  })

  test("prune never touches an active job", () => {
    const s = new JobStore(dir, "sid").open()
    const r = rec(s)
    realStoreFs.append(s.paths.log(r.id), "log")
    expect(s.pruneLogs([r.id], () => true)).toEqual([])
    expect(existsSync(s.paths.log(r.id))).toBe(true)
  })

  test("removeSessionDir deletes <sid>.jobs/", () => {
    const s = new JobStore(dir, "sid").open()
    rec(s)
    s.removeSessionDir()
    expect(existsSync(join(dir, "sid.jobs"))).toBe(false)
  })
})
