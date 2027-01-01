/**
 * The core requirement: the terminal shows `working` for the full turn, also
 * while the model sends nothing for two minutes.
 */

import { afterEach, describe, expect, test } from "bun:test"

import { Bench, type BenchOptions } from "../__fixtures__/bench.ts"
import type { Frame } from "../__fixtures__/fake-terminal.ts"

const THINK_MS = 120_000
/** Ghostty and iTerm2 hide a bar after this time. */
const TERMINAL_LIMIT_MS = 15_000
const CLEAN = { ok: true, outcome: "completed", stopReason: "end_turn" }
const IDLE_BAR = "4;0;0"

const STATUS_TERMINAL = { name: "iTerm2 3.7.11", status: "?" }
const BAR_TERMINAL = { name: "ghostty 1.3.0" }

let bench: Bench
afterEach(() => bench.close())

function open(probe: { name?: string; status?: string }, options?: BenchOptions): Bench {
  bench = new Bench(options)
  bench.attach(probe).clear()
  return bench
}

/** The longest time with no send, from the start of the turn to `end`. */
function longestSilence(frames: readonly Frame[], start: number, end: number): number {
  const times = [start, ...frames.map((frame) => frame.at), end]
  return Math.max(...times.slice(1).map((time, i) => time - (times[i] ?? 0)))
}

async function silentStatusTurn(source?: string): Promise<void> {
  open(STATUS_TERMINAL)
  bench.clock.advance(1_000)
  await bench.start()
  expect(bench.terminal.frames).toHaveLength(1)
  expect(bench.terminal.frames[0]?.at).toBe(1_000)
  expect(bench.statuses).toEqual(["working: Working"])

  bench.clock.advance(THINK_MS)
  expect(bench.statuses).toEqual(["working: Working"])

  await bench.finish({ ...CLEAN, source })
  expect(bench.statuses).toEqual(["working: Working"])
  bench.clock.advance(2_000)
  expect(bench.statuses).toHaveLength(2)
  await expectQuiet()
}

async function silentBarTurn(lateMs: number, source?: string): Promise<void> {
  open(BAR_TERMINAL)
  bench.clock.lateMs = lateMs
  await bench.start()
  expect(bench.bars).toEqual(["4;3;0"])

  bench.clock.advance(THINK_MS)
  const bars = bench.terminal.frames.filter((frame) => frame.code === 9)
  expect(new Set(bars.map((frame) => frame.payload))).toEqual(new Set(["4;3;0"]))
  expect(longestSilence(bars, 0, THINK_MS)).toBeLessThan(TERMINAL_LIMIT_MS)
  expect(longestSilence(bars, 0, THINK_MS)).toBe(5_000 + lateMs)

  await bench.finish({ ...CLEAN, source })
  expect(bench.bars).not.toContain(IDLE_BAR)
  bench.clock.advance(5_000)
  expect(bench.bars.filter((bar) => bar === IDLE_BAR)).toHaveLength(1)
  expect(bench.bars.at(-1)).toBe(IDLE_BAR)
  await expectQuiet()
}

/** After the turn: no timer, and no byte in ten minutes. */
async function expectQuiet(): Promise<void> {
  expect(bench.clock.active).toBe(0)
  const count = bench.terminal.frames.length
  bench.clock.advance(600_000)
  expect(bench.terminal.frames).toHaveLength(count)
}

describe("no gap in a silent think of 120 s", () => {
  test("1. OSC 7501: one working record from the start of the turn", async () => {
    await silentStatusTurn()
    expect(bench.status).toBe("done: Finished")
  })

  test.each([0, 2_000])("2. OSC 9;4: the bar repeats, timers %d ms late", async (lateMs) => {
    await silentBarTurn(lateMs)
  })

  test("3. a cron turn", async () => {
    await silentStatusTurn("cron:42")
    bench.close()
    await silentBarTurn(2_000, "cron:42")
  })

  test("4. an intercom turn", async () => {
    await silentStatusTurn("intercom")
    expect(bench.status).toBe("done: Finished")
    bench.close()
    await silentBarTurn(2_000, "intercom")
  })

  test("5. think, tool, retry and quota wait: only a wait for the user changes it", async () => {
    open(BAR_TERMINAL)
    await bench.start()
    for (const channel of ["llm.outputDelta", "tool.didInvoke", "llm.retry", "quota.wait"]) {
      await bench.emit([channel, { text: "x" }])
      bench.clock.advance(THINK_MS)
    }
    expect(bench.statuses).toEqual(["working: Working"])
    expect(new Set(bench.bars)).toEqual(new Set(["4;3;0"]))

    const wait = { sid: "s", waitId: "w1", kind: "question" }
    await bench.emit(["wait.didChange", { ...wait, state: "open" }])
    expect(bench.status).toBe("blocked: Needs your answer")
    expect(bench.bars.at(-1)).toBe("4;4;100")
    bench.clear()
    bench.clock.advance(THINK_MS)
    expect(bench.bars).toHaveLength(THINK_MS / 5_000)
    expect(new Set(bench.bars)).toEqual(new Set(["4;4;100"]))

    await bench.emit(["wait.didChange", { ...wait, state: "closed" }])
    expect(bench.statuses).toEqual(["working: Working"])
    expect(bench.bars.at(-1)).toBe("4;3;0")
    await bench.finish(CLEAN)
    bench.clock.advance(2_000)
    expect(bench.status).toBe("done: Finished")
  })
})

describe("the repeat vectors: 60 s of work with no event", () => {
  const sixtySeconds = async (name: string): Promise<Frame[]> => {
    open({ name })
    await bench.start()
    bench.clock.advance(60_000)
    return bench.terminal.frames.filter((frame) => frame.code === 9)
  }
  const TIMES = Array.from({ length: 13 }, (_, i) => i * 5_000)

  test("48: ghostty gets 13 equal frames, one each 5 s", async () => {
    const frames = await sixtySeconds("ghostty 1.3.0")
    expect(frames.map((frame) => frame.at)).toEqual(TIMES)
    expect(new Set(frames.map((frame) => frame.payload))).toEqual(new Set(["4;3;0"]))
  })

  test("49: tmux gets 13 frames, and no two in sequence are equal", async () => {
    const frames = await sixtySeconds("tmux 3.8b")
    expect(frames.map((frame) => frame.at)).toEqual(TIMES)
    expect(frames.map((frame) => frame.payload)).toEqual(
      TIMES.map((_, i) => (i % 2 === 0 ? "4;3;0" : "4;3;1")),
    )
  })
})
