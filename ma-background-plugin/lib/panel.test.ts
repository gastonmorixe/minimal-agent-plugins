import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import type { UiSetupContext } from "@minimal-agent/core/plugin-api/types/plugin"
import { displayWidth, stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"

import { TEST_TERMINAL_KIT } from "../../scripts/ui/test-terminal-kit.ts"
import setup from "../ui/setup.ts"

import type { Activity } from "./activity.ts"
import { BLINK_FRAME_MS, blinkDot, blinkPhase } from "./blink.ts"
import { defaultLiveConfig } from "./config.ts"
import { PREVIEW_NOW, renderScene, SCENES } from "./panel.fixture.ts"
import {
  compareIds,
  FAILURE_HOLD_MS,
  HOLD_SLACK_MS,
  isShown,
  LEAD_MS,
  renderWidget,
  rowClock,
  rowState,
  rowView,
  SUCCESS_HOLD_MS,
} from "./panel.ts"
import { slots } from "./style.ts"
import { type JobRecord, type JobStatus, jobId, pid } from "./types.ts"

beforeAll(() => setup({ tui: { kit: TEST_TERMINAL_KIT } } as UiSetupContext))
afterAll(() => slots.reset())

const NOW = Date.parse("2026-06-04T00:10:00.000Z")
const LIVE = defaultLiveConfig()

function rec(id: string, status: JobStatus, over: Partial<JobRecord> = {}): JobRecord {
  return {
    id: jobId(id),
    command: "bun test",
    cwd: "/tmp",
    runnerPid: pid(100),
    timeoutMs: 600_000,
    spawnedAt: "2026-06-04T00:00:00.000Z",
    status,
    logPath: `/tmp/${id}.log`,
    statusPath: `/tmp/${id}.status.json`,
    ...over,
  }
}

const running: JobStatus = { kind: "running", pid: pid(1), startedAt: "2026-06-04T00:00:00.000Z" }
const endedAgo = (ms: number): string => new Date(NOW - ms).toISOString()
const act = (silentMs: number, last?: string, failure?: string): Activity => ({
  lastGrowthAt: NOW - silentMs,
  size: 1,
  tail: { ...(last ? { last } : {}), ...(failure ? { failure } : {}) },
})
const lines = (w: string | null): string[] => stripAnsi(w ?? "").split("\n")

describe("the row state machine", () => {
  test("running: run, then quiet at 30 s, then stalled at 2 min", () => {
    const r = rec("j1", running)
    expect(rowState(r, act(29_999), NOW, LIVE)).toBe("run")
    expect(rowState(r, act(30_000), NOW, LIVE)).toBe("quiet")
    expect(rowState(r, act(119_999), NOW, LIVE)).toBe("quiet")
    expect(rowState(r, act(120_000), NOW, LIVE)).toBe("stall")
  })
  test("the thresholds come from the config", () => {
    const live = { ...LIVE, quietMs: 5_000, stalledMs: 10_000 }
    expect(rowState(rec("j1", running), act(6_000), NOW, live)).toBe("quiet")
    expect(rowState(rec("j1", running), act(10_000), NOW, live)).toBe("stall")
  })
  test("no activity known: run", () => {
    expect(rowState(rec("j1", running), undefined, NOW, LIVE)).toBe("run")
  })
  test("finished states", () => {
    const e = endedAgo(1_000)
    expect(
      rowState(rec("j1", { kind: "exited", endedAt: e, exitCode: 0 }), undefined, NOW, LIVE),
    ).toBe("ok")
    expect(
      rowState(rec("j1", { kind: "exited", endedAt: e, exitCode: 2 }), undefined, NOW, LIVE),
    ).toBe("fail")
    expect(
      rowState(rec("j1", { kind: "timedout", endedAt: e, timeoutMs: 1 }), undefined, NOW, LIVE),
    ).toBe("timeout")
    expect(rowState(rec("j1", { kind: "stopped", endedAt: e }), undefined, NOW, LIVE)).toBe(
      "stopped",
    )
    expect(
      rowState(rec("j1", { kind: "orphaned", endedAt: e, reason: "gone" }), undefined, NOW, LIVE),
    ).toBe("orphaned")
  })
})

describe("the row clock", () => {
  /** The seconds of an `m:ss` clock. */
  const secs = (c: string): number => {
    const [m, s] = c.split(":").map(Number)
    return (m ?? 0) * 60 + (s ?? 0)
  }
  test("the clock does not go back when a job ends in the prefetch lead", () => {
    // A small seeded random source, so that a failure repeats.
    let seed = 12_345
    const rand = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
      return seed / 2_147_483_648
    }
    for (let i = 0; i < 2_000; i++) {
      const frameT = NOW + Math.floor(rand() * 60) * 1000
      const spawn = frameT - 1_000 - Math.floor(rand() * 600_000)
      // The job ends 150 ms (or a random time of 0..399 ms) before the frame T.
      // The frame T shows the running clock, so it was computed before E,
      // that is at most LEAD_MS before T.
      const end = frameT - (i % 2 === 0 ? 150 : Math.floor(rand() * LEAD_MS))
      const over = { spawnedAt: new Date(spawn).toISOString() }
      const shown = rowClock(rec("j1", running, over), frameT)
      const endedAt = new Date(end).toISOString()
      const done = rec("j1", { kind: "exited", endedAt, exitCode: 0 }, over)
      for (const next of [frameT, frameT + 1000, frameT + 5000]) {
        expect(secs(rowClock(done, next))).toBeGreaterThanOrEqual(secs(shown))
      }
    }
  })
  /** A small seeded random source, so that a failure repeats. */
  const seeded = (start: number) => {
    let seed = start
    return (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
      return seed / 2_147_483_648
    }
  }
  /**
   * The host model of one job. A periodic call for the frame `T` (a whole
   * second) starts at `T - LEAD_MS`. An event call at the real time `r` gets
   * the next frame time when `r` is in the last `LEAD_MS` before it (a lead of
   * 0..400 ms), else `floor(r)`. A call before `E` sees the running record.
   * Gives the clocks of all calls in call order, and the index of the first
   * call that sees the end.
   */
  const hostCalls = (spawn: number, end: number, events: number[]) => {
    const over = { spawnedAt: new Date(spawn).toISOString() }
    const endedAt = new Date(end).toISOString()
    const done = rec("j1", { kind: "exited", endedAt, exitCode: 0 }, over)
    const calls: Array<{ at: number; frame: number }> = []
    for (let t = Math.ceil(spawn / 1000) * 1000; t - LEAD_MS < end + 2_000; t += 1000) {
      calls.push({ at: t - LEAD_MS, frame: t })
    }
    for (const r of events) {
      const next = Math.floor(r / 1000) * 1000 + 1000
      calls.push({ at: r, frame: r >= next - LEAD_MS ? next : Math.floor(r / 1000) * 1000 })
    }
    calls.sort((x, y) => x.at - y.at)
    const clocks = calls.map((c) =>
      secs(rowClock(c.at < end ? rec("j1", running, over) : done, c.frame)),
    )
    return { clocks, first: calls.findIndex((c) => c.at >= end) }
  }
  test("the final clock step is +0 or +1 with periodic and event calls", () => {
    const rand = seeded(4_242)
    for (let i = 0; i < 3_000; i++) {
      const spawn = NOW + Math.floor(rand() * 60_000)
      const end = spawn + 2_000 + Math.floor(rand() * 20_000)
      // Events near the end, with leads of 0..400 ms before a frame.
      const events = Array.from({ length: 6 }, () => end - 1_500 + Math.floor(rand() * 3_000))
      if (i % 4 === 0)
        events.push(Math.ceil(end / 1000) * 1000 - Math.floor(rand() * (LEAD_MS + 1)))
      const { clocks, first } = hostCalls(spawn, end, events)
      const step = (clocks[first] ?? 0) - Math.max(...clocks.slice(0, first))
      expect(step).toBeGreaterThanOrEqual(0)
      expect(step).toBeLessThanOrEqual(1)
      // After the end, the clock does not change.
      for (const c of clocks.slice(first)) expect(c).toBe(clocks[first] ?? -1)
    }
  })
  test("a frozen clock exceeds the real run time by at most 400 ms", () => {
    const rand = seeded(9_001)
    for (let i = 0; i < 3_000; i++) {
      const spawn = NOW + Math.floor(rand() * 60_000)
      const end = spawn + Math.floor(rand() * 600_000)
      const over = { spawnedAt: new Date(spawn).toISOString() }
      const done = rec("j1", { kind: "stopped", endedAt: new Date(end).toISOString() }, over)
      expect(secs(rowClock(done, end + 5_000)) * 1000).toBeLessThanOrEqual(end - spawn + LEAD_MS)
    }
  })
  test("a frozen clock adds the lead, a running clock floors", () => {
    const at = (ms: number) => new Date(NOW + ms).toISOString()
    const over = { spawnedAt: at(0) }
    const stopped = (ms: number) => rec("j1", { kind: "stopped", endedAt: at(ms) }, over)
    expect(rowClock(rec("j1", running, over), NOW + 9_850)).toBe("0:09")
    expect(rowClock(stopped(2_500), NOW + 20_000)).toBe("0:02")
    expect(rowClock(stopped(2_700), NOW + 20_000)).toBe("0:03")
    expect(rowClock(stopped(9_850), NOW + 20_000)).toBe("0:10")
    expect(rowClock(stopped(9_000), NOW + 20_000)).toBe("0:09")
  })
})

