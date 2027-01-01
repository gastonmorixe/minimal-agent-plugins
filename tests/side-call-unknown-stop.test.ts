/**
 * The first-party callers of `llm.request` with the stop reason `unknown` (the
 * server sent no finish reason): a good answer is used, a bad one is refused.
 *
 * @module tests/side-call-unknown-stop.test
 */

import { join } from "node:path"

import { expect, it } from "bun:test"

import type { LlmSideResult } from "../ma-memory-plugin/lib/host-types.ts"
import { SummarizeError, summarize } from "../ma-memory-plugin/lib/summarize.ts"
import { validateTitleResult } from "../ma-title-plugin/lib/sanitize.ts"

import { renderFor } from "./support/prompt-render.ts"
import { pluginSideband } from "./support/sideband.ts"

const sb = await pluginSideband()
const render = renderFor("ma-memory-plugin", join(import.meta.dirname, "..", "ma-memory-plugin"))
const INPUT = Array.from({ length: 20 }, (_, i) => `- [#abc${i}] body of the entry ${i}`).join("\n")
const SUMMARY = "## Cluster A\n- takeaway one. Sources: #abc1, #abc2\n".repeat(4)

const summary = (text: string) =>
  summarize(
    INPUT,
    { model: "m", scope: "project" },
    {
      render,
      requestFn: async (): Promise<LlmSideResult> => ({
        text,
        stopReason: "unknown",
        model: "m",
        provider: "p",
        usage: { inputTokens: 1, outputTokens: 1 },
        latencyMs: 1,
      }),
    },
  )

it("title: a valid title is used", () => {
  const json = { title: "Fix login bug" }
  expect(validateTitleResult({ stopReason: "unknown", json }, sb)).toEqual({
    ok: true,
    title: "Fix login bug",
  })
})

it("title: an answer that is not a title is refused", () => {
  const r = validateTitleResult({ stopReason: "unknown", json: undefined }, sb)
  expect(r).toEqual({ ok: false, reason: "not-string" })
})

it("memory: a summary that passes the checks is used", async () => {
  expect(JSON.stringify(await summary(SUMMARY))).toContain("takeaway one")
})

it("memory: a summary that is too short is refused", async () => {
  const error = await summary("x").catch((e: unknown) => e)
  expect(error).toBeInstanceOf(SummarizeError)
  expect((error as SummarizeError).kind).toBe("too-short")
})
