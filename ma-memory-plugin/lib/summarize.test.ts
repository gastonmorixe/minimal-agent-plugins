/**
 * Tests for {@link summarize}.
 *
 * All tests inject `requestFn` (the `llm:complete` capability the job
 * wires from `ctx.host.llm.request`) to avoid hitting the real host / API.
 */

import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import { renderFor } from "../../tests/support/prompt-render.ts"

import type { LlmSideRequest, LlmSideResult } from "./host-types.ts"
import {
  buildSystemPrompt,
  DEFAULT_TIMEOUT_MS,
  MAX_OUTPUT_RATIO,
  MIN_OUTPUT_RATIO,
  type RenderFn,
  type RequestFn,
  SUMMARY_MAX_TOKENS,
  SummarizeError,
  summarize,
} from "./summarize.ts"

/** Renderer from the real prompts.template provider, bound to this plugin dir. */
const render: RenderFn = renderFor("ma-memory-plugin", join(import.meta.dirname, ".."))

function sideResult(text: string, over: Partial<LlmSideResult> = {}): LlmSideResult {
  return {
    text,
    stopReason: "end_turn",
    model: "claude-haiku-test",
    provider: "anthropic",
    usage: { inputTokens: 100, outputTokens: 50 },
    latencyMs: 5,
    ...over,
  }
}

/** Capture the args passed to the injected `requestFn`. */
function captureArgs(response: string): { requestFn: RequestFn; calls: LlmSideRequest[] } {
  const calls: LlmSideRequest[] = []
  const requestFn: RequestFn = async (req) => {
    calls.push(req)
    return sideResult(response)
  }
  return { requestFn, calls }
}

// An input of about 600 chars of bullet content.
const INPUT_600 = "- ".concat(
  Array.from({ length: 20 }, (_, i) => `[#abc${i}] [2026-05-14T00:00:00-04:00] body ${i}`).join(
    "\n- ",
  ),
)

const LONG_ENOUGH_RESPONSE =
  "## Cluster A\n- takeaway one. Sources: #abc1, #abc2\n- takeaway two. Sources: #abc3\n## Cluster B\n- takeaway three. Sources: #abc4, #abc5, #abc6\n"

describe("summarize: a cut reply", () => {
  const run = (over: Partial<LlmSideResult>) =>
    summarize(
      INPUT_600,
      { model: "m", scope: "project" },
      {
        render,
        requestFn: async () =>
          sideResult("", { stopReason: "error", reason: "transport", ...over }),
      },
    ).catch((e: unknown) => e)

  it("the text before the cut is the output", async () => {
    expect(await run({ partialText: LONG_ENOUGH_RESPONSE })).toEqual({
      text: LONG_ENOUGH_RESPONSE.trim(),
      provider: "anthropic",
      model: "claude-haiku-test",
    })
  })

  it("the length checks apply to it", async () => {
    expect(await run({ partialText: "x" })).toMatchObject({ kind: "too-short", sent: true })
    const long = "y".repeat(INPUT_600.length + 1)
    expect(await run({ partialText: long })).toMatchObject({ kind: "too-long", sent: true })
  })

  it("an older core gives no such text: a failed paid call", async () => {
    expect(await run({})).toMatchObject({ kind: "send-failed", sent: true })
  })
})

