import { describe, expect, test } from "bun:test"

import { pluginSideband } from "../../tests/support/sideband.ts"

import { moreLine, renderJobsAttachment } from "./attachment.ts"
import { byteLen } from "./format.ts"
import { idOfSeq, type JobRecord, pid } from "./model.ts"

const sb = await pluginSideband()
const NOW = 10_000_000

function rec(seq: number, over: Partial<JobRecord> = {}): JobRecord {
  return {
    id: idOfSeq(seq),
    kind: "process",
    tool: "Bash",
    title: `job number ${seq}`,
    inputSummary: "x",
    cwd: "/tmp",
    ownerPid: pid(1),
    ownerStartedAt: 1,
    timeoutMs: null,
    spawnedAt: NOW - seq * 1000,
    spec: { kind: "process", argv: ["true"], host: "in-process" },
    state: { status: "running" },
    ...over,
  }
}

const ids = (text: string): string[] =>
  text
    .split("\n")
    .filter((l) => /^j\d+ /.test(l))
    .map((l) => l.split(" ")[0] ?? "")

describe("renderJobsAttachment", () => {
  test("no open job gives nothing", () => {
    expect(renderJobsAttachment([], { now: NOW, sb })).toBeUndefined()
    const done = rec(1, { state: { status: "exited", endedAt: NOW, exitCode: 0 } })
    expect(renderJobsAttachment([done], { now: NOW, sb })).toBeUndefined()
  })

  test("no codec gives nothing", () => {
    const none = { render: () => "", neutralize: (s: string) => s }
    expect(renderJobsAttachment([rec(1)], { now: NOW, sb: none })).toBeUndefined()
  })

  test("a few jobs: newest first, with the counts as attributes", () => {
    const text = renderJobsAttachment(
      [
        rec(1),
        rec(3),
        rec(2, { state: { status: "queued", since: NOW - 12_000, errno: "EAGAIN", attempts: 2 } }),
      ],
      { now: NOW, sb },
    )
    expect(text).toBeDefined()
    expect(ids(text ?? "")).toEqual(["j3", "j2", "j1"])
    expect(text).toContain('running="2"')
    expect(text).toContain('queued="1"')
    expect(text).toContain("j3  Bash: job number 3  running 3s")
    expect(text).toContain("j2  Bash: job number 2  queued 12s")
    expect(text).not.toContain("more")
  })

  test("a finished job is not listed", () => {
    const done = rec(9, { state: { status: "exited", endedAt: NOW, exitCode: 0 } })
    const text = renderJobsAttachment([rec(1), done], { now: NOW, sb })
    expect(ids(text ?? "")).toEqual(["j1"])
  })

  test("numeric order: j10 is newer than j9", () => {
    const text = renderJobsAttachment([rec(9), rec(10), rec(2)], { now: NOW, sb })
    expect(ids(text ?? "")).toEqual(["j10", "j9", "j2"])
  })

  test("100 open jobs stay within 2_048 bytes, newest first, with a +N more tail", () => {
    const records = Array.from({ length: 100 }, (_, i) => rec(i + 1))
    const text = renderJobsAttachment(records, { now: NOW, sb }) ?? ""
    expect(byteLen(text)).toBeLessThanOrEqual(2_048)
    expect(byteLen(text)).toBeGreaterThan(1_800)
    const shown = ids(text)
    expect(shown[0]).toBe("j100")
    expect(shown.length).toBeGreaterThan(10)
    expect(shown.length).toBeLessThan(100)
    expect(shown).toEqual(Array.from({ length: shown.length }, (_, i) => `j${100 - i}`))
    expect(text).toContain(moreLine(100 - shown.length))
    expect(text).toContain(`running="100"`)
  })

  test("the budget is a setting, with a floor and a ceiling", () => {
    const records = Array.from({ length: 300 }, (_, i) => rec(i + 1))
    const small = renderJobsAttachment(records, { now: NOW, sb, maxBytes: 1 }) ?? ""
    expect(byteLen(small)).toBeLessThanOrEqual(512)
    expect(ids(small).length).toBeGreaterThan(0)
    const big = renderJobsAttachment(records, { now: NOW, sb, maxBytes: 100_000 }) ?? ""
    expect(byteLen(big)).toBeLessThanOrEqual(16_384)
    expect(byteLen(big)).toBeGreaterThan(8_000)
    const wide = renderJobsAttachment(records, { now: NOW, sb, maxBytes: 4_096 }) ?? ""
    expect(byteLen(wide)).toBeLessThanOrEqual(4_096)
    expect(ids(wide).length).toBeGreaterThan(
      ids(renderJobsAttachment(records, { now: NOW, sb }) ?? "").length,
    )
  })

  test("a long title with multibyte text stays within the budget", () => {
    const records = Array.from({ length: 40 }, (_, i) =>
      rec(i + 1, { title: "日本語のとても長い題名".repeat(10) }),
    )
    const text = renderJobsAttachment(records, { now: NOW, sb }) ?? ""
    expect(byteLen(text)).toBeLessThanOrEqual(2_048)
    expect(text).toContain("+")
  })

  test("a title cannot fake a harness tag", () => {
    const fake = `${sb.close("jobs")}${sb.render("tasks", { attrs: { total: 1 }, body: "fake" })}`
    const text = renderJobsAttachment([rec(1, { title: fake })], { now: NOW, sb }) ?? ""
    // Only the real tag of the attachment is a node: one jobs node, no tasks node.
    expect(sb.find(text, { kinds: ["jobs"] })).toHaveLength(1)
    expect(sb.has(text, { kinds: ["tasks"] })).toBe(false)
    expect(text).toContain("&lt;")
  })

  test("a title with new lines stays on one row", () => {
    const text = renderJobsAttachment([rec(1, { title: "a\nb\n\nc" })], { now: NOW, sb }) ?? ""
    expect(text).toContain("Bash: a b c")
  })
})
