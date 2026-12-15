/**
 * OP-14: a worker in a long model request or a long tool call is not stalled.
 *
 * Core writes a `status` line with `heartbeat: true` after each 30 s with no
 * other line while a run is active (phase `sending`, `receiving` or
 * `running_tool`). The supervisor reads `lastEventAt` from the stream, so a
 * child that writes those lines keeps its slot. A beat is not a wait: the
 * widget shows no wait for it, and it does not end an open tool row. A child
 * with no line for 300 s is still stalled. Fake clock only.
 *
 * @module sub-agents/lib/stream.idle-heartbeat.test
 */

import { describe, expect, it } from "bun:test"

import { createStreamState, feedStream, progressWait, streamProgress } from "./stream.ts"
import { DEFAULT_STALL_SEC, supervisorTick, type WorkerProbe } from "./supervisor.ts"
import { type SubagentRecord, sessionId, subagentId } from "./types.ts"
import { renderWidget } from "./widget.ts"

const T0 = Date.parse("2026-12-15T12:00:00.000Z")
const HOUR = 3_600_000
const LEAD = sessionId("ba0ad20f-1111-4111-8111-111111111111")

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
    leadSid: LEAD,
    // A long deadline: this test is about the stall watchdog only.
    budget: { deadlineSec: 24 * 3600 },
  }
}

const line = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`

const beat = (ts: number, phase: string, toolName?: string): string =>
  line({
    type: "status",
    sessionId: "s",
    seq: 0,
    ts,
    phase,
    ...(toolName ? { toolName } : {}),
    heartbeat: true,
  })

describe("supervisor and a child with idle beats (OP-14)", () => {
  it("only beats each 30 s for 1 h: no grace, no kill, no wait in the widget", () => {
    const state = createStreamState()
    feedStream(state, line({ type: "session_started", ts: T0, model: "m" }))
    feedStream(state, line({ type: "turn_started", ts: T0 + 1_000, turn: 1 }))
    const toolAt = T0 + 30 * 60_000
    let records: readonly SubagentRecord[] = [rec()]
    let ticks = 0
    // The child: a silent request for 30 min, then one tool for 30 min.
    // It writes a beat each 30 s. The supervisor ticks each 10 s.
    for (let at = T0 + 10_000; at < T0 + HOUR; at += 10_000) {
      if (at === toolAt) {
        feedStream(
          state,
          line({
            type: "item_started",
            ts: at,
            itemType: "tool_use",
            id: "t1",
            toolName: "Bash",
            input: { command: "make" },
          }),
        )
        feedStream(state, line({ type: "status", ts: at, phase: "running_tool", toolName: "Bash" }))
      } else if ((at - T0) % 30_000 === 0) {
        const phase = at < T0 + 10 * 60_000 ? "sending" : "receiving"
        feedStream(state, at < toolAt ? beat(at, phase) : beat(at, "running_tool", "Bash"))
      }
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
      if (st?.kind === "running") {
        expect(st.grace).toBeUndefined()
        expect(progressWait(st.progress)).toBeUndefined()
      }
      records = out.records
      ticks++
    }
    expect(ticks).toBe(359)
    // The tool row stays open through the beats.
    expect(state.inFlightTools.size).toBe(1)
    const last = records[0]?.status
    expect(last?.kind).toBe("running")
    if (last?.kind === "running") {
      expect(last.progress.phase).toBe("tool")
      expect(last.progress.toolSince).toBe(toolAt)
    }
    const widget = renderWidget(records, {
      ansi: false,
      tick: 0,
      nowMs: T0 + HOUR,
      leadSid: LEAD,
    })
    expect(widget).toContain("Bash: make")
    expect(widget).not.toMatch(/idle|retry|quota|stopping/i)
  })

  it("a child with no line for 300 s is still stalled", () => {
    const state = createStreamState()
    feedStream(state, line({ type: "session_started", ts: T0, model: "m" }))
    feedStream(state, beat(T0 + 30_000, "sending"))
    const progress = streamProgress(state)
    const at = T0 + 30_000 + DEFAULT_STALL_SEC * 1000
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
})
