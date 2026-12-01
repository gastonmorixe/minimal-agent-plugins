/**
 * Tests of the background port provider (PROPOSAL 7.4, 7.5, 8 and 13): adopt
 * with a fake sink and a fake pending promise, and the jobs client on a real
 * short process through the detached runner.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"

import { pid } from "./model.ts"
import {
  createJobsProvider,
  type JobsProvider,
  type JobsProviderOptions,
  RETRY_POST_MS,
  type SetTimer,
  titleOf,
} from "./provider.ts"
import { LOST_NOTE, type ReconcileIO } from "./reconcile.ts"
import { resetJobsRuntimes } from "./runtime.ts"
import { JobStore } from "./store.ts"
import { groupAlive, killGroup } from "./supervise.ts"
import type {
  AdoptRequest,
  BackgroundProviderContext,
  JobCompletion,
  JobResultSink,
  PostAnswer,
  ToolResult,
} from "./types.ts"

const DEAD = 999_999
const SID = "s-provider"
const PKG = join(import.meta.dir, "..")
const RUNNER_ARGV = [process.execPath, join(PKG, "bin", "runner.ts")]

let dir = ""

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ma-jobs-provider-"))
})

afterEach(() => {
  resetJobsRuntimes()
  rmSync(dir, { recursive: true, force: true })
})

/** A sink that records each post and gives a fixed answer, or throws. */
function fakeSink(answer: PostAnswer | "throw" = "accepted") {
  const posts: JobCompletion[] = []
  const sink: JobResultSink = {
    post(c) {
      posts.push(c)
      if (answer === "throw") throw new Error("sink down")
      return answer
    },
  }
  return { posts, sink }
}

function ctxOf(sink: JobResultSink): BackgroundProviderContext {
  return {
    agent: { sessionId: SID, pid: process.pid, model: "m", version: "0", jobResults: sink },
    packageDir: PKG,
    cwd: dir,
  }
}

/** A reconcile IO where every pid is alive (no job of this test is lost). */
const allAlive: ReconcileIO = {
  alive: () => true,
  readSidecar: () => undefined,
  killGroup: () => {},
  now: () => Date.now(),
}

/** A timer that the test fires by hand. */
function manualTimer() {
  const armed: { fn: () => void; ms: number; cleared: boolean }[] = []
  const setTimer: SetTimer = (fn, ms) => {
    const t = { fn, ms, cleared: false }
    armed.push(t)
    return () => {
      t.cleared = true
    }
  }
  return { armed, setTimer }
}

function provider(sink: JobResultSink, opts: JobsProviderOptions = {}): JobsProvider {
  return createJobsProvider(ctxOf(sink), {
    sessionsDir: dir,
    reconcileIO: allAlive,
    setTimer: manualTimer().setTimer,
    ...opts,
  })
}