describe("the hold time", () => {
  test("a success row stays 8 s", () => {
    const at = (ms: number) => rec("j1", { kind: "exited", endedAt: endedAgo(ms), exitCode: 0 })
    expect(isShown(at(SUCCESS_HOLD_MS + HOLD_SLACK_MS - 1), NOW)).toBe(true)
    expect(isShown(at(SUCCESS_HOLD_MS + HOLD_SLACK_MS), NOW)).toBe(false)
  })
  test("failure, timeout, stopped and orphaned rows stay 60 s", () => {
    const kinds: Array<(e: string) => JobStatus> = [
      (e) => ({ kind: "exited", endedAt: e, exitCode: 1 }),
      (e) => ({ kind: "timedout", endedAt: e, timeoutMs: 1 }),
      (e) => ({ kind: "stopped", endedAt: e }),
      (e) => ({ kind: "orphaned", endedAt: e, reason: "gone" }),
    ]
    for (const k of kinds) {
      expect(isShown(rec("j1", k(endedAgo(FAILURE_HOLD_MS + HOLD_SLACK_MS - 1))), NOW)).toBe(true)
      expect(isShown(rec("j1", k(endedAgo(FAILURE_HOLD_MS + HOLD_SLACK_MS))), NOW)).toBe(false)
    }
  })
  test("frame-time model: a finished row is on screen for hold to hold + 1 s", () => {
    // The host computes frame T (a whole second) at the real time T - lead,
    // with a lead of 0..400 ms (the prefetch), and paints it at T. The job
    // ends at a random ms E. Before the compute time reaches E, the record
    // still runs. The row is on screen from the first painted frame with the
    // end glyph to the first painted frame with no row.
    let seed = 777
    const rand = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
      return seed / 2_147_483_648
    }
    const ok = (e: string): JobStatus => ({ kind: "exited", endedAt: e, exitCode: 0 })
    const fail = (e: string): JobStatus => ({ kind: "exited", endedAt: e, exitCode: 3 })
    for (const [make, hold] of [
      [ok, SUCCESS_HOLD_MS],
      [fail, FAILURE_HOLD_MS],
    ] as const) {
      for (let i = 0; i < 500; i++) {
        // A random end time with a random ms phase. Some ends are on a whole second.
        const end =
          NOW + Math.floor(rand() * 60_000) + (i % 10 === 0 ? 0 : 1 + Math.floor(rand() * 999))
        const endedAt = new Date(end).toISOString()
        let firstEnd: number | undefined
        let gone: number | undefined
        for (let t = Math.floor(end / 1000) * 1000; gone === undefined; t += 1000) {
          const lead = i % 7 === 0 ? 400 : Math.floor(rand() * 401)
          const status = t - lead < end ? running : make(endedAt)
          const shown = isShown(rec("j1", status), t)
          if (status.kind !== "running" && shown && firstEnd === undefined) firstEnd = t
          if (firstEnd !== undefined && !shown) gone = t
        }
        const visible = (gone ?? 0) - (firstEnd ?? 0)
        expect(visible).toBeGreaterThanOrEqual(hold)
        expect(visible).toBeLessThanOrEqual(hold + 1000)
      }
    }
  })
  test("a finished job with no valid end time has no row", () => {
    expect(isShown(rec("j1", { kind: "exited", endedAt: "t", exitCode: 0 }), NOW)).toBe(false)
  })
  test("the widget is null when no row is left", () => {
    const records = [
      rec("j1", {
        kind: "exited",
        endedAt: endedAgo(SUCCESS_HOLD_MS + HOLD_SLACK_MS + 1),
        exitCode: 0,
      }),
      rec("j2", {
        kind: "exited",
        endedAt: endedAgo(FAILURE_HOLD_MS + HOLD_SLACK_MS + 1),
        exitCode: 1,
      }),
    ]
    expect(renderWidget(records, { nowMs: NOW })).toBeNull()
    expect(renderWidget([], { nowMs: NOW })).toBeNull()
  })
  test("a held row leaves while a running row stays", () => {
    const records = [
      rec("j1", running),
      rec("j2", {
        kind: "exited",
        endedAt: endedAgo(SUCCESS_HOLD_MS + HOLD_SLACK_MS + 1),
        exitCode: 0,
      }),
    ]
    const rows = lines(renderWidget(records, { nowMs: NOW }))
    expect(rows.length).toBe(2)
    expect(rows[1]).toContain("j1")
  })
})

