/**
 * SPEC-FLEET-8: a worker that is alive in a long wait is not stalled.
 *
 * Core writes a `status` line when a retry or quota wait starts, then one
 * `heartbeat: true` line every 30 s while the wait is open. The supervisor
 * reads `lastEventAt` from the stream, so a child that writes those lines
 * keeps its slot for hours. A child with no line for 300 s is still stalled.
 * Fake clock only: the test scripts the stream text and the tick times.
 *
 * @module sub-agents/lib/supervisor.wait-heartbeat.test
 */

import { describe, expect, it } from "bun:test"

import { createStreamState, feedStream, progressWait, streamProgress } from "./stream.ts"
import { DEFAULT_STALL_SEC, supervisorTick, type WorkerProbe } from "./supervisor.ts"
import { type SubagentRecord, sessionId, subagentId } from "./types.ts"

const T0 = Date.parse("2026-12-15T12:00:00.000Z")
const HOUR = 3_600_000

function rec(): SubagentRecord {
  return {
    id: subagentId("A1"),
    sid: sessionId("9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978"),
    label: "worker",
    type: "worker",
    model: "claude-haiku-4-5",
    task: "t",
    isolation: "fresh",
    workspace: "inherit-cwd",
    spawnedAt: new Date(T0).toISOString(),
    status: {
      kind: "running",
      pid: 4242,
      startedAt: new Date(T0).toISOString(),
      progress: { tools: 0, tokens: 0 },
    },
    depth: 1,
    leadSid: sessionId("ba0ad20f-1111-4111-8111-111111111111"),
    // A long deadline: this test is about the stall watchdog only.
    budget: { deadlineSec: 24 * 3600 },
  }
}

const line = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`

/** The status line of a quota wait at `ts`, with the time left to `resetAt`. */
function quotaLine(ts: number, resetAt: number, heartbeat: boolean): string {
  return line({
    type: "status",
    sessionId: "s",
    seq: 0,
    ts,
    phase: "waiting_for_quota",
    attempt: 2,
    nextDelayMs: resetAt - ts,
    resetAt,
    cause: "rate_limit_error",
    ...(heartbeat ? { heartbeat: true } : {}),
  })
}

describe("supervisor and a child in a long quota wait (SPEC-FLEET-8)", () => {
  it("a waiting_for_quota line every 30 s for 2 h: no grace, no kill", () => {
    const resetAt = T0 + 2 * HOUR
    const state = createStreamState()
    feedStream(state, line({ type: "session_started", ts: T0, model: "m" }))
    feedStream(state, line({ type: "turn_started", ts: T0 + 1_000, turn: 1 }))
    let records: readonly SubagentRecord[] = [rec()]
    let ticks = 0
    // The child writes a line each 30 s. The supervisor ticks each 10 s.
    for (let at = T0 + 5_000; at < resetAt; at += 10_000) {
      const sinceStart = at - (T0 + 5_000)
      if (sinceStart % 30_000 === 0) feedStream(state, quotaLine(at, resetAt, sinceStart > 0))
      const progress = streamProgress(state)
      const probe: WorkerProbe = { alive: true, ...(progress ? { progress } : {}) }
      const out = supervisorTick({
        records,
        probes: new Map([["A1", probe]]),
        now: new Date(at).toISOString(),
        nowMs: at,
      })
      expect(out.effects).toEqual([])
      const st = out.records[0]?.status
      expect(st?.kind).toBe("running")
      if (st?.kind === "running") expect(st.grace).toBeUndefined()
      records = out.records
      ticks++
    }
    expect(ticks).toBe(720)
    // The widget data shows the wait with its reset time.
    const last = records[0]?.status
    expect(last?.kind).toBe("running")
    if (last?.kind === "running") {
      expect(progressWait(last.progress)).toEqual({
        phase: "waiting_for_quota",
        resetAt,
        until: resetAt,
        cause: "rate_limit_error",
      })
    }
  })

  it("a child with no line for 300 s is still stalled", () => {
    const state = createStreamState()
    feedStream(state, line({ type: "session_started", ts: T0, model: "m" }))
    feedStream(state, quotaLine(T0 + 1_000, T0 + 2 * HOUR, false))
    const progress = streamProgress(state)
    const at = T0 + 1_000 + DEFAULT_STALL_SEC * 1000
    const out = supervisorTick({
      records: [rec()],
      probes: new Map([["A1", { alive: true, ...(progress ? { progress } : {}) }]]),
      now: new Date(at).toISOString(),
      nowMs: at,
    })
    expect(out.effects.map((e) => e.type)).toEqual(["signal"])
    const st = out.records[0]?.status
    expect(st?.kind === "running" ? st.grace?.error : undefined).toBe(
      `stalled (no activity for ${DEFAULT_STALL_SEC}s)`,
    )
  })

  it("a line of work ends the wait, and running_tool also ends it", () => {
    const state = createStreamState()
    feedStream(state, quotaLine(T0, T0 + HOUR, false))
    expect(progressWait(streamProgress(state) ?? { tools: 0, tokens: 0 })).toBeDefined()
    feedStream(state, line({ type: "notice", ts: T0 + 1, notice: { message: "still waiting" } }))
    expect(state.wait?.phase).toBe("waiting_for_quota")
    feedStream(state, line({ type: "turn_started", ts: T0 + 2, turn: 2 }))
    expect(state.wait).toBeUndefined()
    feedStream(state, line({ type: "status", ts: T0 + 3, phase: "retrying", nextDelayMs: 4_000 }))
    expect(state.wait).toEqual({ phase: "retrying", until: T0 + 4_003 })
    feedStream(state, line({ type: "status", ts: T0 + 4, phase: "running_tool", toolName: "Bash" }))
    expect(state.wait).toBeUndefined()
  })
})
