/**
 * How a Cursor reply ends, on the bidi path and on the legacy path
 * (`MA_CURSOR_BIDI=0`), in the real core loop with a fake server. Only
 * `turn_ended` completes a reply. A close with output and no `turn_ended` is a
 * cut: it must not end the run as "completed".
 */

import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import {
  completed,
  endStream,
  endStreamError,
  exec,
  FakeCursorServer,
  liveFrame,
  type Step,
  text,
  thinking,
  turnEnded,
  update,
} from "./__fixtures__/bidi-server.ts"
import { openSession } from "./__fixtures__/core-loop.ts"
import live from "./__fixtures__/live-bidi.json" with { type: "json" }
import { useOfflineFetch } from "./__fixtures__/offline-fetch.ts"
import { connectFrameProto } from "./connect/stream.ts"
import {
  cursorBidiSessionKeysForTests,
  resetCursorBidiSessionsForTests,
} from "./cursor-bidi-session.ts"
import { encMsg, encVarintField } from "./proto/wire.ts"
import { translateCursorStream } from "./response-stream.ts"
import { CursorBidiEnvelopeTranslator } from "./response-stream-bidi.ts"

/** The run is aborted at this request: an error with no retry limit gets here. */
const REQUEST_LIMIT = 12

const A = { file_path: "/work/a.txt" }
const heartbeat = () => update(13)
const closed = (...frames: Uint8Array[]): Step => ({ frames, close: true })
const DONE = closed(text("done"), turnEnded())

const env = { ...process.env }
beforeEach(() => {
  process.env.MA_CURSOR_BIDI_HEARTBEAT_MS = "0"
  process.env.MA_CURSOR_BIDI_CONTINUE_IDLE_MS = "300"
  process.env.MA_CURSOR_CARRY_DIR = ""
})
afterEach(() => {
  process.env = { ...env }
  resetCursorBidiSessionsForTests()
})

/** Run one turn. The Run `n` gets `runs[n]`. The last one repeats. */
const play = (...runs: Step[][]) => playRuns(runs)

/** The same. With `reset`, each close of the server is a connection reset. */
async function playRuns(runs: Step[][], reset = false) {
  let abort = () => {}
  const server = new FakeCursorServer((run) => {
    if (run + 1 >= REQUEST_LIMIT) abort()
    return runs[Math.min(run, runs.length - 1)] ?? []
  })
  if (reset) {
    const { request } = server.client
    server.client.request = async (input) => {
      const response = await request(input)
      const end = new TransformStream<Uint8Array, Uint8Array>({
        flush() {
          throw Object.assign(new Error("socket reset"), { code: "ECONNRESET" })
        },
      })
      return { ...response, body: response.body.pipeThrough(end) }
    }
  }
  const s = openSession(server)
  abort = () => s.session.abort("test limit")
  const errors: unknown[] = []
  s.session.subscribe((entry) => {
    if (entry.ch === "event" && entry.data.type === "error") errors.push(entry.data)
  })
  const result = await s.run("go")
  const error = "error" in result ? result.error : undefined
  return { ...s, outcome: result.outcome, requests: server.runs.length, error, errors, server }
}

/** How many times `part` is in `value`. */
const times = (value: string | undefined, part: string) => (value ?? "").split(part).length - 1