describe("the activity text", () => {
  test("running: the last line, or waiting for output", () => {
    expect(rowView(rec("j1", running), act(0, "step 3"), NOW, LIVE)).toMatchObject({
      prefix: "",
      text: "step 3",
    })
    expect(rowView(rec("j1", running), act(0), NOW, LIVE).text).toBe("waiting for output")
  })
  test("quiet and stalled have the silent time as a prefix", () => {
    expect(rowView(rec("j1", running), act(42_000, "x"), NOW, LIVE).prefix).toBe("quiet 0:42 · ")
    expect(rowView(rec("j1", running), act(151_000, "x"), NOW, LIVE).prefix).toBe("stalled 2:31 · ")
    expect(rowView(rec("j1", running), act(100_000), NOW, LIVE).text).toBe("no output yet")
  })
  test("a failure prefers the failure line", () => {
    const r = rec("j1", { kind: "exited", endedAt: endedAgo(1), exitCode: 3 })
    expect(rowView(r, act(0, "Ran 3 tests", "✗ a > b"), NOW, LIVE)).toMatchObject({
      prefix: "exit 3 · ",
      text: "✗ a > b",
    })
    expect(rowView(r, act(0, "last"), NOW, LIVE).text).toBe("last")
    expect(rowView(r, act(0), NOW, LIVE)).toMatchObject({ prefix: "exit 3", text: "" })
  })
  test("activity off: only the state word", () => {
    const off = { ...LIVE, activity: false }
    expect(rowView(rec("j1", running), act(0, "secret"), NOW, off).text).toBe("running")
    expect(rowView(rec("j1", running), act(40_000, "secret"), NOW, off)).toMatchObject({
      prefix: "quiet 0:40",
      text: "",
    })
  })
})

