import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { fakeLive, type Kit, makeKit } from "./__fixtures__/kit.ts"
import handler from "./job_stop.ts"

let kit: Kit
beforeEach(() => {
  kit = makeKit()
})
afterEach(() => kit.done())

const stopped = (t: number, reason: string) => ({ status: "stopped" as const, endedAt: t, reason })
const queuedState = () => ({
  status: "queued" as const,
  since: kit.clock.t,
  errno: "EAGAIN",
  attempts: 1,
})

/** A live handle whose stop settles the job, as `superviseJob` does. */
function liveThatSettles(id: string, delayMs = 0) {
  const calls: string[] = []
  const stop = (reason: string): void => {
    calls.push(reason)
    const end = (): void => {
      kit.rt.service.settle(id, stopped(kit.clock.t, reason), {
        content: `Job ${id} was stopped: ${reason}`,
        isError: true,
      })
    }
    if (delayMs === 0) end()
    else setTimeout(end, delayMs)
  }
  kit.registry.track(id, { stop })
  return { calls }
}

describe("JobStop", () => {
  test("a running job: calls its live stop and reports stopped", async () => {
    const r = kit.job()
    const live = liveThatSettles(r.id)
    const out = await handler(kit.ctx({ id: r.id, reason: "not needed" }))
    expect(live.calls).toEqual(["not needed"])
    expect(out.is_error).toBeUndefined()
    expect(out.content).toBe("Stopped job j1 (Bash: npm test).")
    expect(kit.rt.service.store.get(r.id)?.state.status).toBe("stopped")
  })

  test("the default reason is stopped by request", async () => {
    const r = kit.job()
    liveThatSettles(r.id)
    await handler(kit.ctx({ id: r.id }))
    expect(kit.rt.service.store.get(r.id)?.state).toMatchObject({
      status: "stopped",
      reason: "stopped by request",
    })
  })

  test("a stop that settles a little later still gives stopped", async () => {
    const r = kit.job()
    liveThatSettles(r.id, 30)
    const out = await handler(kit.ctx({ id: r.id }))
    expect(out.content).toBe("Stopped job j1 (Bash: npm test).")
  })

  test("a stop that does not settle in time says the request was sent", async () => {
    const r = kit.job()
    const live = fakeLive()
    kit.registry.track(r.id, live)
    const out = await handler(kit.ctx({ id: r.id }))
    expect(live.calls).toHaveLength(1)
    expect(out.is_error).toBeUndefined()
    expect(out.content).toContain("The stop of job j1")
    expect(out.content).toContain("has not ended yet")
  })

  test("a running job with no live handle is an error that says so", async () => {
    const r = kit.job()
    const out = await handler(kit.ctx({ id: r.id }))
    expect(out.is_error).toBe(true)
    expect(out.content).toContain("this process holds no handle")
    expect(kit.rt.service.store.get(r.id)?.state.status).toBe("running")
  })

  test("a queued job leaves the queue and settles stopped, with a completion", async () => {
    const r = kit.job({ state: queuedState() })
    kit.queue.submit(
      r.id,
      () => {
        throw Object.assign(new Error("no"), { code: "EAGAIN" })
      },
      { started: () => {}, failed: () => {} },
    )
    expect(kit.queue.has(r.id)).toBe(true)
    const out = await handler(kit.ctx({ id: r.id, reason: "changed my mind" }))
    expect(out.content).toBe("Job j1 (Bash: npm test) was queued. It is stopped and never started.")
    expect(kit.queue.has(r.id)).toBe(false)
    expect(kit.rt.service.store.get(r.id)?.state).toMatchObject({
      status: "stopped",
      reason: "changed my mind",
    })
    expect(kit.completions).toHaveLength(1)
    expect(kit.completions[0]).toMatchObject({ jobId: "j1", status: "stopped" })
    expect(kit.rt.service.store.readResult(r.id)?.content).toContain(
      "was stopped before it started",
    )
  })

  test("a queued job that is not in this queue is an error", async () => {
    const r = kit.job({ state: queuedState() })
    const out = await handler(kit.ctx({ id: r.id }))
    expect(out.is_error).toBe(true)
    expect(out.content).toContain("does not hold its queue")
  })

  test("a finished job gives a clear message and changes nothing", async () => {
    const r = kit.job()
    kit.rt.service.settle(
      r.id,
      { status: "exited", endedAt: kit.clock.t + 1, exitCode: 1 },
      { content: "x", isError: true },
    )
    const live = fakeLive()
    kit.registry.track(r.id, live)
    const out = await handler(kit.ctx({ id: r.id }))
    expect(out.content).toBe("Job j1 (Bash: npm test) already ended: failed. Nothing to stop.")
    expect(out.is_error).toBeUndefined()
    expect(live.calls).toEqual([])
  })

  test("an archived job is also finished", async () => {
    const r = kit.job()
    kit.settle(r.id, { status: "exited", endedAt: kit.clock.t + 1, exitCode: 0 })
    const out = await handler(kit.ctx({ id: r.id }))
    expect(out.content).toContain("already ended: done. Nothing to stop.")
  })

  test("an unknown id and a bad id are errors", async () => {
    expect((await handler(kit.ctx({ id: "j77" }))).content).toBe(
      "JobStop: no job j77 in this session.",
    )
    expect((await handler(kit.ctx({}))).is_error).toBe(true)
    expect((await handler(kit.ctx({ id: "abc" }))).content).toContain("is not a job id")
  })

  test("all stops every running and queued job and skips the finished ones", async () => {
    const a = kit.job({ title: "a" })
    const b = kit.job({ title: "b" })
    const c = kit.job({ title: "c" })
    kit.rt.service.settle(
      c.id,
      { status: "exited", endedAt: kit.clock.t, exitCode: 0 },
      { content: "", isError: false },
    )
    const la = liveThatSettles(a.id)
    const lb = liveThatSettles(b.id)
    const out = await handler(kit.ctx({ id: "all", reason: "cleanup" }))
    expect(la.calls).toEqual(["cleanup"])
    expect(lb.calls).toEqual(["cleanup"])
    expect(out.content.split("\n")).toEqual([
      "Stopped job j1 (Bash: a).",
      "Stopped job j2 (Bash: b).",
    ])
    expect(kit.rt.service.store.get("j3")?.state.status).toBe("exited")
  })

  test("all also cancels a queued job", async () => {
    const q = kit.job({ state: queuedState() })
    kit.queue.submit(
      q.id,
      () => {
        throw Object.assign(new Error("no"), { code: "EAGAIN" })
      },
      { started: () => {}, failed: () => {} },
    )
    const run = kit.job()
    liveThatSettles(run.id)
    const out = await handler(kit.ctx({ id: "all" }))
    expect(out.content).toContain("Job j1 (Bash: npm test) was queued.")
    expect(out.content).toContain("Stopped job j2")
  })

  test("all with nothing open says so", async () => {
    expect((await handler(kit.ctx({ id: "all" }))).content).toBe(
      "No job is running or queued. Nothing to stop.",
    )
  })
})
