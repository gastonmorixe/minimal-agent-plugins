import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { type Kit, makeKit } from "./__fixtures__/kit.ts"
import handler from "./job_wait.ts"

let kit: Kit
beforeEach(() => {
  kit = makeKit()
})
afterEach(() => kit.done())

const exited = (t: number, exitCode = 0) => ({ status: "exited" as const, endedAt: t, exitCode })

describe("JobWait", () => {
  test("a finished job gives its result at once", async () => {
    const r = kit.job()
    kit.settle(r.id, exited(kit.clock.t + 93_000, 1), "exit 1\nsuite A failed", true)
    const started = performance.now()
    const out = await handler(kit.ctx({ id: r.id, timeoutMs: 60_000 }))
    expect(performance.now() - started).toBeLessThan(500)
    expect(out.content).toContain("Job j1 (Bash: npm test) failed (exit 1) after 1m33s.")
    expect(out.content).toContain("suite A failed")
  })

  test("a job that ends during the wait gives its result", async () => {
    const r = kit.job()
    setTimeout(() => {
      kit.rt.service.settle(r.id, exited(kit.clock.t + 2000), {
        content: "all green",
        isError: false,
      })
    }, 30)
    const out = await handler(kit.ctx({ id: r.id, timeoutMs: 5_000 }))
    expect(out.content).toContain("Job j1 (Bash: npm test) done after 2s.")
    expect(out.content).toContain("all green")
    expect(out.is_error).toBeUndefined()
  })

  test("a live handle that settles wakes the wait before the next poll", async () => {
    const slow = makeKit()
    try {
      const r = slow.job()
      let wake: () => void = () => {}
      const settled = new Promise<void>((resolve) => {
        wake = resolve
      })
      slow.registry.track(r.id, { stop: () => {}, settled })
      const waiting = handler(slow.ctx({ id: r.id, timeoutMs: 5_000 }))
      slow.rt.service.settle(r.id, exited(slow.clock.t + 1000), { content: "fast", isError: false })
      wake()
      expect((await waiting).content).toContain("fast")
    } finally {
      slow.done()
    }
  })

  test("a timeout leaves the job running and says so", async () => {
    const r = kit.job()
    const started = performance.now()
    const out = await handler(kit.ctx({ id: r.id, timeoutMs: 40 }))
    expect(performance.now() - started).toBeGreaterThanOrEqual(30)
    expect(out.is_error).toBeUndefined()
    expect(out.content).toContain("Job j1 (Bash: npm test): running 0s.")
    expect(out.content).toContain("has not ended after 0s. It goes on.")
    expect(kit.rt.service.store.get(r.id)?.state.status).toBe("running")
  })

  test("timeoutMs 0 checks once and does not wait", async () => {
    const r = kit.job()
    const started = performance.now()
    const out = await handler(kit.ctx({ id: r.id, timeoutMs: 0 }))
    expect(performance.now() - started).toBeLessThan(200)
    expect(out.content).toContain("It goes on")
  })

  test("an abort ends the wait and the job goes on", async () => {
    const r = kit.job()
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 30)
    const out = await handler(kit.ctx({ id: r.id, timeoutMs: 60_000 }, { abort: ac.signal }))
    expect(out.content).toContain("The wait was aborted. The job goes on.")
    expect(kit.rt.service.store.get(r.id)?.state.status).toBe("running")
  })

  test("a signal that is already aborted ends the wait at once", async () => {
    const r = kit.job()
    const ac = new AbortController()
    ac.abort()
    const out = await handler(kit.ctx({ id: r.id, timeoutMs: 60_000 }, { abort: ac.signal }))
    expect(out.content).toContain("The wait was aborted.")
  })

  test("a queued job is waited for like a running one", async () => {
    const r = kit.job({
      state: { status: "queued", since: kit.clock.t, errno: "EAGAIN", attempts: 2 },
    })
    const out = await handler(kit.ctx({ id: r.id, timeoutMs: 20 }))
    expect(out.content).toContain("queued 0s (EAGAIN, 2 tries)")
  })

  test("an archived job and a lost job give their result", async () => {
    const r = kit.job()
    kit.rt.service.store.put({
      ...r,
      state: { status: "lost", endedAt: kit.clock.t + 1000, note: "the harness stopped" },
    })
    const out = await handler(kit.ctx({ id: r.id, timeoutMs: 1000 }))
    expect(out.content).toContain("lost (the harness stopped)")
    expect(out.content).toContain("The job was lost: the harness stopped.")
  })

  test("a big result is cut to the byte budget", async () => {
    const small = makeKit({ maxReadBytes: 1_024 })
    try {
      const r = small.job()
      small.settle(r.id, exited(small.clock.t + 1000), `HEAD${"y".repeat(9_000)}TAIL`)
      const out = await handler(small.ctx({ id: r.id, timeoutMs: 100 }))
      expect(out.content).toContain("HEAD")
      expect(out.content.endsWith("TAIL")).toBe(true)
      expect(Buffer.byteLength(out.content)).toBeLessThan(1_300)
    } finally {
      small.done()
    }
  })

  test("a bad input and an unknown job are errors", async () => {
    expect((await handler(kit.ctx({}))).is_error).toBe(true)
    expect((await handler(kit.ctx({ id: "j1", timeoutMs: -5 }))).content).toContain(
      "timeoutMs must be",
    )
    expect((await handler(kit.ctx({ id: "j9" }))).content).toBe(
      "JobWait: no job j9 in this session.",
    )
  })
})