describe("the layout", () => {
  test("rows are in job-id order: j9 before j10", () => {
    expect(["j10", "j2", "j9", "j1"].sort(compareIds)).toEqual(["j1", "j2", "j9", "j10"])
    const rows = lines(renderWidget([rec("j10", running), rec("j9", running)], { nowMs: NOW }))
    expect(rows[1]).toMatch(/^├ [●○] j9 /)
    expect(rows[2]).toMatch(/^╰ [●○] j10 /)
  })
  test("ids pad to the widest id, so the clocks align", () => {
    const rows = lines(renderWidget([rec("j9", running), rec("j10", running)], { nowMs: NOW }))
    expect(rows[1]?.indexOf("10:00")).toBe(rows[2]?.indexOf("10:00"))
  })
  test("the activity column (›) aligns on every row", () => {
    const records = [
      rec("j1", running, { description: "brew update+upgrade" }),
      rec("j2", running, { description: "bun test" }),
    ]
    const rows = lines(renderWidget(records, { nowMs: NOW }))
    expect(rows[1]?.indexOf("›")).toBe(rows[2]?.indexOf("›"))
  })
  test("max 6 rows below the header: 5 jobs and a +N more row", () => {
    const records = Array.from({ length: 8 }, (_, i) => rec(`j${i + 1}`, running))
    const rows = lines(renderWidget(records, { nowMs: NOW }))
    expect(rows.length).toBe(7)
    expect(rows[6]).toBe("╰ +3 more")
  })
  test("6 jobs fit with no +N more row", () => {
    const records = Array.from({ length: 6 }, (_, i) => rec(`j${i + 1}`, running))
    const rows = lines(renderWidget(records, { nowMs: NOW }))
    expect(rows.length).toBe(7)
    expect(rows[6]).toMatch(/^╰ [●○] j6 /)
  })
  test("the footer reserve makes the budget smaller", () => {
    const long = "x".repeat(200)
    const w = renderWidget([rec("j1", running)], {
      nowMs: NOW,
      cols: 80,
      reserved: 11,
      activity: () => act(0, long),
    })
    for (const row of lines(w)) expect(displayWidth(row)).toBeLessThanOrEqual(69)
    expect(displayWidth(lines(w)[1] ?? "")).toBe(69)
  })
  test("a narrow terminal keeps 16 cells of activity and shrinks the label", () => {
    const w = renderWidget([rec("j1", running, { description: "a very long job label here" })], {
      nowMs: NOW,
      cols: 50,
      activity: () => act(0, "y".repeat(80)),
    })
    const row = lines(w)[1] ?? ""
    expect(displayWidth(row.slice(row.indexOf("›") + 2))).toBeGreaterThanOrEqual(16)
  })
  test("no row is wider than cols - 1 on a very narrow terminal", () => {
    const w = renderWidget([rec("j1", running, { description: "build the app now" })], {
      nowMs: NOW,
      cols: 24,
      activity: () => act(200_000, "z".repeat(50)),
    })
    for (const row of lines(w)) expect(displayWidth(row)).toBeLessThanOrEqual(23)
  })
  test("the stalled dot is a steady gold ○, the running dot is sky", () => {
    const w = renderWidget([rec("j1", running)], { nowMs: NOW, activity: () => act(130_000, "x") })
    const row = (w ?? "").split("\n")[1] ?? ""
    expect(row).toContain(slots.color(true, slots.palette.gold, "○"))
    const later = renderWidget([rec("j1", running)], {
      nowMs: NOW + 1_000,
      activity: () => ({ ...act(130_000, "x"), lastGrowthAt: NOW - 130_000 }),
    })
    expect((later ?? "").split("\n")[1]).toContain(slots.color(true, slots.palette.gold, "○"))
  })
})

