/**
 * Tests of the time plan of `mouse` `op:"path"`: the small steps after slow work, and between
 * the paths of a `batch`, with a fake helper and a fake clock. Split from `strokes.test.ts`
 * (max-lines).
 *
 * @module lib/path-time.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, test } from "bun:test"

import { runWithDeps } from "../handlers/computer.ts"

import { executeBatch } from "./batch.ts"
import type { SocketFetch } from "./client.ts"
import { withPathStart } from "./path-start.ts"
import { validateToolInput } from "./routes.ts"
import { pathSeconds, settlePlanner } from "./strokes.ts"
import type { TUIContext } from "./types.ts"

const PATH = { action: "mouse", op: "path", windowId: 7 }

/** The count of points in a flat stroke. */
const pointCount = (stroke: number[] | undefined): number => (stroke?.length ?? 0) / 2

describe("path: the time that earlier work used", () => {
  const zigzag = Array.from({ length: 12 }, (_, i) => [100 + 40 * i, i % 2 ? 200 : 300]).flat()
  const drawing = (count: number) => ({ ...PATH, strokes: Array(count).fill(zigzag) })
  /** Strokes with no sharp corner. */
  const gentle = (count: number) => {
    const line = Array.from({ length: 12 }, (_, i) => [100 + 40 * i, 300 + i]).flat()
    return { ...PATH, strokes: Array(count).fill(line) }
  }
  const QUIET_MS = 5000

  /**
   * A fake helper with the time rule of `runPath` in PathInput.swift. `slow` gives the ms
   * of each route, of the start check, and to activate the app before the first path. The
   * quiet wait always uses its full 5 s. `refusals` are the answers to the first paths.
   */
  function world(slow: Record<string, number>, refusals: Array<Record<string, unknown>> = []) {
    let ms = 0
    let active = false
    const paths: Array<{ points: number; drawn: boolean }> = []
    const helper: SocketFetch = async (route, body, opts) => {
      if (route === "inputSession" && body?.op === "begin") ms += QUIET_MS
      const isCheck = route === "snapshot" && body?.boxes === true
      ms += slow[isCheck ? "startCheck" : route] ?? 0
      if (isCheck) return { status: 500, body: { error: "no tree" } }
      if (route !== "mouse") return { status: 200, body: { ok: true, matches: [] } }
      const strokes = body?.strokes as number[][]
      const refusal = refusals[paths.length]
      if (refusal) {
        paths.push({ points: pointCount(strokes[0]), drawn: false })
        return { status: 409, body: { ok: false, error: "refused", ...refusal } }
      }
      const seconds = pathSeconds(strokes, body?.given as number[][] | undefined)
      const requestMs = Math.min(opts?.timeoutMs ?? 30_000, 35_000 - ms)
      const quietMs = body?.inputSession === undefined ? QUIET_MS : 0
      const readyMs = quietMs + (active ? 0 : (slow.activate ?? 0))
      active = true
      const drawn = seconds <= (requestMs - readyMs) / 1000 - 1
      paths.push({ points: pointCount(strokes[0]), drawn })
      ms += drawn ? readyMs + seconds * 1000 : 0
      return drawn
        ? { status: 200, body: { ok: true, completed: strokes.length, total: strokes.length } }
        : { status: 400, body: { ok: false, code: "path_too_long_for_time", error: "too long" } }
    }
    const socketFetch: SocketFetch = async (route, body, opts) => {
      const res = await helper(route, body, opts)
      if (route !== "inputSession") return res
      return { status: 200, body: { ok: true, session: "s", humanSeen: false } }
    }
    const batch = async (sequence: unknown[], stopOnError = true) => {
      const v = validateToolInput({ action: "batch", sequence, stopOnError })
      if (!v.ok) throw new Error(v.error)
      await executeBatch(v.body, {
        socketFetch: withPathStart(socketFetch),
        endInputSession: async () => {},
        now: () => ms,
        deadline: 35_000,
      })
      return paths
    }
    const single = async (startMs: number, input: Record<string, unknown>) => {
      const ctx = {
        trigger: { type: "tool", id: "t", name: "Computer", input },
        packageDir: "/pkg",
        cwd: "/work",
      } as unknown as TUIContext
      await runWithDeps(ctx, {
        socketFetch,
        lease: false,
        now: () => ms,
        ensure: async () => {
          ms += startMs
          return { ok: true }
        },
      })
      return paths
    }
    return { batch, single }
  }

  const OPEN = { action: "open", bundleId: "com.example.app" }
  const FIND = { action: "find", role: "AXButton" }

  test("a slow step before a path in a batch gives fewer small steps, not a refusal", async () => {
    // Before the slow corners, all of these were drawn.
    for (const [step, seconds] of [
      [OPEN, 0],
      [OPEN, 10],
      [OPEN, 15],
      [OPEN, 20],
      [OPEN, 25],
      [FIND, 10],
      [FIND, 15],
      [FIND, 20],
      [FIND, 25],
    ] as const) {
      const got = await world({ [step.action]: 1000 * seconds }).batch([step, drawing(8)])
      expect(got, `${step.action} ${seconds} s`).toMatchObject([{ drawn: true }])
    }
    // With all the time, the path has its slow corners.
    const [full] = await world({}).batch([OPEN, drawing(8)])
    expect(full?.points).toBe(12 + 10 * 8 + 9)
  })

  test("the first of two paths leaves the time for the points of the second one", async () => {
    for (const seconds of [0, 5, 10, 15, 20]) {
      const got = await world({ open: 1000 * seconds }).batch([OPEN, drawing(12), drawing(12)])
      expect(got, `open ${seconds} s`).toMatchObject([{ drawn: true }, { drawn: true }])
    }
  })

  test("a path keeps the time of an open or a wait that comes before a later path", async () => {
    const slowOpen = { ...OPEN, timeoutMs: 15_000 }
    const got = await world({ open: 15_000 }).batch([drawing(6), slowOpen, drawing(6)])
    // The first one keeps its fast corner steps, as before the slow corners.
    expect(got).toMatchObject([{ points: 12 + 10 * 3 + 9, drawn: true }, { drawn: true }])
    // With no path after it, the time of the last step does not count.
    const [alone] = await world({}).batch([drawing(6), slowOpen])
    expect(alone?.points).toBe(12 + 10 * 8 + 9)
  })

  test("a find or a snapshot between two paths counts with the 8 s of its walk", async () => {
    const source = readFileSync(join(import.meta.dir, "../native/Sources/AXService.swift"), "utf8")
    expect(source).toContain("static let shortWalkBudget: TimeInterval = 8\n")
    for (const step of [
      FIND,
      // Only `open` and `wait` read this field.
      { ...FIND, timeoutMs: 100 },
      { action: "snapshot", windowId: 7 },
    ]) {
      const w = world({ open: 5000, [step.action]: 8000 })
      const got = await w.batch([OPEN, drawing(6), step, gentle(12)])
      expect(got, JSON.stringify(step)).toMatchObject([{ drawn: true }, { drawn: true }])
    }
  })

  test("a long type or a held key between two paths counts with its time", async () => {
    // The times of `charactersThatFit` in the helper: more than each character has here.
    const input = readFileSync(
      join(import.meta.dir, "../native/Sources/InputService.swift"),
      "utf8",
    )
    const store = readFileSync(
      join(import.meta.dir, "../native/Sources/InputSessionStore.swift"),
      "utf8",
    )
    expect(store).toContain("static let secondsPerCharacter: TimeInterval = 0.004\n")
    expect(input).toContain("static let watchCheckTime: TimeInterval = 0.003\n")
    expect(input).toContain("static let focusCheckInterval = 25\n")
    expect(input).toContain("static let focusCheckTime: TimeInterval = 0.02\n")
    expect(input).toContain("static let focusSettle: TimeInterval = 0.08\n")
    expect(input).toContain("static let keyGapMs = 20\n")
    expect(input).toContain("static let focusWatch: TimeInterval = 0.5\n")
    // The seconds of `charactersThatFit` with these numbers, and 0.1 s for the focus before it.
    const [full = 0, second = 0] = [drawing(1), gentle(1)].map((p) => settlePlanner([p])(0, 20))
    // An emoji of a family: 1 character in Swift, and 8 UTF-16 units.
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"
    for (const [char, length, helper] of [
      ["a", 50, 0.447],
      ["a", 1700, 8.413],
      [family, 1700, 8.413],
    ] as const) {
      const steps = [drawing(1), { action: "type", text: char.repeat(length) }, gentle(1)]
      /** The plan of the first path when the `type` has this time. */
      const planFor = (typing: number) => settlePlanner(steps)(0, full + 1 + typing + second)
      expect(planFor(helper - 0.001), `${length} of ${char}`).toBeLessThan(full)
      expect(planFor(helper + 0.1), `${length} of ${char}`).toBe(full)
    }
    const cases: Array<[steps: Array<Record<string, unknown>>, ms: number]> = [
      [[{ action: "type", text: "a".repeat(1700) }], 8000],
      [[{ action: "type", text: "\n".repeat(66) }], 8000],
      [Array(2).fill({ action: "key", key: "a", holdMs: 4000 }), 4000],
      [Array(2).fill({ action: "keypress", key: "a", holdMs: 4000 }), 4000],
    ]
    for (const [steps, ms] of cases) {
      const w = world({ open: 5000, [String(steps[0]?.action)]: ms })
      const got = await w.batch([OPEN, drawing(6), ...steps, gentle(12)])
      expect(got, String(steps[0]?.action)).toMatchObject([{ drawn: true }, { drawn: true }])
    }
    // A short text and a usual key keep the slow corners.
    const short = [
      { action: "type", text: "hello" },
      { action: "key", key: "return" },
    ]
    const [first] = await world({}).batch([drawing(4), ...short, drawing(3)])
    expect(first?.points).toBe(12 + 10 * 8 + 9)
  })

  test("a path that drew nothing gives its time to the later paths", async () => {
    const full = 12 + 10 * 8 + 9
    for (const completed of [0, undefined]) {
      const w = world({}, [{ code: "path_starts_on_control", completed }])
      const got = await w.batch([drawing(8), drawing(8)], false)
      expect(got[1], `completed ${completed}`).toEqual({ points: full, drawn: true })
    }
    // The same for a path that the plugin refuses, because it has no target.
    const noTarget = { ...drawing(8), windowId: undefined }
    expect(await world({}).batch([noTarget, drawing(8)], false)).toEqual([
      { points: full, drawn: true },
    ])
    // A path that drew a part keeps its time.
    for (const part of [{ completed: 1 }, { completed: 0, partial: true }]) {
      const w = world({}, [{ code: "window_changed", ...part }])
      const got = await w.batch([drawing(8), drawing(8)], false)
      expect(got[1]?.points, JSON.stringify(part)).toBeLessThan(full)
    }
  })

  test("no path loses the corners that all paths can have in the 20 s", async () => {
    const levels = [8, 6].map((slow) => 12 + 10 * slow + 9)
    /** The best points that each path can have, when slow corners fit for all of them. */
    const common = (counts: number[]): number | undefined =>
      levels.find((n) => {
        const given = Array.from({ length: n - 9 }, (_, i) => i)
        const one = pathSeconds([Array(2 * n).fill(0)], [given])
        return counts.reduce((sum, count) => sum + count, 0) * one <= 20
      })
    const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1)
    const pairs = upTo(14).flatMap((a) => upTo(14).map((b) => [a, b]))
    const triples = upTo(6).flatMap((a) => upTo(6).flatMap((b) => upTo(6).map((c) => [a, b, c])))
    expect((await world({}).batch([drawing(6), drawing(5)])).map((p) => p.points)).toEqual([81, 81])
    for (const counts of [...pairs, ...triples]) {
      const got = await world({}).batch(counts.map(drawing))
      const lowest = Math.min(...got.map((p) => p.points))
      expect(lowest, counts.join("+")).toBeGreaterThanOrEqual(common(counts) ?? 0)
    }
    // The same after a path that drew nothing.
    const w = world({ open: 8000 }, [{ completed: 0 }])
    const after = await w.batch([OPEN, drawing(1), drawing(3), drawing(6)], false)
    expect(after.slice(1).map((p) => p.points)).toEqual([81, 81])
  })

  test("the time of a path that drew nothing does not make a later path fail", async () => {
    const key = { action: "key", key: "a", holdMs: 5000 }
    const w = world({ key: 5100, startCheck: 1000, activate: 3000 }, [{ completed: 0 }])
    const steps = [OPEN, drawing(5), key, drawing(10), key, drawing(25)]
    expect(await w.batch(steps, false)).toMatchObject([
      { drawn: false },
      { points: 12 + 9, drawn: true },
      { drawn: true },
    ])
  })

  test("a timeoutMs that is not valid does not take time from a later path", async () => {
    const wait = { action: "wait", for: "gone", role: "AXSheet" }
    const slowOpen = { ...OPEN, timeoutMs: 15_000 }
    for (const timeoutMs of [-15_000, 1e12]) {
      const steps = [drawing(6), slowOpen, { ...wait, timeoutMs }, drawing(6)]
      const got = await world({ open: 15_000 }).batch(steps, false)
      expect(got, `${timeoutMs}`).toMatchObject([
        { points: 12 + 10 * 3 + 9, drawn: true },
        { drawn: true },
      ])
    }
  })

  test("a path leaves 4 s for the start check and to activate the app", async () => {
    for (let seconds = 0; seconds <= 20; seconds++) {
      const w = world({ open: 1000 * seconds, startCheck: 1000, activate: 3000 })
      expect(await w.batch([OPEN, drawing(8)]), `open ${seconds} s`).toMatchObject([
        { drawn: true },
      ])
    }
  })

  test("a path leaves 1 s for the start check of a later path", async () => {
    const w = world({ open: 10_000, startCheck: 1000, activate: 3000 })
    const got = await w.batch([OPEN, drawing(1), drawing(43)])
    expect(got).toMatchObject([{ drawn: true }, { points: 12, drawn: true }])
  })

  test("the timeoutMs of a step between two paths counts, not its default", async () => {
    const wait = { action: "wait", for: "gone", role: "AXSheet", timeoutMs: 25_000 }
    const long = await world({ find: 25_000 }).batch([drawing(3), wait, drawing(3)])
    expect(long).toMatchObject([{ drawn: true }, { drawn: true }])
    // A short limit keeps the slow corners.
    const short = { ...OPEN, timeoutMs: 1000 }
    const [first] = await world({ open: 1000 }).batch([drawing(4), short, drawing(4)])
    expect(first?.points).toBe(12 + 10 * 8 + 9)
  })

  test("a small path gets slow corners when the large one has no time for them", async () => {
    const got = await world({}).batch([drawing(1), drawing(40)])
    expect(got.map((p) => p.points)).toEqual([12 + 10 * 8 + 9, 12 + 9])
  })

  test("when the plain points do not fit, the error of the helper stays", async () => {
    const got = await world({ open: 27_000 }).batch([OPEN, drawing(8)])
    expect(got).toEqual([{ points: 12, drawn: false }])
  })

  test("a single path after a slow start of the helper is drawn too", async () => {
    for (const seconds of [0, 5, 10, 15, 20]) {
      const got = await world({}).single(1000 * seconds, drawing(8))
      expect(got, `start ${seconds} s`).toMatchObject([{ drawn: true }])
    }
    const [full] = await world({}).single(0, drawing(8))
    expect(full?.points).toBe(12 + 10 * 8 + 9)
  })
})
