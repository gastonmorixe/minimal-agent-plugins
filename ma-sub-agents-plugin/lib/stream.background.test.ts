/**
 * The worker stream reader and the background job kinds (background promotion
 * phase 1b, PROPOSAL 11.3). A headless worker with `ma-jobs` can put six new
 * kinds into its stream-json stdout. The reader must stay correct: it ignores
 * them for telemetry, and it counts their `ts` as liveness (the `job_wait`
 * heartbeat keeps the stall watchdog quiet).
 *
 * A test may import core. Plugin runtime code may not (the decoupling
 * contract), so the reader keeps its own tolerant wire views.
 */

import { describe, expect, it } from "bun:test"

import { BACKGROUND_EVENT_KINDS, STREAM_JSON_EVENT_KINDS } from "@minimal-agent/core/sdk/events"

import {
  createStreamState,
  feedStream,
  parseStream,
  streamEnded,
  streamProgress,
  streamReader,
} from "./stream.ts"

const SID = "98faecf9-0000-4000-8000-e807755bf90e"
const env = (seq: number, ts: number) => `"sessionId":"${SID}","seq":${seq},"ts":${ts}`

/** One valid stream line per background kind, in the shape core writes (`ts` applied by the caller). */
const SAMPLE: Record<string, (seq: number, ts: number) => string> = {
  tool_call_promoted: (seq, ts) =>
    `{"type":"tool_call_promoted","id":"toolu_1","tool":"Bash","jobId":"j1","trigger":"policy",${env(seq, ts)}}`,
  job_settled: (seq, ts) =>
    `{"type":"job_settled","jobId":"j1","callId":"toolu_1","tool":"Bash","title":"npm test","status":"failed","exitCode":1,"durationMs":93000,${env(seq, ts)}}`,
  job_pending: (seq, ts) => `{"type":"job_pending","jobIds":["j1","j2"],${env(seq, ts)}}`,
  job_delivered: (seq, ts) =>
    `{"type":"job_delivered","items":[{"jobId":"j1","callId":"toolu_1","tool":"Bash","title":"npm test","status":"done","exitCode":0,"durationMs":5,"text":"ok","fitted":false}],${env(seq, ts)}}`,
  job_hold: (seq, ts) => `{"type":"job_hold","held":2,${env(seq, ts)}}`,
  job_wait: (seq, ts) =>
    `{"type":"job_wait","running":["j1"],"waitedMs":60000,"ts":${ts},"sessionId":"${SID}","seq":${seq}}`,
}

/** A worker run with one Bash call that the policy promotes. The base has no job line. */
const BASE = [
  `{"type":"session_started","streamVersion":1,"sessionId":"${SID}","model":"m","provider":"p","effort":null,"seq":0,"ts":1000}`,
  `{"type":"turn_started","turn":1,${env(1, 1005)}}`,
  `{"type":"item_started","itemType":"tool_use","id":"toolu_1","toolName":"Bash","input":{"command":"npm test"},${env(2, 2000)}}`,
  `{"type":"tool_result","id":"toolu_1","name":"Bash","isError":false,"outputSummary":"started as j1","durationMs":30000,${env(3, 32_000)}}`,
  `{"type":"turn_completed","turn":1,"stopReason":"tool_use","usage":{"inputTokens":3,"outputTokens":9},${env(4, 32_010)}}`,
  `{"type":"turn_started","turn":2,${env(5, 32_020)}}`,
  `{"type":"item_completed","itemType":"text","id":"2:0","text":"Waiting for the tests.",${env(6, 32_100)}}`,
  `{"type":"turn_completed","turn":2,"stopReason":"end_turn","usage":{"inputTokens":4,"outputTokens":6},${env(7, 32_110)}}`,
  `{"type":"run_finished","outcome":"completed",${env(8, 32_120)}}`,
  `{"type":"result","text":"Done.","usage":{"inputTokens":7,"outputTokens":15},"stopReason":"end_turn","outcome":"completed","durationMs":31120,${env(9, 32_130)}}`,
]

/** BASE with the job lines spliced in, each `ts` inside the span of the base. */
function withJobLines(): string[] {
  const out = [...BASE]
  // promoted: after the call starts, before the handle `tool_result`
  out.splice(3, 0, SAMPLE.tool_call_promoted?.(20, 2100) ?? "")
  // heartbeat and hold: while the model idles
  out.splice(7, 0, SAMPLE.job_wait?.(21, 32_105) ?? "", SAMPLE.job_hold?.(22, 32_106) ?? "")
  // settle, pending and delivery: before the end of the run
  out.splice(
    11,
    0,
    SAMPLE.job_settled?.(23, 32_112) ?? "",
    SAMPLE.job_pending?.(24, 32_113) ?? "",
    SAMPLE.job_delivered?.(25, 32_114) ?? "",
  )
  return out
}

