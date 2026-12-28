/**
 * Connection faults after a tool result, in the real core loop. Core retries
 * them with no limit and with its backoff. A completed tool does not run again.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import {
  endStreamError,
  exec,
  FakeCursorServer,
  FakeHost,
  type Step,
  text,
  textOf,
  turnEnded,
} from "./__fixtures__/bidi-server.ts"
import { openSession } from "./__fixtures__/core-loop.ts"
import { useOfflineFetch } from "./__fixtures__/offline-fetch.ts"
import { resetCursorBidiSessionsForTests } from "./cursor-bidi-session.ts"

const A = { file_path: "/work/a.txt" }
const callA: Step = { frames: [exec(1, "a", "Read", A)] }
const done: Step = { frames: [text("done"), turnEnded()] }
const closes: Step = { frames: [], close: true }
const idle: Step = { frames: [] }
const unavailable: Step = { frames: [endStreamError("unavailable")], close: true }

const env = { ...process.env }
beforeEach(() => {
  process.env.MA_CURSOR_BIDI_HEARTBEAT_MS = "0"
  process.env.MA_CURSOR_BIDI_CONTINUE_IDLE_MS = "20"
  process.env.MA_CURSOR_CARRY_DIR = ""
})
afterEach(() => {
  process.env = { ...env }
  resetCursorBidiSessionsForTests()
})

/** Run one turn. Returns the wait before each retry, with the longest jitter. */
async function play(script: (run: number) => Step[]) {
  const server = new FakeCursorServer(script)
  const s = openSession(server, undefined, undefined, () => 1)
  const delays: unknown[] = []
  s.session.subscribe((entry) => {
    if (entry.ch !== "diag" || entry.data.code !== "api.retry") return
    const delay = (entry.data.data as Record<string, unknown> | undefined)?.["delay-ms"]
    if (delay !== undefined) delays.push(delay)
  })
  const result = await s.run("go")
  return { ...s, server, delays, result }
}

describe("cursor: faults after a tool result", () => {
  useOfflineFetch()

  for (const [what, fault] of [
    ["closes", closes],
    ["goes idle", idle],
    ["sends unavailable", unavailable],
  ] as const) {
    test(`the server ${what} 20 times, then a success: core backoff, one tool run`, async () => {
      const { server, tools, delays, result } = await play((run) => [
        callA,
        run < 20 ? fault : done,
      ])
      expect(result.outcome).toBe("completed")
      expect(server.runs).toHaveLength(21)
      expect(tools).toEqual(["a"])
      expect(server.replies.every((r) => r.text === "content" && !r.isError)).toBe(true)
      expect(delays.slice(0, 10)).toEqual([
        200, 400, 800, 1600, 3200, 6400, 12_800, 25_600, 51_200, 60_000,
      ])
      expect(delays).toHaveLength(20)
    })
  }

  test("20 different faults, also new connections that fail: one tool run", async () => {
    const http503: Step = { frames: [], status: 503 }
    const { server, tools, delays, result } = await play((run) => {
      if (run === 20) return [callA, done]
      return [[callA, closes], [http503], [callA, idle], [unavailable]][run % 4]!
    })
    expect(result.outcome).toBe("completed")
    expect(server.runs).toHaveLength(21)
    expect(tools).toEqual(["a"])
    expect(delays).toHaveLength(20)
    expect(delays.every((ms) => Number(ms) > 0)).toBe(true)
  })

  test("20 attempts that the watchdog of the host stops: one tool run", async () => {
    const server = new FakeCursorServer((run) =>
      run === 0 ? [callA, closes] : run < 21 ? [idle] : [callA, done],
    )
    const host = new FakeHost(server, "watchdog", () => ({ text: "content" }))
    host.turnSignal = new AbortController().signal
    host.prompt("go")
    await host.turn()
    for (let i = 0; i < 20; i++) {
      const attempt = new AbortController()
      setTimeout(() => attempt.abort(), 1)
      await host.attempt(attempt.signal).catch(() => [])
    }
    expect(textOf(await host.turn())).toBe("done")
    expect(host.toolRuns).toHaveLength(1)
    expect(server.runs).toHaveLength(22)
  })

  test("closes while a tool runs: the turn goes on with each result", async () => {
    const { server, tools, result } = await play((run) =>
      run < 8
        ? [{ frames: [exec(1, `c${run}`, "Read", { file_path: `/work/${run}` })], close: true }]
        : [done],
    )
    expect(result.outcome).toBe("completed")
    expect(server.runs).toHaveLength(9)
    expect(tools).toHaveLength(8)
  })
})
