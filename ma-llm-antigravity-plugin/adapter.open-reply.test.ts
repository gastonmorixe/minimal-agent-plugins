/**
 * Todo 005: the Gemini usage can come after the frame with `finishReason`, and
 * the socket can stay open or reset after it.
 *
 * @module llm/providers/antigravity/adapter.open-reply.test
 */

import { beforeEach, describe, expect, it } from "bun:test"

import { frame, runTurn, type Step } from "../tests/support/open-reply.ts"

import { antigravityAdapter, clearAntigravityAdapterState } from "./adapter.ts"
import { findAntigravityModel } from "./models.ts"

const MODEL = findAntigravityModel("gemini-4-neon-high")
if (!MODEL) throw new Error("test fixture: gemini-4-neon-high must be in the catalog")

beforeEach(() => clearAntigravityAdapterState())

const text = (t: string, finishReason?: string) =>
  frame({
    response: {
      responseId: "g",
      candidates: [{ content: { parts: [{ text: t }] }, finishReason }],
    },
  })
const USAGE = frame({
  response: { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } },
})

const turn = (...scripts: Step[][]) =>
  runTurn({
    adapter: antigravityAdapter,
    model: MODEL,
    scripts,
    auth: { kind: "oauth", token: "tok" },
    side: { loadCodeAssist: { cloudaicompanionProject: "p" } },
  })

describe("005: a complete antigravity reply", () => {
  it("keeps usageMetadata that comes 400 ms after STOP on a held socket", async () => {
    const r = await turn([text("hi", "STOP"), 400, USAGE])
    expect(r.error).toBeUndefined()
    expect(r.requests).toBe(1)
    expect(r.response).toMatchObject({ text: "hi", stopReason: "end_turn" })
    expect(r.response?.usage).toMatchObject({ input_tokens: 10, output_tokens: 5 })
    expect(r.tailMs).toBeLessThan(1500)
  }, 15_000)

  it("keeps the later frames when each frame has STOP", async () => {
    // The two gaps together are longer than one usage grace.
    const r = await turn([
      text("a", "STOP"),
      1200,
      text("b", "STOP"),
      1200,
      text("c", "STOP"),
      USAGE,
    ])
    expect(r.requests).toBe(1)
    expect(r.response).toMatchObject({ text: "abc", stopReason: "end_turn" })
    expect(r.response?.usage).toMatchObject({ input_tokens: 10, output_tokens: 5 })
  }, 15_000)

  it("does not stop at FINISH_REASON_UNSPECIFIED", async () => {
    const r = await turn([text("a", "FINISH_REASON_UNSPECIFIED"), 2300, text("b", "STOP"), USAGE])
    expect(r.requests).toBe(1)
    expect(r.response?.text).toBe("ab")
  }, 15_000)

  it("is sent once when the socket resets in the usage grace", async () => {
    const r = await turn([text("hi", "STOP"), 900, "RST"])
    expect(r.error).toBeUndefined()
    expect(r.requests).toBe(1)
    expect(r.response?.text).toBe("hi")
  }, 15_000)
})
