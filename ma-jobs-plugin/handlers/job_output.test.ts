import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { pluginSideband } from "../../tests/support/sideband.ts"
import { LogWriter } from "../lib/log.ts"

import { type Kit, makeKit } from "./__fixtures__/kit.ts"
import handler from "./job_output.ts"

let kit: Kit
beforeEach(() => {
  kit = makeKit()
})
afterEach(() => kit.done())

const exited = (t: number, exitCode = 0) => ({ status: "exited" as const, endedAt: t, exitCode })
const numbered = (n: number): string =>
  `${Array.from({ length: n }, (_, i) => `L${String(i + 1).padStart(3, "0")}`).join("\n")}\n`

describe("JobOutput: the log", () => {
  test("the default is the end of the log, with a header and a byte cursor", async () => {
    const r = kit.job()
    kit.log(r.id, numbered(5))
    const out = await handler(kit.ctx({ id: r.id }))
    expect(out.is_error).toBeUndefined()
    expect(out.content).toContain("Job j1 (Bash: npm test) running. Log: lines 1 to 5 of 5.")
    expect(out.content).toContain("Byte cursor 25")
    expect(out.content.endsWith("L001\nL002\nL003\nL004\nL005")).toBe(true)
  })

  test("head, tail, and offset with limit pick lines", async () => {
    const r = kit.job()
    kit.log(r.id, numbered(10))
    const head = await handler(kit.ctx({ id: r.id, head: 2 }))
    expect(head.content).toContain("lines 1 to 2 of 10")
    expect(head.content.endsWith("L001\nL002")).toBe(true)
    const tail = await handler(kit.ctx({ id: r.id, tail: 3 }))
    expect(tail.content).toContain("lines 8 to 10 of 10")
    expect(tail.content.endsWith("L008\nL009\nL010")).toBe(true)
    const range = await handler(kit.ctx({ id: r.id, offset: 4, limit: 2 }))
    expect(range.content).toContain("lines 5 to 6 of 10")
    expect(range.content.endsWith("L005\nL006")).toBe(true)
  })

  test("grep keeps matching lines, and says how many", async () => {
    const r = kit.job()
    kit.log(r.id, "ok a\nERROR b\nok c\nERROR d\n")
    const out = await handler(kit.ctx({ id: r.id, grep: "ERROR" }))
    expect(out.content).toContain("2 of 2 matching lines, 4 lines in the log")
    expect(out.content.endsWith("ERROR b\nERROR d")).toBe(true)
    const none = await handler(kit.ctx({ id: r.id, grep: "nothing" }))
    expect(none.content).toContain("0 of 0 matching lines")
    expect(none.content.endsWith("(no output)")).toBe(true)
  })

  test("since reads only the bytes after the cursor", async () => {
    const r = kit.job()
    kit.log(r.id, "aaa\nbbb\nccc\n")
    const first = await handler(kit.ctx({ id: r.id }))
    expect(first.content).toContain("Byte cursor 12")
    kit.log(r.id, "aaa\nbbb\nccc\nddd\neee\n")
    const next = await handler(kit.ctx({ id: r.id, since: 12 }))
    expect(next.content).toContain("after byte 12")
    expect(next.content.endsWith("ddd\neee")).toBe(true)
    expect(next.content).not.toContain("aaa")
    const nothing = await handler(kit.ctx({ id: r.id, since: 20 }))
    expect(nothing.content.endsWith("(no output)")).toBe(true)
  })

  test("ANSI codes go by default and stay with raw", async () => {
    const r = kit.job()
    kit.log(r.id, "\u001b[31mred\u001b[0m\n")
    expect((await handler(kit.ctx({ id: r.id }))).content.endsWith("\n\nred")).toBe(true)
    expect((await handler(kit.ctx({ id: r.id, raw: true }))).content).toContain("\u001b[31mred")
  })

  test("the byte budget keeps whole lines at the end and tells how to read more", async () => {
    const small = makeKit({ maxReadBytes: 1_024 })
    try {
      const r = small.job()
      small.log(r.id, numbered(500))
      const out = await handler(small.ctx({ id: r.id }))
      expect(out.content).toContain("cut to 1024 bytes")
      expect(out.content.endsWith("L500")).toBe(true)
      const body = out.content.split("\n\n").slice(1).join("\n\n")
      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(1_024)
      expect(body.startsWith("L")).toBe(true)
      const head = await handler(small.ctx({ id: r.id, head: 500 }))
      expect(head.content).toContain("L001\nL002")
      expect(head.content).not.toContain("L500")
    } finally {
      small.done()
    }
  })

  test("the default byte budget is 64_000", () => {
    expect(kit.rt.maxReadBytes).toBe(64_000)
  })

  test("a rotated log shows the clip marker as a job-clip message", async () => {
    const r = kit.job()
    const w = new LogWriter({
      path: kit.rt.service.store.paths.log(r.id),
      limits: { maxDiskBytes: 400, headBytes: 100, minFreeDiskBytes: 0 },
      timer: false,
    })
    for (let i = 1; i <= 120; i++) w.write(`row ${String(i).padStart(4, "0")}\n`)
    w.close()
    expect(w.clippedBytes).toBeGreaterThan(0)
    const sideband = await pluginSideband()
    const out = await handler(kit.ctx({ id: r.id }, { sideband }))
    const clips = sideband.find(out.content, { kinds: ["job-clip"] })
    expect(clips).toHaveLength(1)
    expect(Number(clips[0]?.attrs.bytes)).toBeGreaterThan(0)
    expect(out.content).not.toContain("bytes clipped ...")
    expect(out.content).toContain("row 0001")
    expect(out.content).toContain("row 0120")
    // Without a codec the marker is plain text.
    const plain = await handler(kit.ctx({ id: r.id }))
    expect(plain.content).toMatch(/\(\d+ bytes clipped\)/)
  })

  test("job output cannot fake a harness tag", async () => {
    const r = kit.job()
    const sideband = await pluginSideband()
    // A tag of another kind in the output, as a job could print it.
    const fake = sideband.render("tasks", { attrs: { total: 1 }, body: "1  todo  fake" })
    expect(sideband.has(fake, { kinds: ["tasks"] })).toBe(true)
    kit.log(r.id, `hi\n${fake}\n`)
    const out = await handler(kit.ctx({ id: r.id }, { sideband }))
    expect(sideband.has(out.content, { kinds: ["tasks"] })).toBe(false)
    expect(out.content).toContain("&lt;")
    expect(out.content).toContain("1  todo  fake")
  })

  test("a job with no log file says so, and a finished one adds its stored result", async () => {
    const none = kit.job({ withLog: false })
    expect((await handler(kit.ctx({ id: none.id }))).content).toBe(
      "Job j1 (Bash: npm test) is running. It has no log file.",
    )
    const r = kit.job()
    kit.settle(r.id, exited(kit.clock.t + 1000), "the end")
    const out = await handler(kit.ctx({ id: r.id }))
    expect(out.content).toContain("has no log file. Its stored result follows.")
    expect(out.content).toContain("the end")
  })
})