describe("the budget on a narrow terminal", () => {
  const CJK_LABEL = "构建应用程序并运行全部测试"
  const CJK_TEXT = "正在下载依赖项，请稍候片刻再试一次"
  const cases: Array<[number, number]> = [
    [20, 1],
    [30, 11],
    [40, 25],
    [24, 1],
    [30, 1],
    [50, 1],
    [80, 1],
  ]
  for (const [cols, reserved] of cases) {
    test(`cols ${cols}, reserved ${reserved}: every row fits cols - max(1, reserved)`, () => {
      const e = endedAgo(1_000)
      const records = [
        rec("j1", running, { description: CJK_LABEL }),
        rec("j2", { kind: "exited", endedAt: e, exitCode: 0 }, { description: CJK_LABEL }),
        rec("j10", running, { description: "a" }),
      ]
      for (const silent of [0, 40_000, 200_000]) {
        const w = renderWidget(records, {
          nowMs: NOW,
          cols,
          reserved,
          activity: () => act(silent, CJK_TEXT),
        })
        for (const row of lines(w)) {
          expect(displayWidth(row)).toBeLessThanOrEqual(cols - Math.max(1, reserved))
        }
      }
    })
  }
  test("a budget too small for the label drops the label and keeps › and the state", () => {
    for (const cols of [24, 30]) {
      const w = renderWidget([rec("j1", running, { description: "build the app now" })], {
        nowMs: NOW,
        cols,
        activity: () => act(40_000, "z".repeat(50)),
      })
      const row = lines(w)[1] ?? ""
      expect(row).not.toContain("build")
      // The state prefix comes first: it is cut last.
      expect(row).toMatch(/^╰ [●○] j1 10:00 › quiet 0/)
      if (cols === 30) expect(row).toMatch(/› quiet 0:40 · \S+$/)
      expect(displayWidth(row)).toBeLessThanOrEqual(cols - 1)
    }
  })
  test("a budget that holds the min label and the min activity keeps the label", () => {
    // fixed 13 + label 8 + arrow 3 + activity 16 = 40 cells.
    const w = renderWidget([rec("j1", running, { description: "build the app now" })], {
      nowMs: NOW,
      cols: 41,
      activity: () => act(0, "z".repeat(50)),
    })
    const row = lines(w)[1] ?? ""
    expect(row).toContain("build t…")
    expect(displayWidth(row.slice(row.indexOf("›") + 2))).toBe(16)
  })
  test("a 120 h job widens the clock column, and › still aligns", () => {
    const records = [
      rec("j1", running, { spawnedAt: new Date(NOW - 120 * 3_600_000).toISOString() }),
      rec("j2", running),
    ]
    const rows = lines(renderWidget(records, { nowMs: NOW, activity: () => act(0, "ok") }))
    expect(rows[1]).toMatch(/^├ [●○] j1 120h00 bun test › ok$/)
    expect(rows[2]).toMatch(/^╰ [●○] j2  10:00 bun test › ok$/)
    expect(rows[1]?.indexOf("›")).toBe(rows[2]?.indexOf("›"))
  })
})