/** A pending tool result that the test settles by hand. */
function deferred() {
  let resolve!: (r: ToolResult) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<ToolResult>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function request(over: Partial<AdoptRequest> = {}) {
  const ac = new AbortController()
  const aborts: string[] = []
  const p = deferred()
  const req: AdoptRequest = {
    sessionId: SID,
    callId: "toolu_1",
    tool: "Grep",
    input: { pattern: "TODO" },
    pending: p.promise,
    control: {
      signal: ac.signal,
      abort(reason) {
        aborts.push(reason)
        ac.abort(reason)
      },
    },
    trigger: "user",
    background: { promotable: true },
    startedAt: Date.now() - 5_000,
    ...over,
  }
  return { req, aborts, pending: p }
}

/** Wait until the live handle of a job settles. */
async function settledOf(pv: JobsProvider, id: string): Promise<void> {
  await pv.runtime.registry.get(id)?.settled
  await Bun.sleep(0)
}

describe("adopt", () => {
  test("writes the job record to active.jsonl before it returns", async () => {
    const { sink } = fakeSink()
    const pv = provider(sink)
    const { req } = request()
    const res = await pv.port.adopt(req)
    expect(res.ok).toBe(true)
    expect(res.jobId).toBe("j1")
    expect(res.logPath).toBe(join(dir, `${SID}.jobs`, "j1.log"))
    const onDisk = readFileSync(join(dir, `${SID}.jobs`, "active.jsonl"), "utf8")
    const rec = JSON.parse(onDisk.trim())
    expect(rec.id).toBe("j1")
    expect(rec.callId).toBe("toolu_1")
    expect(rec.tool).toBe("Grep")
    expect(rec.title).toBe("TODO")
    expect(rec.state).toEqual({ status: "running" })
    expect(rec.timeoutMs).toBe(600_000)
    expect(pv.runtime.registry.has("j1")).toBe(true)
  })

  test("default handle text: job id, arrives by itself, do not poll, JobWait", async () => {
    const pv = provider(fakeSink().sink)
    const { handle } = await pv.port.adopt(request().req)
    expect(handle.isError).toBe(false)
    expect(handle.content).toContain("job j1 (Grep: TODO)")
    expect(handle.content).toContain("The user moved this call")
    expect(handle.content).toContain("will arrive by itself")
    expect(handle.content).toContain("Do not poll")
    expect(handle.content).toContain("JobWait j1")
  })

  test("the handle text names the trigger, and adds describeHandle text", async () => {
    const pv = provider(fakeSink().sink)
    const model = await pv.port.adopt(request({ trigger: "model" }).req)
    expect(model.handle.content).toContain("Started in the background as job j1")
    const policy = await pv.port.adopt(
      request({ trigger: "policy", describeHandle: () => "Last lines:\nok 1" }).req,
    )
    expect(policy.handle.content).toContain("This call ran longer than")
    expect(policy.handle.content).toContain("job j2")
    expect(policy.handle.content.endsWith("Last lines:\nok 1")).toBe(true)
    const broken = await pv.port.adopt(
      request({
        describeHandle: () => {
          throw new Error("x")
        },
      }).req,
    )
    expect(broken.handle.content).toContain("Do not poll")
  })

  test("the deadline aborts the call with timeout, and the job settles timedout", async () => {
    const t = manualTimer()
    const { posts, sink } = fakeSink()
    const pv = provider(sink, {
      setTimer: t.setTimer,
      config: { toolJobTimeoutMs: { Grep: 5_000 } },
    })
    const { req, aborts, pending } = request()
    const { jobId } = await pv.port.adopt(req)
    expect(t.armed.map((a) => a.ms)).toEqual([5_000])
    t.armed[0]?.fn()
    expect(aborts).toEqual(["timeout"])
    pending.resolve({ content: "aborted", isError: true })
    await settledOf(pv, jobId)
    expect(posts).toHaveLength(1)
    expect(posts[0]?.status).toBe("timedout")
  })

  test("an infinite timeout arms no deadline", async () => {
    const t = manualTimer()
    const pv = provider(fakeSink().sink, { setTimer: t.setTimer })
    await pv.port.adopt(request({ background: { promotable: true, jobTimeoutMs: "infinite" } }).req)
    expect(t.armed).toHaveLength(0)
    expect(pv.runtime.service.store.get("j1")?.timeoutMs).toBeNull()
  })

  test("settle posts once with the raw result, clears the deadline, and archives", async () => {
    const t = manualTimer()
    const { posts, sink } = fakeSink("accepted")
    const pv = provider(sink, { setTimer: t.setTimer })
    const { req, pending } = request()
    const { jobId } = await pv.port.adopt(req)
    pending.resolve({ content: "3 matches", isError: false })
    await settledOf(pv, jobId)
    await Bun.sleep(5)
    expect(posts).toHaveLength(1)
    const c = posts[0]
    expect(c).toMatchObject({
      jobId: "j1",
      callId: "toolu_1",
      tool: "Grep",
      title: "TODO",
      status: "done",
      exitCode: 0,
      result: { content: "3 matches", isError: false },
    })
    expect(t.armed[0]?.cleared).toBe(true)
    const store = pv.runtime.service.store
    expect(store.listActive()).toHaveLength(0)
    expect(store.get("j1")?.state.status).toBe("exited")
    expect(store.readResult("j1")?.content).toBe("3 matches")
    expect(pv.runtime.registry.has("j1")).toBe(false)
  })

  for (const answer of ["duplicate", "orphan"] as const) {
    test(`a ${answer} answer also archives the job`, async () => {
      const { posts, sink } = fakeSink(answer)
      const pv = provider(sink)
      const { req, pending } = request()
      const { jobId } = await pv.port.adopt(req)
      pending.resolve({ content: "x", isError: false })
      await settledOf(pv, jobId)
      expect(posts).toHaveLength(1)
      expect(pv.runtime.service.store.listActive()).toHaveLength(0)
    })
  }

  test("a retry answer keeps the job active, and the retry beat posts it again", async () => {
    const t = manualTimer()
    const answers: PostAnswer[] = ["retry", "retry", "accepted"]
    const posts: string[] = []
    const sink: JobResultSink = {
      post(c) {
        posts.push(c.jobId)
        return answers.shift() ?? "accepted"
      },
    }
    const pv = provider(sink, { setTimer: t.setTimer })
    const { req, pending } = request({ background: undefined })
    const { jobId } = await pv.port.adopt(req)
    pending.resolve({ content: "x", isError: false })
    await settledOf(pv, jobId)
    // Not archived, and waiting for the beat.
    const store = pv.runtime.service.store
    expect(store.listActive().map((r): string => r.id)).toEqual(["j1"])
    expect(pv.retryIds()).toEqual(["j1"])
    const beat = t.armed.find((a) => a.ms === RETRY_POST_MS && !a.cleared)
    expect(beat).toBeDefined()
    beat?.fn()
    // The second try is `retry` again: a new beat.
    expect(posts).toEqual(["j1", "j1"])
    expect(store.listActive()).toHaveLength(1)
    const next = t.armed.filter((a) => a.ms === RETRY_POST_MS)
    expect(next).toHaveLength(2)
    next[1]?.fn()
    expect(posts).toEqual(["j1", "j1", "j1"])
    expect(store.listActive()).toHaveLength(0)
    expect(pv.retryIds()).toEqual([])
    // No more beats.
    expect(t.armed.filter((a) => a.ms === RETRY_POST_MS)).toHaveLength(2)
  })

  test("a retry job is posted again at the next settle, and dispose stops the beat", async () => {
    const t = manualTimer()
    const answers: PostAnswer[] = ["retry"]
    const posts: string[] = []
    const sink: JobResultSink = {
      post(c) {
        posts.push(c.jobId)
        return answers.shift() ?? "accepted"
      },
    }
    const pv = provider(sink, { setTimer: t.setTimer })
    const first = request()
    const a = await pv.port.adopt(first.req)
    first.pending.resolve({ content: "x", isError: false })
    await settledOf(pv, a.jobId)
    expect(pv.retryIds()).toEqual(["j1"])
    const second = request({ callId: "toolu_2" })
    const b = await pv.port.adopt(second.req)
    second.pending.resolve({ content: "y", isError: false })
    await settledOf(pv, b.jobId)
    expect(posts).toEqual(["j1", "j1", "j2"])
    expect(pv.runtime.service.store.listActive()).toHaveLength(0)
    pv.dispose()
    expect(t.armed.filter((x) => x.ms === RETRY_POST_MS).every((x) => x.cleared)).toBe(true)
  })

  test("a sink that throws keeps the job active, and the next start posts it again", async () => {
    const bad = fakeSink("throw")
    const pv = provider(bad.sink)
    const { req, pending } = request()
    const { jobId } = await pv.port.adopt(req)
    pending.resolve({ content: "x", isError: false })
    await settledOf(pv, jobId)
    expect(bad.posts).toHaveLength(1)
    const active = pv.runtime.service.store.listActive()
    expect(active.map((r): string => `${r.id}:${r.state.status}`)).toEqual(["j1:exited"])
    resetJobsRuntimes()
    const good = fakeSink("accepted")
    const again = provider(good.sink)
    expect(good.posts.map((c) => c.jobId)).toEqual(["j1"])
    expect(good.posts[0]?.result.content).toBe("x")
    expect(again.runtime.service.store.listActive()).toHaveLength(0)
  })

  test("a rejected pending settles failed", async () => {
    const { posts, sink } = fakeSink()
    const pv = provider(sink)
    const { req, pending } = request()
    const { jobId } = await pv.port.adopt(req)
    pending.reject(new Error("boom"))
    await settledOf(pv, jobId)
    expect(posts[0]?.status).toBe("failed")
    expect(posts[0]?.result.content).toContain("boom")
  })

  test("a registry stop aborts the call, and the job settles stopped", async () => {
    const { posts, sink } = fakeSink()
    const pv = provider(sink)
    const { req, aborts, pending } = request()
    const { jobId } = await pv.port.adopt(req)
    expect(await pv.jobs.stop(jobId, "user said stop")).toBe(true)
    expect(aborts).toEqual(["user said stop"])
    pending.resolve({ content: "aborted", isError: true })
    await settledOf(pv, jobId)
    expect(posts[0]?.status).toBe("stopped")
    expect(await pv.jobs.stop(jobId)).toBe(false)
  })
})

describe("start reconcile", () => {
  test("a running job of a dead harness is posted lost and archived", async () => {
    const store = new JobStore(dir, SID).open()
    const id = store.mint()
    store.put({
      id,
      kind: "in-process",
      tool: "Grep",
      title: "TODO",
      callId: "toolu_9",
      inputSummary: "{}",
      cwd: dir,
      ownerPid: pid(DEAD),
      ownerStartedAt: 1,
      timeoutMs: null,
      spawnedAt: 1,
      spec: { kind: "in-process" },
      state: { status: "running" },
    })
    const { posts, sink } = fakeSink("orphan")
    const io: ReconcileIO = { ...allAlive, alive: (p) => p !== DEAD }
    const pv = createJobsProvider(ctxOf(sink), { sessionsDir: dir, reconcileIO: io })
    expect(posts).toHaveLength(1)
    expect(posts[0]).toMatchObject({
      jobId: id,
      callId: "toolu_9",
      status: "lost",
      note: LOST_NOTE,
    })
    expect(pv.runtime.service.store.listActive()).toHaveLength(0)
    expect((await pv.jobs.status(id))?.status).toBe("lost")
  })
})

describe("title", () => {
  test("titleOf takes the first field that names the work", () => {
    expect(titleOf({ command: "npm test", description: "run tests" })).toBe("run tests")
    expect(titleOf({ pattern: "a\nb" })).toBe("a b")
    expect(titleOf({ other: 1 })).toBe("")
    expect(titleOf(null)).toBe("")
  })
})

describe("jobs client on a real process", () => {
  const started: string[] = []
  afterAll(() => {
    for (const p of started) {
      const n = Number(p)
      if (Number.isFinite(n) && groupAlive(n)) killGroup(n, "SIGKILL")
    }
  })

  function realProvider(sink: JobResultSink): JobsProvider {
    return provider(sink, { runnerArgv: RUNNER_ARGV, reconcileIO: allAlive })
  }

  test("start runs the argv, status and list see it, the result is posted", async () => {
    const { posts, sink } = fakeSink()
    const pv = realProvider(sink)
    const { jobId } = await pv.jobs.start({
      tool: "Bash",
      argv: ["bash", "-c", "echo hello-job; exit 0"],
      cwd: dir,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      timeoutMs: null,
      description: "say hello",
    })
    const rec = pv.runtime.service.store.get(jobId)
    if (rec?.runnerPid) started.push(String(rec.runnerPid))
    const view = await pv.jobs.status(jobId)
    expect(view?.tool).toBe("Bash")
    expect(view?.callId).toBeUndefined()
    expect(["running", "done"]).toContain(view?.status ?? "")
    expect((await pv.jobs.list()).map((v) => v.jobId)).toContain(jobId)
    await settledOf(pv, jobId)
    expect(posts).toHaveLength(1)
    expect(posts[0]).toMatchObject({ jobId, tool: "Bash", title: "say hello", status: "done" })
    expect(posts[0]?.callId).toBeUndefined()
    expect(posts[0]?.result.content).toContain("hello-job")
    expect((await pv.jobs.status(jobId))?.status).toBe("done")
    expect(await pv.jobs.list()).toHaveLength(0)
    expect(existsSync(join(dir, `${SID}.jobs`, `${jobId}.result.json`))).toBe(true)
  }, 15_000)

  test("stop ends a running process job with status stopped", async () => {
    const { posts, sink } = fakeSink()
    const pv = realProvider(sink)
    const { jobId } = await pv.jobs.start({
      tool: "Bash",
      argv: ["bash", "-c", "sleep 30"],
      cwd: dir,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      timeoutMs: null,
    })
    const rec = pv.runtime.service.store.get(jobId)
    if (rec?.runnerPid) started.push(String(rec.runnerPid))
    await Bun.sleep(300)
    expect(await pv.jobs.stop(jobId, "test stop")).toBe(true)
    await settledOf(pv, jobId)
    expect(posts).toHaveLength(1)
    expect(posts[0]?.status).toBe("stopped")
    expect((await pv.jobs.status(jobId))?.status).toBe("stopped")
  }, 15_000)

  test("status of an unknown id is undefined, stop of it is false", async () => {
    const pv = realProvider(fakeSink().sink)
    expect(await pv.jobs.status("j404")).toBeUndefined()
    expect(await pv.jobs.stop("j404")).toBe(false)
  })
})