for (const [path, bidi] of [
  ["bidi", undefined],
  ["legacy", "0"],
] as const) {
  describe(`${path}: the connection closes with no turn_ended`, () => {
    useOfflineFetch()
    beforeEach(() => {
      if (bidi === undefined) delete process.env.MA_CURSOR_BIDI
      else process.env.MA_CURSOR_BIDI = bidi
    })

    for (const [end, last] of [
      ["a close", []],
      ["an empty end-stream frame", [endStream()]],
    ] as const) {
      test(`text, ${end}: the run continues, and the text is there one time`, async () => {
        const r = await play([closed(text("part one"), ...last)], [DONE])
        expect(r).toMatchObject({ outcome: "completed", requests: 2, errors: [] })
        expect(times(r.server.runs[1], "part one")).toBe(1)
        expect(times(r.server.runs[1], "continue.stream_interrupted")).toBe(1)
      })

      test(`only thinking, ${end}: the request goes again`, async () => {
        const r = await play([closed(thinking("hmm"), ...last)], [DONE])
        expect(r).toMatchObject({ outcome: "completed", requests: 2, errors: [] })
        expect(times(r.server.runs[1], "continue.stream_interrupted")).toBe(0)
      })
    }

    test("a cut keeps the token count of the server", async () => {
      const count = connectFrameProto(encMsg(3, encMsg(5, encVarintField(1, 1000))))
      const r = await play([closed(text("part"), count)], [DONE])
      expect(r).toMatchObject({ outcome: "completed", requests: 2 })
      expect(r.events.slice(0, 6)).toEqual([
        "message_start",
        "text_start",
        "text_delta",
        "text_stop",
        "message_delta",
        "stream_error",
      ])
    })

    test("text, always: one continuation, then truncated", async () => {
      expect(await play([closed(thinking("hmm"), text("part"))])).toMatchObject({
        outcome: "truncated",
        requests: 2,
      })
    })

    test("only thinking, always: 3 retries, then waiting with a clear reason", async () => {
      const r = await play([closed(thinking("hmm"))])
      expect(r).toMatchObject({ outcome: "waiting", requests: 4, tools: [] })
      expect(r.error).toMatchObject({ message: expect.stringContaining("before the turn ended") })
      expect(r.errors).toMatchObject([
        { code: "no_answer", hint: expect.stringContaining("no answer") },
      ])
      expect(r.listenersKept()).toEqual([])
      expect(cursorBidiSessionKeysForTests()).toEqual([])
    })

    test("a connection reset after thinking has no retry limit", async () => {
      const r = await playRuns([[closed(thinking("hmm"))]], true)
      expect(r).toMatchObject({ outcome: "aborted", requests: REQUEST_LIMIT })
    })

    for (const [name, frames] of [
      ["no frame", []],
      ["only a heartbeat", [heartbeat()]],
      ["an empty end-stream frame", [endStream()]],
    ] as const) {
      test(`no output, ${name}: the permanent error, one request`, async () => {
        const r = await play([closed(...frames)], [DONE])
        expect(r).toMatchObject({ outcome: "waiting", requests: 1 })
        expect(String(r.error)).toContain("usage limit")
      })
    }

    test("a server error after text stays that error", async () => {
      const r = await play([closed(text("part"), endStreamError("permission_denied"))], [DONE])
      expect(r).toMatchObject({ outcome: "waiting", requests: 1 })
      expect(String(r.error)).toContain("permission_denied")
    })

    test("valid: turn_ended after text, after thinking, and alone", async () => {
      for (const frames of [[text("hi")], [thinking("hmm")], []]) {
        const r = await play([closed(...frames, turnEnded())])
        expect(r).toMatchObject({ outcome: "completed", requests: 1, errors: [] })
      }
    })

    test("valid: a heartbeat after turn_ended, and no end-stream frame", async () => {
      const r = await play([closed(text("hi"), turnEnded(), heartbeat())])
      expect(r).toMatchObject({ outcome: "completed", requests: 1, errors: [] })
    })

    test("the recording run-resp.bin is a complete reply", async () => {
      const file = Bun.file(join(import.meta.dir, "__fixtures__/run-resp.bin"))
      const r = await play([closed(new Uint8Array(await file.arrayBuffer()))])
      expect(r).toMatchObject({ outcome: "completed", requests: 1, errors: [] })
    })
  })
}