describe("the blink", () => {
  /** The glyph of the first job row, with its color codes. */
  const glyphAt = (r: JobRecord, silentMs: number, nowMs: number): string => {
    const w = renderWidget([r], {
      nowMs,
      activity: () => ({ ...act(0, "x"), lastGrowthAt: nowMs - silentMs }),
    })
    return (w ?? "").split("\n")[1] ?? ""
  }
  test("a quiet row blinks: two frames give ● and ○, as blinkDot(blinkPhase(id))", () => {
    const r = rec("j1", running)
    const frames = [0, 1, 2, 3, 4].map((i) => NOW + i * BLINK_FRAME_MS)
    const seen = new Set<string>()
    for (const t of frames) {
      const row = glyphAt(r, 40_000, t)
      const dot = blinkDot(blinkPhase("j1"), t)
      expect(row).toContain(dot)
      expect(stripAnsi(row)).toContain("quiet 0:40")
      seen.add(stripAnsi(dot))
    }
    expect([...seen].sort()).toEqual(["○", "●"])
  })
  test("every running row changes its dot every second (1 Hz)", () => {
    const records = ["j1", "j2", "j3", "j10", "jx"].map((id) => rec(id, running))
    const dotsAt = (nowMs: number): string[] =>
      lines(renderWidget(records, { nowMs })).map((l) => (stripAnsi(l).match(/[●○]/) ?? [""])[0])
    let prev = dotsAt(NOW)
    expect(prev.length).toBe(records.length + 1)
    for (let f = 1; f <= 10; f++) {
      const next = dotsAt(NOW + f * BLINK_FRAME_MS)
      next.forEach((d, i) => expect(d).not.toBe(prev[i]))
      prev = next
    }
    // Rows next to each other in id order are not in step (j1, j2, j3).
    const d = dotsAt(NOW)
    expect(d[1]).not.toBe(d[0])
    expect(d[2]).not.toBe(d[1])
    expect(d[3]).not.toBe(d[2])
  })
  test("a stalled row is a steady gold ○ at every frame", () => {
    const r = rec("j1", running)
    const gold = slots.color(true, slots.palette.gold, "○")
    for (let f = 0; f < 6; f++) {
      const row = glyphAt(r, 200_000, NOW + f * BLINK_FRAME_MS)
      expect(row).toContain(gold)
      expect(stripAnsi(row)).toMatch(/^╰ ○ j1 /)
    }
  })
})