describe("summarize: happy path", () => {
  it("sends the memoryMd as the user text", async () => {
    const { requestFn, calls } = captureArgs(LONG_ENOUGH_RESPONSE)
    await summarize(
      INPUT_600,
      { model: "claude-haiku-test", scope: "project" },
      { requestFn, render },
    )
    expect(calls.length).toBe(1)
    expect(calls[0].userText).toBe(INPUT_600)
  })

  it("uses the summarizer system prompt for the scope", async () => {
    const { requestFn, calls } = captureArgs(LONG_ENOUGH_RESPONSE)
    await summarize(
      INPUT_600,
      { model: "claude-haiku-test", scope: "project" },
      { requestFn, render },
    )
    expect(calls[0].system).toBe(buildSystemPrompt("project", render))
  })

  it("passes model, purpose, tokens, timeout and thinking off", async () => {
    const { requestFn, calls } = captureArgs(LONG_ENOUGH_RESPONSE)
    await summarize(
      INPUT_600,
      { model: "claude-custom", scope: "project", thinking: "off" },
      { requestFn, render },
    )
    expect(calls[0].model).toBe("claude-custom")
    expect(calls[0].purpose).toBe("summary")
    expect(calls[0].maxTokens).toBe(SUMMARY_MAX_TOKENS)
    expect(calls[0].maxTokens).toBe(8192)
    expect(calls[0].timeoutMs).toBe(DEFAULT_TIMEOUT_MS)
    // Core clamps each side call to 30000 ms (MAX_SIDE_TIMEOUT_MS).
    expect(calls[0].timeoutMs).toBe(30_000)
    expect(calls[0].thinking).toBe("off")
  })

  it("leaves thinking unset when the caller gives none (utility model without thinkingOff)", async () => {
    const { requestFn, calls } = captureArgs(LONG_ENOUGH_RESPONSE)
    await summarize(INPUT_600, { model: "m", scope: "project" }, { requestFn, render })
    expect("thinking" in calls[0]).toBe(false)
  })

  it("forwards ceilings and abortSignal when given", async () => {
    const { requestFn, calls } = captureArgs(LONG_ENOUGH_RESPONSE)
    const ac = new AbortController()
    await summarize(
      INPUT_600,
      {
        model: "m",
        scope: "project",
        maxUsdPerMTokIn: 0.5,
        maxUsdPerMTokOut: 2,
        abortSignal: ac.signal,
      },
      { requestFn, render },
    )
    expect(calls[0].maxUsdPerMTokIn).toBe(0.5)
    expect(calls[0].maxUsdPerMTokOut).toBe(2)
    expect(calls[0].abortSignal).toBe(ac.signal)
    expect("allowOtherProvider" in calls[0]).toBe(false)
  })

  it("forwards allowOtherProvider when set", async () => {
    const { requestFn, calls } = captureArgs(LONG_ENOUGH_RESPONSE)
    await summarize(
      INPUT_600,
      { model: "m", scope: "project", allowOtherProvider: true },
      { requestFn, render },
    )
    expect(calls[0].allowOtherProvider).toBe(true)
  })

  it("returns the trimmed LLM output", async () => {
    const body =
      "## Cluster A\n- takeaway. Sources: #a, #b\n## Cluster B\n- another. Sources: #c, #d\n## Cluster C\n- third. Sources: #e, #f, #g"
    const response = "  \n" + body + "\n  \n"
    const { requestFn } = captureArgs(response)
    const out = await summarize(
      INPUT_600,
      { model: "claude-haiku-test", scope: "project" },
      { requestFn, render },
    )
    expect(out).toEqual({ text: body, provider: "anthropic", model: "claude-haiku-test" })
  })

  it("returns the provider and model of the side call result", async () => {
    const requestFn: RequestFn = async () =>
      sideResult(LONG_ENOUGH_RESPONSE, { provider: "acme", model: "tiny-1@2026" })
    const out = await summarize(
      INPUT_600,
      { model: "tiny-1", scope: "project" },
      { requestFn, render },
    )
    expect(out.provider).toBe("acme")
    expect(out.model).toBe("tiny-1@2026")
  })
})

