import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { type JobRecord, jobId, pid } from "./model.ts"
import { parseEtime, processStartedAt, sameStart } from "./proc.ts"
import { LOST_NOTE, type ReconcileIO, realReconcileIO, reconcile } from "./reconcile.ts"
import type { Sidecar } from "./runner-core.ts"
import { JobService } from "./service.ts"
import { JobStore } from "./store.ts"
import { groupAlive, killGroup } from "./supervise.ts"
import type { JobCompletion, JobResultSink, PostAnswer } from "./types.ts"

const DEAD = 999_999

function record(over: Partial<JobRecord> = {}): JobRecord {
  return {
    id: jobId("j1"),
    kind: "in-process",
    tool: "Grep",
    title: "grep",
    inputSummary: "grep",
    cwd: "/",
    ownerPid: pid(DEAD),
    ownerStartedAt: 1,
    timeoutMs: null,
    spawnedAt: 1,
    spec: { kind: "in-process" },
    state: { status: "running" },
    ...over,
  }
}

describe("reconcile reducer", () => {
  test("in-process job of a dead owner is lost, no kill without a start match", () => {
    const r = record({ jobPid: pid(4242), jobStartedAt: 5 })
    const out = reconcile({
      records: [r],
      probes: new Map([["j1", { ownerAlive: false, jobMatches: false }]]),
      now: 10,
    })
    expect(out.changed[0]?.state).toEqual({ status: "lost", endedAt: 10, note: LOST_NOTE })
    expect(out.kill).toEqual([])
    expect(out.toPost.map((x): string => x.id)).toEqual(["j1"])
  })

  test("a start match kills the group", () => {
    const r = record({ jobPid: pid(4242), jobStartedAt: 5 })
    const out = reconcile({
      records: [r],
      probes: new Map([["j1", { ownerAlive: false, jobMatches: true }]]),
      now: 10,
    })
    expect(out.kill).toEqual([4242])
  })

  test("owner alive: no change", () => {
    const out = reconcile({
      records: [record()],
      probes: new Map([["j1", { ownerAlive: true }]]),
      now: 10,
    })
    expect(out.changed).toEqual([])
    expect(out.toPost).toEqual([])
  })

  test("detached: a terminal sidecar wins, a missing one gives lost", () => {
    const det = record({
      kind: "process",
      spec: { kind: "process", argv: ["x"], host: "detached" },
      runnerPid: pid(DEAD),
    })
    const side: Sidecar = {
      v: 2,
      proto: 1,
      id: "j1",
      phase: "stopped",
      runnerPid: DEAD,
      startedAt: 1,
      endedAt: 7,
      reason: "harness exited (stdin closed)",
    }
    const a = reconcile({
      records: [det],
      probes: new Map([["j1", { ownerAlive: false, runnerAlive: false, sidecar: side }]]),
      now: 10,
    })
    expect(a.changed[0]?.state.status).toBe("stopped")
    const b = reconcile({
      records: [det],
      probes: new Map([["j1", { ownerAlive: false, runnerAlive: false }]]),
      now: 10,
    })
    expect(b.changed[0]?.state.status).toBe("lost")
    const c = reconcile({
      records: [det],
      probes: new Map([["j1", { ownerAlive: false, runnerAlive: true }]]),
      now: 10,
    })
    expect(c.changed).toEqual([])
  })

  test("a queued job of a dead owner is lost", () => {
    const q = record({ state: { status: "queued", since: 1, errno: "EAGAIN", attempts: 2 } })
    const out = reconcile({
      records: [q],
      probes: new Map([["j1", { ownerAlive: false }]]),
      now: 10,
    })
    expect(out.changed[0]?.state.status).toBe("lost")
  })

  test("a terminal record not yet posted is posted again", () => {
    const t = record({ state: { status: "exited", endedAt: 2, exitCode: 0 } })
    const out = reconcile({ records: [t], probes: new Map(), now: 10 })
    expect(out.toPost.map((x): string => x.id)).toEqual(["j1"])
  })
})

describe("proc", () => {
  test("parseEtime reads the ps formats", () => {
    expect(parseEtime("00:05")).toBe(5000)
    expect(parseEtime(" 01:02:03")).toBe(3_723_000)
    expect(parseEtime("2-00:00:01")).toBe(172_801_000)
    expect(parseEtime("junk")).toBeUndefined()
  })

  test("processStartedAt of this process matches its start", () => {
    const started = Date.now() - process.uptime() * 1000
    const probed = processStartedAt(process.pid)
    expect(probed).toBeDefined()
    expect(sameStart(probed ?? 0, started)).toBe(true)
  })
})