describe("the header", () => {
  test("done and ✔ use the same color (green)", () => {
    const e = endedAgo(1_000)
    const head =
      (
        renderWidget([rec("j1", { kind: "exited", endedAt: e, exitCode: 0 })], { nowMs: NOW }) ?? ""
      ).split("\n")[0] ?? ""
    expect(head).toContain(slots.color(true, slots.palette.green, "1 done"))
    expect(head).toContain(slots.color(true, slots.palette.green, "✔"))
  })
  test("glyph: ● running, else ✘ failed, else ■ stopped, else ✔", () => {
    const e = endedAgo(1_000)
    const head = (records: JobRecord[]) => lines(renderWidget(records, { nowMs: NOW }))[0] ?? ""
    expect(head([rec("j1", running)])).toMatch(/^[●○] Jobs · 1 running$/)
    expect(head([rec("j1", { kind: "timedout", endedAt: e, timeoutMs: 1 })])).toBe(
      "✘ Jobs · 1 timed out",
    )
    expect(head([rec("j1", { kind: "stopped", endedAt: e })])).toBe("■ Jobs · 1 stopped")
    expect(head([rec("j1", { kind: "exited", endedAt: e, exitCode: 0 })])).toBe("✔ Jobs · 1 done")
    expect(head([rec("j1", { kind: "orphaned", endedAt: e, reason: "gone" })])).toBe(
      "✘ Jobs · 1 failed",
    )
  })
  test("counts in order: running, failed, timed out, stopped, done", () => {
    const e = endedAgo(1_000)
    const records = [
      rec("j1", { kind: "exited", endedAt: e, exitCode: 0 }),
      rec("j2", { kind: "stopped", endedAt: e }),
      rec("j3", { kind: "timedout", endedAt: e, timeoutMs: 1 }),
      rec("j4", { kind: "exited", endedAt: e, exitCode: 1 }),
      rec("j5", running),
    ]
    expect(lines(renderWidget(records, { nowMs: NOW }))[0]).toMatch(
      /^[●○] Jobs · 1 running · 1 failed · 1 timed out · 1 stopped · 1 done$/,
    )
  })
})

