/**
 * The ACP encoder and the background job events (background promotion phase
 * 1b, PROPOSAL 11.2 and 14). Phase 1b maps nothing new: the six events are
 * accepted and send no `session/update`. The handle `tool_result` of a
 * promoted call goes out as one plain `completed` update. The rest of the ACP
 * L1 mapping is phase 3b (see the TODO in `encoder.ts`).
 */

import { describe, expect, it } from "bun:test"

import type { AgentEvent } from "@minimal-agent/core/sdk/events"
import { BACKGROUND_EVENT_KINDS } from "@minimal-agent/core/sdk/events"

import { createFakeRuntime } from "./__fixtures__/fake-runtime.ts"
import { createSessionEncoder } from "./encoder.ts"
import { type ExtAdvert, NO_EXT } from "./ext.ts"

type Update = Record<string, unknown>

function setup(opts: { clientNotices?: boolean; ext?: ExtAdvert } = {}) {
  const sent: Update[] = []
  const enc = createSessionEncoder({
    send: (u) => sent.push(u),
    clientNotices: opts.clientNotices ?? false,
    runtime: createFakeRuntime({ model: "alpha" }),
    cwd: "/work",
    ext: opts.ext ?? NO_EXT,
  })
  const feed = (...events: AgentEvent[]): void => {
    for (const e of events) enc.encode(e)
  }
  return { sent, enc, feed }
}

/** One event per background kind, with every field of the final shape. */
const EVENTS: Record<string, AgentEvent> = {
  tool_call_promoted: {
    type: "tool_call_promoted",
    id: "c1",
    tool: "Bash",
    jobId: "j1",
    trigger: "user",
  },
  job_settled: {
    type: "job_settled",
    jobId: "j1",
    callId: "c1",
    tool: "Bash",
    title: "npm test",
    status: "failed",
    exitCode: 1,
    durationMs: 93_000,
  },
  job_pending: { type: "job_pending", jobIds: ["j1", "j2"] },
  job_delivered: {
    type: "job_delivered",
    items: [
      {
        jobId: "j1",
        callId: "c1",
        tool: "Bash",
        title: "npm test",
        status: "done",
        exitCode: 0,
        durationMs: 5,
        text: "ok",
        fitted: false,
      },
    ],
  },
  job_hold: { type: "job_hold", held: 2 },
  job_wait: { type: "job_wait", running: ["j1"], waitedMs: 60_000, ts: 1_700_000_000_000 },
}

describe("background job events (phase 1b)", () => {
  it("the table covers every background kind of core", () => {
    expect(Object.keys(EVENTS).sort()).toEqual([...BACKGROUND_EVENT_KINDS].sort())
  })

  it.each(Object.keys(EVENTS))("%s never throws and sends no session/update", (kind) => {
    for (const clientNotices of [false, true]) {
      const { sent, feed } = setup({ clientNotices, ext: { version: 1, features: ["usage"] } })
      expect(() => feed(EVENTS[kind] as AgentEvent)).not.toThrow()
      expect(sent).toEqual([])
    }
  })

  it("all six in a row, and in the idle order, send nothing", () => {
    const { sent, feed } = setup({ clientNotices: true })
    feed(...Object.values(EVENTS), ...Object.values(EVENTS).reverse())
    expect(sent).toEqual([])
  })

  it("accepts empty and odd payloads from a later core without throwing", () => {
    const { sent, feed } = setup({ clientNotices: true })
    const odd = [
      { type: "job_pending", jobIds: [] },
      { type: "job_delivered", items: [] },
      { type: "job_wait", running: [], waitedMs: 0, ts: 0 },
      { type: "job_hold", held: 0 },
    ] as AgentEvent[]
    expect(() => feed(...odd)).not.toThrow()
    expect(sent).toEqual([])
  })

  it("a promoted call sends one completed update, from the handle tool_result", () => {
    const { sent, feed } = setup()
    feed(
      {
        type: "tool_call",
        callId: "c1",
        toolName: "Bash",
        input: { command: "x" },
        inputSummary: "x",
      },
      { type: "status", phase: "running_tool", toolName: "Bash" },
      EVENTS.tool_call_promoted as AgentEvent,
      {
        type: "tool_result",
        id: "c1",
        name: "Bash",
        isError: false,
        outputSummary: "started as j1",
        annotations: [{ kind: "promoted", attrs: { jobId: "j1", trigger: "user" } }],
      },
    )
    expect(sent.map((u) => [u.sessionUpdate, u.toolCallId, u.status])).toEqual([
      ["tool_call", "c1", "pending"],
      ["tool_call_update", "c1", "in_progress"],
      ["tool_call_update", "c1", "completed"],
    ])
    // phase 1b: no content, no title change, no `_meta` (phase 3b adds them)
    const last = sent.at(-1) as Update
    expect(last).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "c1",
      status: "completed",
    })
  })

  it("a promote does not change the usage gauge, the counters or the stop reason", () => {
    const run = (withJobs: boolean) => {
      const { sent, enc, feed } = setup({ ext: { version: 1, features: ["usage"] } })
      feed({
        type: "turn_completed",
        turn: 1,
        stopReason: "tool_use",
        usage: { inputTokens: 10, outputTokens: 2 },
      })
      if (withJobs) feed(...Object.values(EVENTS))
      feed({
        type: "turn_completed",
        turn: 2,
        stopReason: "end_turn",
        usage: { inputTokens: 4, outputTokens: 1 },
      })
      if (withJobs) feed(...Object.values(EVENTS))
      return { sent, reply: enc.finishTurn("completed") }
    }
    expect(run(true)).toEqual(run(false))
    expect(run(true).reply).toMatchObject({ kind: "reply", result: { stopReason: "end_turn" } })
  })

  it("job events do not open or close a tool call in the encoder state", () => {
    const { sent, feed } = setup()
    feed(
      EVENTS.job_settled as AgentEvent,
      { type: "status", phase: "running_tool", toolName: "Bash" },
      { type: "tool_call", callId: "c9", toolName: "Bash", input: {}, inputSummary: "" },
      EVENTS.job_settled as AgentEvent,
      { type: "status", phase: "running_tool", toolName: "Bash" },
    )
    expect(sent.map((u) => [u.sessionUpdate, u.toolCallId, u.status])).toEqual([
      ["tool_call", "c9", "pending"],
      ["tool_call_update", "c9", "in_progress"],
    ])
  })
})