describe("runReconcile with the service", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ma-jobs-rec-"))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function sink(answer: PostAnswer, seen: JobCompletion[]): JobResultSink {
    return {
      post: (c) => {
        seen.push(c)
        return answer
      },
    }
  }

  test("a dead harness gives lost, the post archives on every answer", () => {
    const store = new JobStore(dir, "sid").open()
    const svc = new JobService(store, { ownerPid: DEAD, ownerStartedAt: 1 })
    const a = svc.create({
      tool: "Grep",
      title: "a",
      inputSummary: "a",
      cwd: dir,
      timeoutMs: null,
      callId: "c1",
      spec: { kind: "in-process" },
    })
    const b = svc.create({
      tool: "Grep",
      title: "b",
      inputSummary: "b",
      cwd: dir,
      timeoutMs: null,
      callId: "c2",
      spec: { kind: "in-process" },
    })
    const seen: JobCompletion[] = []
    const io: ReconcileIO = {
      alive: () => false,
      readSidecar: () => undefined,
      killGroup: () => undefined,
      now: () => 50,
    }
    const fresh = new JobService(new JobStore(dir, "sid").open())
    const answers = fresh.reconcileAndPost(sink("orphan", seen), io)
    expect([...answers.values()]).toEqual(["orphan", "orphan"])
    expect(seen.map((c) => [c.jobId, c.status, c.note])).toEqual([
      [a.id, "lost", LOST_NOTE],
      [b.id, "lost", LOST_NOTE],
    ])
    expect(fresh.store.listActive()).toEqual([])
    expect(fresh.store.get(a.id)?.state.status).toBe("lost")
    expect(fresh.store.readResult(a.id)?.state.status).toBe("lost")
  })

  test("a throwing sink keeps the job active for the next pass", () => {
    const store = new JobStore(dir, "sid").open()
    const svc = new JobService(store)
    const r = svc.create({
      tool: "Grep",
      title: "a",
      inputSummary: "a",
      cwd: dir,
      timeoutMs: null,
      spec: { kind: "in-process" },
    })
    const c = svc.settle(
      r.id,
      { status: "exited", endedAt: 2, exitCode: 0 },
      { content: "ok", isError: false },
    )
    expect(c?.status).toBe("done")
    expect(
      svc.post(c as JobCompletion, {
        post: () => {
          throw new Error("x")
        },
      }),
    ).toBeUndefined()
    expect(store.listActive()).toHaveLength(1)
    // `retry`: core could not write the result. The job stays active.
    expect(svc.post(c as JobCompletion, { post: () => "retry" })).toBe("retry")
    expect(store.listActive()).toHaveLength(1)
    expect(svc.post(c as JobCompletion, { post: () => "duplicate" })).toBe("duplicate")
    expect(store.listActive()).toHaveLength(0)
  })

  test("real IO: a surviving group of a dead harness is killed on a start match", async () => {
    const child = Bun.spawn(["bash", "-c", "sleep 30 & wait"], {
      detached: true,
      stdout: "ignore",
      stderr: "ignore",
    })
    try {
      await Bun.sleep(100)
      const store = new JobStore(dir, "sid").open()
      const svc = new JobService(store, { ownerPid: DEAD, ownerStartedAt: 1 })
      const r = svc.create({
        tool: "Bash",
        title: "sleep",
        inputSummary: "sleep",
        cwd: dir,
        timeoutMs: null,
        spec: { kind: "process", argv: ["bash"], host: "in-process" },
      })
      svc.update(r.id, { jobPid: pid(child.pid), jobStartedAt: Date.now() - 100 })
      const seen: JobCompletion[] = []
      new JobService(new JobStore(dir, "sid").open()).reconcileAndPost(
        sink("accepted", seen),
        realReconcileIO(),
      )
      expect(seen[0]?.status).toBe("lost")
      await child.exited
      await Bun.sleep(50)
      expect(groupAlive(child.pid)).toBe(false)
    } finally {
      killGroup(child.pid, "SIGKILL")
    }
  })

  test("real IO: no kill when the start time does not match (pid reuse)", async () => {
    const child = Bun.spawn(["bash", "-c", "sleep 30"], {
      detached: true,
      stdout: "ignore",
      stderr: "ignore",
    })
    try {
      const store = new JobStore(dir, "sid").open()
      const svc = new JobService(store, { ownerPid: DEAD, ownerStartedAt: 1 })
      const r = svc.create({
        tool: "Bash",
        title: "sleep",
        inputSummary: "sleep",
        cwd: dir,
        timeoutMs: null,
        spec: { kind: "process", argv: ["bash"], host: "in-process" },
      })
      svc.update(r.id, { jobPid: pid(child.pid), jobStartedAt: Date.now() - 3_600_000 })
      new JobService(new JobStore(dir, "sid").open()).reconcileAndPost(
        sink("accepted", []),
        realReconcileIO(),
      )
      await Bun.sleep(100)
      expect(groupAlive(child.pid)).toBe(true)
    } finally {
      killGroup(child.pid, "SIGKILL")
    }
  })
})
