/**
 * The plugin forgets a turn at each end of it: success, a permanent error, and
 * an abort. It keeps the turn while the host retries.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import {
  endStreamError,
  exec,
  FakeCursorServer,
  type Step,
  text,
  turnEnded,
} from "./__fixtures__/bidi-server.ts"
import { openSession } from "./__fixtures__/core-loop.ts"
import { useOfflineFetch } from "./__fixtures__/offline-fetch.ts"
import {
  cursorBidiSessionKeysForTests,
  resetCursorBidiSessionsForTests,
} from "./cursor-bidi-session.ts"

const A = { file_path: "/work/a.txt" }
const callA: Step = { frames: [exec(1, "a", "Read", A)] }
const closes: Step = { frames: [], close: true }
const done: Step = { frames: [text("done"), turnEnded()] }

const env = { ...process.env }
beforeEach(() => {
  process.env.MA_CURSOR_BIDI_HEARTBEAT_MS = "0"
  process.env.MA_CURSOR_CARRY_DIR = ""
})
afterEach(() => {
  process.env = { ...env }
  resetCursorBidiSessionsForTests()
})

function expectEmpty(s: ReturnType<typeof openSession>): void {
  expect(s.signals.length).toBeGreaterThan(0)
  expect(s.turnsKept()).toEqual([])
  expect(s.listenersKept()).toEqual([])
  expect(cursorBidiSessionKeysForTests()).toEqual([])
}

describe("cursor turn state: empty after each end of a turn", () => {
  useOfflineFetch()

  for (const [what, script, outcome] of [
    ["success", () => [callA, done], "completed"],
    ["success after a retry", (run) => [callA, run === 0 ? closes : done], "completed"],
    [
      "a permanent error",
      () => [callA, { frames: [endStreamError("permission_denied")], close: true }],
      "waiting",
    ],
    [
      "HTTP 400 on a retry",
      (run) => (run ? [{ frames: [], status: 400 }] : [callA, closes]),
      "waiting",
    ],
    [
      "an exec number that comes again",
      () => [{ frames: [...callA.frames, exec(1, "b", "Write", A)] }],
      "waiting",
    ],
  ] as [string, (run: number) => Step[], string][]) {
    test(what, async () => {
      const s = openSession(new FakeCursorServer(script))
      expect((await s.run("go")).outcome).toBe(outcome as never)
      expectEmpty(s)
    })
  }

  test("an abort during a tool", async () => {
    let abort = () => {}
    const s = openSession(new FakeCursorServer([[callA, done]]), async () => {
      abort()
      return "stopped"
    })
    abort = () => s.session.abort("stop")
    expect((await s.run("go")).outcome).toBe("aborted")
    expectEmpty(s)
  })

  test("an abort during a retry wait, and the turn is there before it", async () => {
    let abort = () => {}
    let before = 0
    const s = openSession(new FakeCursorServer([[callA, closes]]), undefined, async () => {
      before = s.turnsKept().length
      abort()
      throw new DOMException("aborted", "AbortError")
    })
    abort = () => s.session.abort("stop")
    expect((await s.run("go")).outcome).toBe("aborted")
    expect(before).toBe(1)
    expectEmpty(s)
  })

  test("a retry in the same turn finds the recorded result", async () => {
    const server = new FakeCursorServer([
      [callA, closes],
      [callA, closes],
      [callA, done],
    ])
    const s = openSession(server)
    const { run, tools } = s
    expect((await run("go")).outcome).toBe("completed")
    expect(tools).toEqual(["a"])
    expect(server.replies.map((r) => r.text)).toEqual(["content", "content", "content"])
    expectEmpty(s)
  })

  for (const [what, answer, outcome] of [
    ["a recovery stop", { frames: [endStreamError("unauthenticated")], close: true }, "waiting"],
    ["partial text two times", { frames: [text("half")], close: true }, "truncated"],
  ] as [string, Step, string][]) {
    test(`100 settled sessions after ${what}: no listener, and no state after the sessions go`, async () => {
      const settle = async () => {
        const refs: WeakRef<AbortSignal>[] = []
        for (let i = 0; i < 100; i++) {
          const s = openSession(new FakeCursorServer(() => [callA, answer]))
          expect((await s.run("go")).outcome).toBe(outcome as never)
          expect(s.listenersKept()).toEqual([])
          refs.push(...s.signals)
        }
        return refs
      }
      const refs = await settle()
      expect(refs.length).toBeGreaterThanOrEqual(100)
      expect(cursorBidiSessionKeysForTests()).toEqual([])
      for (let i = 0; i < 20; i++) {
        await Bun.sleep(5)
        Bun.gc(true)
      }
      const alive = new Set(refs.map((ref) => ref.deref()).filter((signal) => signal !== undefined))
      // The collector can keep a few objects that are still on the stack.
      expect(alive.size).toBeLessThan(10)
    })
  }
})
