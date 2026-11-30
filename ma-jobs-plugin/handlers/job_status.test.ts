import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { pluginSideband } from "../../tests/support/sideband.ts"

import { type Kit, makeKit } from "./__fixtures__/kit.ts"
import handler from "./job_status.ts"

let kit: Kit
beforeEach(() => {
  kit = makeKit()
})
afterEach(() => kit.done())

const exited = (t: number, exitCode = 0) => ({ status: "exited" as const, endedAt: t, exitCode })

describe("JobStatus: one job", () => {
  test("a running job shows its status, the input and the recent output", async () => {
    const r = kit.job({ title: "npm test", timeoutMs: 600_000 })
    kit.log(r.id, "one\ntwo\nthree\n")
    kit.clock.t += 72_000
    const out = await handler(kit.ctx({ id: r.id }))
    expect(out.is_error).toBeUndefined()
    expect(out.content).toContain("Job j1: Bash, npm test")
    expect(out.content).toContain("Status: running 1m12s deadline in 8m48s")
    expect(out.content).toContain("Input: npm test")
    expect(out.content).toContain("Do not poll")
    expect(out.content).toContain("Recent output:\none\ntwo\nthree")
  })

  test("a running job with a long log shows only the last lines", async () => {
    const r = kit.job()
    kit.log(r.id, `${Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n")}\n`)
    const out = await handler(kit.ctx({ id: r.id }))
    expect(out.content).toContain("line 50")
    expect(out.content).toContain("line 45")
    expect(out.content).not.toContain("line 44")
  })

  test("a queued job shows the errno and the tries", async () => {
    const r = kit.job({
      state: { status: "queued", since: kit.clock.t - 12_000, errno: "EAGAIN", attempts: 3 },
    })
    const out = await handler(kit.ctx({ id: r.id }))
    expect(out.content).toContain("Status: queued 12s (EAGAIN, 3 tries)")
  })

  test("a finished job in the active set points to its stored result", async () => {
    const r = kit.job()
    kit.rt.service.settle(r.id, exited(kit.clock.t + 5000, 1), { content: "boom", isError: true })
    const out = await handler(kit.ctx({ id: r.id }))
    expect(out.content).toContain("Status: failed (exit 1)")
    expect(out.content).toContain("JobOutput j1 and result true")
    expect(out.content).not.toContain("Recent output")
  })

  test("an archived job is found", async () => {
    const r = kit.job({ title: "old build" })
    kit.settle(r.id, exited(kit.clock.t + 3000))
    expect(kit.rt.service.store.listActive()).toEqual([])
    const out = await handler(kit.ctx({ id: r.id }))
    expect(out.content).toContain("Job j1: Bash, old build")
    expect(out.content).toContain("Status: done 3s")
  })

  test("an unknown id and a bad id are errors", async () => {
    const unknown = await handler(kit.ctx({ id: "j99" }))
    expect(unknown.is_error).toBe(true)
    expect(unknown.content).toBe("JobStatus: no job j99 in this session.")
    const bad = await handler(kit.ctx({ id: "nope" }))
    expect(bad.is_error).toBe(true)
    expect(bad.content).toContain('"nope" is not a job id')
  })

  test("a wrong trigger and a missing session id are errors", async () => {
    const wrong = await handler({ ...kit.ctx({}), trigger: { type: "inline_tag" } })
    expect(wrong.is_error).toBe(true)
    const none = await handler({ ...kit.ctx({}), agent: undefined })
    expect(none.content).toBe("JobStatus: no session id is available.")
  })
})

describe("JobStatus: the list", () => {
  test("an empty session says so", async () => {
    expect((await handler(kit.ctx({}))).content).toBe("No jobs in this session.")
  })

  test("open jobs come first, then finished ones, each in numeric order", async () => {
    const ids: string[] = []
    for (let i = 0; i < 12; i++) ids.push(kit.job({ title: `job ${i + 1}` }).id)
    // j2, j9 and j10 end: j2 and j9 go to the archive, j10 stays active (not posted).
    kit.settle("j2", exited(kit.clock.t + 1000))
    kit.settle("j9", exited(kit.clock.t + 1000, 2))
    kit.rt.service.settle("j10", exited(kit.clock.t + 1000), { content: "x", isError: false })
    const out = await handler(kit.ctx({}))
    const rows = out.content.split("\n").filter((l) => /^j\d+ /.test(l))
    expect(rows.map((l) => l.split(" ")[0])).toEqual([
      "j1",
      "j3",
      "j4",
      "j5",
      "j6",
      "j7",
      "j8",
      "j11",
      "j12",
      "j2",
      "j9",
      "j10",
    ])
    expect(out.content).toContain("Jobs: 9 running, 2 done, 1 not done.")
    expect(rows[9]).toContain("done")
    expect(rows[10]).toContain("failed (exit 2)")
  })

  test("the limit keeps only the newest finished jobs and says so", async () => {
    for (let i = 0; i < 5; i++) {
      const r = kit.job()
      kit.settle(r.id, exited(kit.clock.t + 1000))
    }
    const out = await handler(kit.ctx({ limit: 2 }))
    const rows = out.content.split("\n").filter((l) => /^j\d+ /.test(l))
    expect(rows.map((l) => l.split(" ")[0])).toEqual(["j4", "j5"])
    expect(out.content).toContain("Only the last 2 finished jobs are listed")
  })

  test("a title with a fake tag is neutralized when a codec is loaded", async () => {
    const sideband = await pluginSideband()
    const fake = sideband.render("jobs", { attrs: { running: 1 }, body: "j9  fake" })
    expect(sideband.has(fake, { kinds: ["jobs"] })).toBe(true)
    kit.job({ title: fake })
    const out = await handler(kit.ctx({}, { sideband }))
    expect(sideband.has(out.content, { kinds: ["jobs"] })).toBe(false)
    expect(out.content).toContain("&lt;")
  })
})