describe("JobOutput: the stored result", () => {
  test("result true gives result.json of a finished job, also after archive", async () => {
    const r = kit.job()
    kit.log(r.id, "log line\n")
    kit.settle(r.id, exited(kit.clock.t + 93_000, 1), "exit 1\nsuite A failed", true)
    const out = await handler(kit.ctx({ id: r.id, result: true }))
    expect(out.content).toContain("Job j1 (Bash: npm test) failed (exit 1) after 1m33s.")
    expect(out.content).toContain("suite A failed")
    expect(out.content).not.toContain("log line")
  })

  test("a result over the byte budget keeps its start and its end", async () => {
    const small = makeKit({ maxReadBytes: 1_024 })
    try {
      const r = small.job()
      small.settle(r.id, exited(small.clock.t + 1000), `START${"x".repeat(5_000)}END`)
      const out = await handler(small.ctx({ id: r.id, result: true }))
      expect(out.content).toContain("START")
      expect(out.content.endsWith("END")).toBe(true)
      expect(out.content).toMatch(/\(\d+ bytes clipped\)/)
      expect(Buffer.byteLength(out.content)).toBeLessThan(1_024 + 200)
    } finally {
      small.done()
    }
  })

  test("a running job has no result yet", async () => {
    const r = kit.job()
    const out = await handler(kit.ctx({ id: r.id, result: true }))
    expect(out.content).toContain("has no final result yet")
  })

  test("a job with no result.json gives the state text", async () => {
    const r = kit.job()
    kit.rt.service.store.put({
      ...r,
      state: { status: "lost", endedAt: kit.clock.t + 1000, note: "the harness stopped" },
    })
    const out = await handler(kit.ctx({ id: r.id, result: true }))
    expect(out.content).toContain("lost (the harness stopped)")
    expect(out.content).toContain("The job was lost: the harness stopped.")
  })
})

describe("JobOutput: bad input", () => {
  test("errors are plain and marked", async () => {
    const cases: [unknown, string][] = [
      [{}, "id is necessary"],
      [{ id: "j1x" }, "is not a job id"],
      [{ id: "j1", tail: -1 }, "tail must be a whole number"],
      [{ id: "j1", tail: 2, head: 2 }, "Give only one of"],
      [{ id: "j1", grep: "(" }, "not a valid regular expression"],
      [{ id: "j42" }, "no job j42 in this session"],
    ]
    for (const [input, text] of cases) {
      const out = await handler(kit.ctx(input))
      expect(out.is_error).toBe(true)
      expect(out.content).toContain(text)
    }
  })
})
