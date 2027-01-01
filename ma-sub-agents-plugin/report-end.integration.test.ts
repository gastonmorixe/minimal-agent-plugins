/**
 * After a recorded result, a worker does no more work (review C1).
 *
 * The real plugin loader, the real core loop and the real `Write` tool run
 * with a scripted model. The process of a finished worker can live for 30 s to
 * save a login, so the end of its work must not depend on a kill.
 *
 * @module sub-agents/report-end.integration.test
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
import { buildTestCore } from "@minimal-agent/core/testing/test-core"

import { ENV_RESULT_PATH, REPORT_RESULT_TOOL } from "./lib/spawn.ts"

interface Call {
  readonly name: string
  readonly input: Record<string, unknown>
}

let home: string
let resultPath: string
let savedEnv: Record<string, string | undefined>

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "subagents-report-end-"))
  resultPath = join(home, "worker.result.json")
  savedEnv = { ...process.env }
  for (const k of Object.keys(process.env))
    if (k.startsWith("MINIMAL_AGENT_")) delete process.env[k]
  process.env.MINIMAL_AGENT_HOME = home
  process.env.MINIMAL_AGENT_CONFIG = join(home, "config.jsonc")
  process.env[ENV_RESULT_PATH] = resultPath
})
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]
  Object.assign(process.env, savedEnv)
  rmSync(home, { recursive: true, force: true })
})

const report = (input: Record<string, unknown> = { summary: "the result" }): Call => ({
  name: REPORT_RESULT_TOOL,
  input,
})
const write = (name: string): Call => ({
  name: "Write",
  input: { file_path: join(home, name), content: "work" },
})
const wrote = (name: string): boolean => existsSync(join(home, name))

/** Run one worker turn. `rounds[i]` holds the tool calls of model response i. Then the model stops. */
async function runWorker(rounds: readonly (readonly Call[])[]) {
  const root = join(home, "plugins")
  mkdirSync(root)
  for (const name of ["ma-prompt-template-plugin", "ma-sub-agents-plugin"]) {
    symlinkSync(join(import.meta.dir, "..", name), join(root, name))
  }
  const loader = await PluginLoader.load({
    roots: { embedded: [root], user: [], project: [] },
    logger: () => {},
  })
  let requests = 0
  const results: { id: string; isError: boolean; text: string }[] = []
  const core = await buildTestCore({
    auth: { type: "api-key", token: "test-token" },
    loader,
    eventSink: {
      emit: (e: { type: string; id?: string; isError?: boolean; outputSummary?: string }) => {
        if (e.type !== "tool_result") return
        results.push({
          id: e.id ?? "",
          isError: e.isError === true,
          text: e.outputSummary ?? "",
        })
      },
    },
    sendFn: async function* () {
      const calls = rounds[requests++] ?? []
      yield ""
      return {
        blocks: calls.map((c, i) => ({ type: "tool_use", id: `r${requests}-${i}`, ...c })),
        text: "",
        stopReason: calls.length > 0 ? "tool_use" : "end_turn",
      }
    },
  } as never)
  const run = core.run("do the task")
  let step = await run.next()
  while (!step.done) step = await run.next()
  return { requests, results, outcome: step.value.outcome }
}

describe("a worker that reported its result", () => {
  it("makes no model request and runs no tool after the report", async () => {
    const run = await runWorker([[report()], [write("late.txt")]])
    expect(JSON.parse(readFileSync(resultPath, "utf-8")).short).toBe("the result")
    expect(wrote("late.txt")).toBe(false)
    expect(run.requests).toBe(1)
    // Not `failed`: the worker did its work.
    expect(run.outcome).toBe("completed")
  })

  it("in one batch, a call before the report runs and a call after it does not start", async () => {
    const run = await runWorker([
      [write("before.txt"), report(), write("after.txt"), report({ summary: "a second result" })],
      [write("late.txt")],
    ])
    expect(wrote("before.txt")).toBe(true)
    expect(wrote("after.txt")).toBe(false)
    expect(wrote("late.txt")).toBe(false)
    expect(JSON.parse(readFileSync(resultPath, "utf-8")).short).toBe("the result")
    expect(run.results.map((r) => r.isError)).toEqual([false, false, true, true])
    expect(run.results[2]?.text).toContain("result is already recorded")
    expect(run.requests).toBe(1)
    expect(run.outcome).toBe("completed")
  })

  it("a report that failed does not stop the worker", async () => {
    const run = await runWorker([
      [report({}), write("same-batch.txt")],
      [write("next-round.txt")],
      [report()],
      [write("late.txt")],
    ])
    expect(run.results[0]?.isError).toBe(true)
    expect(wrote("same-batch.txt")).toBe(true)
    expect(wrote("next-round.txt")).toBe(true)
    expect(existsSync(resultPath)).toBe(true)
    expect(wrote("late.txt")).toBe(false)
    expect(run.requests).toBe(3)
  })
})