describe("summarize: failure modes", () => {
  it("throws SummarizeError kind=send-failed when no requestFn is granted", async () => {
    let thrown: unknown
    try {
      await summarize(INPUT_600, { model: "claude-haiku-test", scope: "project" }, { render })
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(SummarizeError)
    expect((thrown as SummarizeError).kind).toBe("send-failed")
  })

  it("throws SummarizeError kind=no-model when no model is resolved", async () => {
    const { requestFn, calls } = captureArgs(LONG_ENOUGH_RESPONSE)
    let thrown: unknown
    try {
      await summarize(INPUT_600, { model: "", scope: "project" }, { requestFn, render })
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(SummarizeError)
    expect((thrown as SummarizeError).kind).toBe("no-model")
    expect(calls.length).toBe(0)
  })

  it("throws SummarizeError kind=over-ceiling when the side call refuses on price", async () => {
    let thrown: unknown
    try {
      await summarize(
        INPUT_600,
        { model: "m", scope: "project" },
        {
          render,
          requestFn: async () => sideResult("", { stopReason: "error", reason: "over-ceiling" }),
        },
      )
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(SummarizeError)
    expect((thrown as SummarizeError).kind).toBe("over-ceiling")
  })

  it("throws SummarizeError kind=send-failed when requestFn throws", async () => {
    let thrown: unknown
    try {
      await summarize(
        INPUT_600,
        { model: "claude-haiku-test", scope: "project" },
        {
          render,
          requestFn: async () => {
            throw new Error("network down")
          },
        },
      )
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(SummarizeError)
    expect((thrown as SummarizeError).kind).toBe("send-failed")
  })

  it("throws SummarizeError kind=send-failed on a non-success stopReason", async () => {
    let thrown: unknown
    try {
      await summarize(
        INPUT_600,
        { model: "claude-haiku-test", scope: "project" },
        {
          render,
          requestFn: async () => sideResult("", { stopReason: "aborted", reason: "aborted" }),
        },
      )
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(SummarizeError)
    expect((thrown as SummarizeError).kind).toBe("send-failed")
  })

  it("throws SummarizeError kind=timeout when core stops the call on its clamp", async () => {
    let thrown: unknown
    try {
      await summarize(
        INPUT_600,
        { model: "claude-haiku-test", scope: "project", timeoutMs: 50 },
        {
          render,
          requestFn: async () => sideResult("", { stopReason: "timeout", reason: "timeout" }),
        },
      )
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(SummarizeError)
    expect((thrown as SummarizeError).kind).toBe("timeout")
  })

  it("throws SummarizeError kind=empty-output for whitespace-only response", async () => {
    let thrown: unknown
    try {
      await summarize(
        INPUT_600,
        { model: "claude-haiku-test", scope: "project" },
        { render, requestFn: async () => sideResult("    \n\n   ") },
      )
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(SummarizeError)
    expect((thrown as SummarizeError).kind).toBe("empty-output")
  })

  it("throws SummarizeError kind=too-short when output < MIN_OUTPUT_RATIO of input", async () => {
    const inputLen = INPUT_600.length
    const tooShort = "x".repeat(Math.floor(inputLen * MIN_OUTPUT_RATIO) - 1)
    let thrown: unknown
    try {
      await summarize(
        INPUT_600,
        { model: "claude-haiku-test", scope: "project" },
        { render, requestFn: async () => sideResult(tooShort) },
      )
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(SummarizeError)
    expect((thrown as SummarizeError).kind).toBe("too-short")
  })

  it("throws SummarizeError kind=too-long when output > input length", async () => {
    const tooLong = INPUT_600 + "x".repeat(10)
    let thrown: unknown
    try {
      await summarize(
        INPUT_600,
        { model: "claude-haiku-test", scope: "project" },
        { render, requestFn: async () => sideResult(tooLong) },
      )
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(SummarizeError)
    expect((thrown as SummarizeError).kind).toBe("too-long")
  })

  it("accepts output up to MAX_OUTPUT_RATIO of input", async () => {
    const atLimit = "y".repeat(Math.floor(INPUT_600.length * MAX_OUTPUT_RATIO))
    const { requestFn } = captureArgs(atLimit)
    const out = await summarize(
      INPUT_600,
      { model: "claude-haiku-test", scope: "project" },
      { requestFn, render },
    )
    expect(out.text).toBe(atLimit)
  })
})