describe("stream reader and the background job kinds", () => {
  it("the sample table covers every background kind of core, and stream-json passes them", () => {
    expect(Object.keys(SAMPLE).sort()).toEqual([...BACKGROUND_EVENT_KINDS].sort())
    for (const kind of BACKGROUND_EVENT_KINDS) {
      expect(STREAM_JSON_EVENT_KINDS).toContain(kind)
    }
  })

  it("each background kind changes only the line count and the liveness clock", () => {
    for (const kind of BACKGROUND_EVENT_KINDS) {
      const base = parseStream(BASE.slice(0, 4).join("\n"))
      const s = parseStream([...BASE.slice(0, 4), SAMPLE[kind]?.(30, 500_000) ?? ""].join("\n"))
      expect(s.lines).toBe(base.lines + 1)
      expect(s.lastEventAt).toBe(500_000)
      // everything else equals the stream with no job line
      expect({ ...s, lines: 0, lastEventAt: 0 }).toEqual({ ...base, lines: 0, lastEventAt: 0 })
    }
  })

  it("a run with job lines folds to the same telemetry as the run without them", () => {
    const plain = parseStream(BASE.join("\n"))
    const jobs = parseStream(withJobLines().join("\n"))
    expect(jobs.lines).toBe(plain.lines + 6)
    expect(streamProgress(jobs)).toEqual(streamProgress(plain))
    expect(jobs.tools).toBe(1)
    expect(jobs.toolErrors).toBe(0)
    expect(jobs.toolMs).toBe(plain.toolMs)
    expect(jobs.turns).toBe(2)
    expect(jobs.outputTokens).toBe(plain.outputTokens)
    expect(jobs.outcome).toBe("completed")
    expect(jobs.result).toEqual(plain.result)
    expect(jobs.activity).toEqual(plain.activity)
    expect(streamEnded(jobs)).toBe(true)
  })

  it("tool_call_promoted keeps the call in flight until its handle tool_result", () => {
    const upTo = (n: number) => parseStream(withJobLines().slice(0, n).join("\n"))
    // lines: session_started, turn_started, item_started, tool_call_promoted
    const promoted = upTo(4)
    expect(promoted.inFlightCount).toBe(1)
    expect(promoted.phase).toBe("tool")
    // the handle tool_result follows and ends the wait
    const handled = upTo(5)
    expect(handled.inFlightCount).toBe(0)
    expect(handled.phase).toBe("waiting")
  })

  it("job_wait is a heartbeat: its ts resets the stall clock and the phase stays", () => {
    const s = parseStream(
      [
        ...BASE.slice(0, 2),
        `{"type":"run_finished","outcome":"completed",${env(2, 40_000)}}`,
        SAMPLE.job_wait?.(3, 100_000) ?? "",
        SAMPLE.job_wait?.(4, 160_000) ?? "",
      ].join("\n"),
    )
    expect(s.lastEventAt).toBe(160_000)
    expect(streamProgress(s)?.lastEventAt).toBe(160_000)
    // a waiting run has not ended: no `result` line yet
    expect(s.phase).toBe("finished")
    expect(s.result).toBeUndefined()
    expect(streamEnded(s)).toBe(false)
  })

  it("a job line with a malformed payload is skipped, never thrown", () => {
    const s = createStreamState()
    const rest = feedStream(
      s,
      [
        `{"type":"job_delivered","items":null,"ts":5}`,
        `{"type":"job_wait","running":"j1","waitedMs":"x","ts":"soon"}`,
        `{"type":"job_settled"}`,
        `{"type":"job_pending","jobIds":7}`,
        `{"type":"job_hold","held":{}}`,
        `{"type":"tool_call_promoted"}`,
        "",
      ].join("\n"),
    )
    expect(rest).toBe("")
    expect(s.lines).toBe(6)
    expect(s.tools).toBe(0)
    expect(s.error).toBeUndefined()
    expect(s.lastEventAt).toBe(5)
  })

  it("a kind that core adds later is ignored too", () => {
    const s = parseStream(`{"type":"job_future_kind","x":1,${env(0, 9)}}\n${BASE[2]}`)
    expect(s.lines).toBe(2)
    expect(s.tools).toBe(1)
  })

  it("the incremental reader folds job lines that arrive in later chunks", () => {
    const lines = withJobLines()
    let file = `${lines.slice(0, 4).join("\n")}\n`
    const read = streamReader({
      size: () => Buffer.byteLength(file),
      readRange: (_p, offset, length) =>
        Buffer.from(file)
          .subarray(offset, offset + length)
          .toString("utf-8"),
    })
    expect(read("/s")?.lines).toBe(4)
    file = `${lines.join("\n")}\n`
    const s = read("/s")
    expect(s?.lines).toBe(lines.length)
    expect(s?.result?.text).toBe("Done.")
    expect(s?.tools).toBe(1)
  })
})