describe("the design states (RECOMMENDATION.md A to N)", () => {
  const expected: Record<string, string[]> = {
    A: ["● Jobs · 1 running", "╰ ● j1  0:02 brew update+upgrade › waiting for output"],
    B: [
      "● Jobs · 1 running",
      "╰ ● j1  0:14 brew update+upgrade › ==> Pouring ffmpeg--7.1_3.arm64_s…",
    ],
    C: [
      "● Jobs · 1 running",
      "╰ ● j1  0:41 ubuntu iso › ubuntu.iso █████░░░░░ 51% · 2.9G 41MB/s et…",
    ],
    D: [
      "● Jobs · 1 running",
      "╰ ● j1  1:05 brew update+upgrade › quiet 0:42 · ==> Pouring ffmpeg--…",
    ],
    E: [
      "● Jobs · 1 running",
      "╰ ○ j1  3:05 brew update+upgrade › stalled 2:31 · ==> Pouring ffmpeg…",
    ],
    F: ["✔ Jobs · 1 done", "╰ ✔ j1  2:14 brew update+upgrade › Pruned 3 symbolic links from /opt…"],
    G: [
      "✘ Jobs · 1 failed",
      "╰ ✘ j2  0:52 bun test › exit 1 · ✗ compositor > drops footer rows fi…",
    ],
    H: [
      "● Jobs · 3 running",
      "├ ● j1  1:12 brew update+upgrade › ==> Pouring x265--4.0.arm64_sequo…",
      "├ ● j2  0:41 bun test            › ✓ compositor > clips footer rows …",
      "╰ ○ j3  4:20 docker build        › stalled 2:05 · #9 RUN pip install…",
    ],
    I: [
      "● Jobs · 1 running · 1 failed · 1 done",
      "├ ✔ j1  2:14 brew update+upgrade › Pruned 3 symbolic links from /opt…",
      "├ ✘ j2  0:52 bun test            › exit 1 · ✗ compositor > drops foo…",
      "╰ ● j3  4:41 docker build        › #9 61.30 Installing collected pac…",
    ],
    J: [
      "✘ Jobs · 1 timed out · 1 stopped",
      "├ ⧗ j5 30:00 npm run e2e        › timed out · ▸ login.spec.ts > sign…",
      "╰ ■ j6  0:33 tail -f server.log › stopped · GET /health 200 2ms",
    ],
    K: [
      "● Jobs · 2 running",
      "├ ● j7  1h02 ollama pull llama4 › pulling 9f43… ███████░░░ 71% · 38/…",
      "╰ ● j8  1:40 sleep 600          › quiet 1:40 · no output yet",
    ],
    L: [
      "● Jobs · 8 running",
      "├ ● j1  1:00 shard 1/8 › ✓ suite 1 > case 10 [0.0ms]",
      "├ ● j2  2:01 shard 2/8 › ✓ suite 2 > case 11 [0.1ms]",
      "├ ● j3  3:02 shard 3/8 › ✓ suite 3 > case 12 [0.2ms]",
      "├ ● j4  4:03 shard 4/8 › ✓ suite 4 > case 13 [0.3ms]",
      "├ ● j5  5:04 shard 5/8 › ✓ suite 5 > case 14 [0.4ms]",
      "╰ +3 more · 1 stalled",
    ],
    M: [
      "● Jobs · 1 running",
      "╰ ● j9  0:07 deploy api › curl -H 'Authorization: Bearer ••••' https…",
    ],
    N: ["● Jobs · 1 running", "╰ ● j1  0:14 brew update+upgr… › ==> Pouring ffm…"],
  }
  // The blink frame changes ● and ○ by the time. Map both to ● for the
  // compare, except the stalled dot, which never blinks.
  const unblink = (row: string): string => row.replace(/^([├╰]) ○ (?!.*› stalled)/, "$1 ● ")

  for (const scene of SCENES) {
    const key = scene.title.slice(0, 1)
    test(`state ${scene.title}`, () => {
      const cols = scene.cols ?? 70
      const out = renderScene(scene)
      expect(out).not.toBeNull()
      const rows = lines(out).map((r, i) => (i === 0 ? r.replace(/^○/, "●") : unblink(r)))
      for (const row of rows) expect(displayWidth(row)).toBeLessThanOrEqual(cols - 1)
      expect(rows).toEqual(expected[key] ?? [])
    })
  }

  test("every scene is in the preview list and has exact rows", () => {
    expect(SCENES.map((s) => s.title.slice(0, 1)).join("")).toBe("ABCDEFGHIJKLMN")
    expect(Object.keys(expected).sort().join("")).toBe("ABCDEFGHIJKLMN")
    expect(PREVIEW_NOW).toBeGreaterThan(0)
  })
})

describe("bellOnFailure (reserved)", () => {
  test("the key does not change the output", () => {
    const e = endedAgo(1_000)
    const records = [
      rec("j1", { kind: "exited", endedAt: e, exitCode: 1 }),
      rec("j2", running),
      rec("j3", { kind: "orphaned", endedAt: e, reason: "gone" }),
    ]
    const render = (bell: boolean) =>
      renderWidget(records, {
        nowMs: NOW,
        live: { ...LIVE, bellOnFailure: bell },
        activity: () => act(0, "x", "✗ y"),
      })
    expect(render(true)).toBe(render(false))
    // biome-ignore lint/suspicious/noControlCharactersInRegex: check for BEL
    expect(/\x07/.test(render(true) ?? "")).toBe(false)
  })
})

describe("NO_COLOR (plain style slots)", () => {
  test("every state keeps its glyph and its word with no color", () => {
    slots.reset()
    try {
      const out = SCENES.map((s) => renderScene(s) ?? "").join("\n")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: check for ESC
      expect(/\x1b/.test(out)).toBe(false)
      for (const word of ["quiet 0:42", "stalled 2:31", "exit 1", "timed out", "stopped"]) {
        expect(out).toContain(word)
      }
      for (const glyph of ["✔", "✘", "⧗", "■", "○"]) expect(out).toContain(glyph)
    } finally {
      setup({ tui: { kit: TEST_TERMINAL_KIT } } as UiSetupContext)
    }
  })
})