describe("bidi: tools", () => {
  useOfflineFetch()

  test("the recording live-bidi.json is a complete reply", async () => {
    const events = live.requests[0]!.events as Parameters<typeof liveFrame>[0][]
    const at = (id: string) =>
      events.findIndex((e) => e.event === "tool_call_completed" && e.id === id)
    const frames = (from: number, to?: number) => events.slice(from, to).map(liveFrame)
    const r = await play([
      { frames: frames(0, at("call_2")) },
      { frames: frames(at("call_2"), at("call_3")) },
      closed(...frames(at("call_3"))),
    ])
    expect(r).toMatchObject({ outcome: "completed", requests: 1, errors: [] })
    expect(r.tools).toEqual(["call_2", "call_3"])
  })

  test("a cut after the result: the tool does not run again", async () => {
    const callA: Step = { frames: [exec(1, "a", "Read", A)] }
    for (const cut of [text("part"), thinking("hmm")]) {
      const r = await play([callA, closed(cut)], [callA, DONE])
      expect(r).toMatchObject({ outcome: "completed", requests: 2, tools: ["a"] })
    }
  })

  test("only thinking after the result, always: the same limit, one tool run", async () => {
    const r = await play([{ frames: [exec(1, "a", "Read", A)] }, closed(thinking("hmm"))])
    expect(r).toMatchObject({ outcome: "waiting", requests: 4, tools: ["a"] })
    expect(r.errors).toMatchObject([{ code: "no_answer" }])
  })

  test("a close directly after the result, 20 times: the user sees each retry", async () => {
    const callA: Step = { frames: [exec(1, "a", "Read", A)] }
    const server = new FakeCursorServer((run) => [callA, run < 20 ? closed() : DONE])
    // The longest jitter, so each wait is the full backoff.
    const s = openSession(server, undefined, undefined, () => 1)
    /** The `status` events that a host reads, and the Runs that were open at each one. */
    const seen: object[] = []
    s.session.subscribe((entry) => {
      if (entry.ch !== "event" || entry.data.type !== "status") return
      const { phase, attempt, nextDelayMs, cause, heartbeat } = entry.data
      if (phase !== "retrying" || heartbeat) return
      seen.push({ attempt, nextDelayMs, cause, runs: server.runs.length })
    })
    expect((await s.run("go")).outcome).toBe("completed")
    const waits = [200, 400, 800, 1600, 3200, 6400, 12_800, 25_600, 51_200]
    expect(seen).toEqual(
      Array.from({ length: 20 }, (_, i) => ({
        attempt: i + 2,
        nextDelayMs: waits[i] ?? 60_000,
        cause: "stream_closed_without_terminal",
        // The event comes before the wait, so before the next Run.
        runs: i + 1,
      })),
    )
    expect(server.runs).toHaveLength(21)
    expect(s.tools).toEqual(["a"])
  })

  test("an abort by the host is not an error", () => {
    const translator = new CursorBidiEnvelopeTranslator({ modelId: "m" })
    const payload = text("part").subarray(5)
    translator.push({ flags: 0, compressed: false, endStream: false, payload, rawPayload: payload })
    const types = translator.finishOnClose(true).map((ev) => ev.type)
    expect(types).toEqual(["text_stop", "message_delta", "message_stop"])
  })
})

describe("legacy: tools and an abort", () => {
  useOfflineFetch()
  beforeEach(() => {
    process.env.MA_CURSOR_BIDI = "0"
  })

  test("a tool step that ends before turn_ended is not a cut", async () => {
    const step = [exec(1, "a", "Read", A), completed("a", "Read", A)]
    const r = await play([closed(...step, turnEnded())], [DONE])
    expect(r).toMatchObject({ outcome: "completed", requests: 2, tools: ["a"], errors: [] })
  })

  test("a complete call and then a close: it runs one time", async () => {
    const r = await play([closed(text("I read."), completed("a", "Read", A))], [DONE])
    expect(r).toMatchObject({ outcome: "completed", requests: 2, tools: ["a"], errors: [] })
    expect(times(r.server.runs[1], "content")).toBeGreaterThan(0)
  })

  test("an abort by the host that looks like a clean end gives the abort reason", async () => {
    const user = new AbortController()
    const reason = new Error("user abort")
    async function* chunks() {
      yield text("part")
      user.abort(reason)
    }
    const types: string[] = []
    const read = async () => {
      const opts = { modelId: "m", signal: user.signal }
      for await (const ev of translateCursorStream(chunks(), opts)) types.push(ev.type)
    }
    await expect(read()).rejects.toBe(reason)
    expect(types).not.toContain("stream_error")
  })
})
