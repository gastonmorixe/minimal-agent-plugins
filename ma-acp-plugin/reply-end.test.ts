/**
 * What an ACP client gets for an incomplete reply and for an unknown stop
 * reason: one notice, and the reason in `_meta`.
 *
 * @module reply-end.test
 */

import { describe, expect, it } from "bun:test"

import type { AgentEvent } from "@minimal-agent/core/sdk/events"

import { createFakeRuntime } from "./__fixtures__/fake-runtime.ts"
import { createSessionEncoder } from "./encoder.ts"
import { NO_EXT } from "./ext.ts"

type Stop = Extract<AgentEvent, { type: "turn_completed" }>["stopReason"]
type Notice = Extract<AgentEvent, { type: "notice" }>["notice"]

/** Core sends the empty reply notice before `turn_completed`. */
function finish(outcome: "completed" | "truncated", stopReason: Stop, notice: Notice) {
  const sent: Record<string, unknown>[] = []
  const enc = createSessionEncoder({
    send: (u) => sent.push(u),
    clientNotices: true,
    runtime: createFakeRuntime({ model: "alpha" }),
    cwd: "/work",
    ext: NO_EXT,
  })
  if (notice.kind === "reply_empty") enc.encode({ type: "notice", notice })
  enc.encode({
    type: "turn_completed",
    turn: 1,
    stopReason,
    usage: { inputTokens: 1, outputTokens: 1 },
  })
  if (notice.kind !== "reply_empty") enc.encode({ type: "notice", notice })
  const reply = enc.finishTurn(outcome)
  if (reply.kind !== "reply") throw new Error(`no reply: ${JSON.stringify(reply)}`)
  const { stopReason: acp, _meta } = reply.result as Record<string, unknown>
  return { acp, _meta, notices: sent.filter((u) => u.sessionUpdate === "notice") }
}

describe("ACP: an incomplete reply", () => {
  for (const [reason, stop, acp] of [
    ["context_window_exceeded", "context_window_exceeded", "max_tokens"],
    ["pause_turn", "pause_turn", "end_turn"],
    ["response_incomplete", "error", "end_turn"],
  ] as const) {
    it(`${reason}: ${acp}, the reason in _meta, one notice`, () => {
      const notice = { kind: "reply_incomplete", severity: "warn", reason, detail: null } as const
      const r = finish("truncated", stop, notice)
      expect(r.acp).toBe(acp)
      expect(r._meta).toEqual({ "minimal-agent/reason": reason })
      expect(r.notices).toHaveLength(1)
      expect(r.notices[0]).toMatchObject({ severity: "warning", title: "Reply incomplete" })
    })
  }
})

it("shows an empty reply notice without changing the stop reason", () => {
  for (const afterTools of [true, false]) {
    const r = finish("completed", "end_turn", {
      kind: "reply_empty",
      severity: afterTools ? "info" : "warn",
      afterTools,
    })
    expect(r.acp).toBe("end_turn")
    expect(r.notices).toMatchObject([
      { title: "Empty reply", severity: afterTools ? "info" : "warning" },
    ])
  }
})

describe("ACP: an unknown stop reason", () => {
  for (const stopReason of ["error", null] as const) {
    it(`${String(stopReason)}: end_turn, one notice`, () => {
      const notice = { kind: "stop_reason_unknown", severity: "warn", stopReason } as const
      const r = finish("completed", stopReason, notice)
      expect(r.acp).toBe("end_turn")
      expect(r.notices).toHaveLength(1)
      expect(r.notices[0]).toMatchObject({ severity: "warning", title: "Unknown stop reason" })
    })
  }

  it("a reason that the types do not have does not fail the prompt", () => {
    const stopReason = "brand_new_reason"
    const notice = { kind: "stop_reason_unknown", severity: "warn", stopReason } as const
    const r = finish("completed", stopReason as Stop, notice)
    expect(r.acp).toBe("end_turn")
    expect(r.notices).toHaveLength(1)
  })
})
