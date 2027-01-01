/**
 * The user's `SubagentStop` hook runs when a worker ends with a report.
 *
 * A report ends the run through `endRun` of `tool.didBatch`, so core sends no
 * `turn.willStop`. The real plugin loader, the real core loop and the real
 * sub-agents plugin run here, with a scripted model.
 */

import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs"
import { join, resolve } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { Hooks } from "@minimal-agent/core/host-kit/hooks"
import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
import type { HookHandlerContext } from "@minimal-agent/core/plugin-api/types/plugin"
import { buildTestCore } from "@minimal-agent/core/testing/test-core"

import subAgents from "../../ma-sub-agents-plugin/manifest.json"
import { makeSandbox, type Sandbox } from "../engine/test-support.ts"
import manifest from "../manifest.json"

import { resetEngine } from "./dispatch.ts"
import stopAfterEndRun from "./stop-after-end-run.ts"

const PLUGINS = resolve(import.meta.dir, "..", "..")

let sb: Sandbox
let log: string
let savedEnv: Record<string, string | undefined>
const savedCwd = process.cwd()

beforeEach(() => {
  sb = makeSandbox()
  log = join(sb.root, "stop.jsonl")
  savedEnv = { ...process.env }
  for (const k of Object.keys(process.env))
    if (k.startsWith("MINIMAL_AGENT_") || k === "MA_TRUST_HOOKS") delete process.env[k]
  process.env.HOME = sb.home
  process.env.MINIMAL_AGENT_HOME = sb.agentHome
  process.env.MINIMAL_AGENT_CONFIG = join(sb.agentHome, "config.jsonc")
  process.env.MINIMAL_AGENT_SUBAGENT_ID = "A1"
  process.env.MINIMAL_AGENT_SUBAGENT_RESULT_PATH = join(sb.root, "worker.result.json")
  resetEngine()
  process.chdir(sb.project)
})
afterEach(() => {
  process.chdir(savedCwd)
  resetEngine()
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]
  Object.assign(process.env, savedEnv)
  sb.cleanup()
})

/** Set one `Stop` and one `SubagentStop` hook. Each logs its stdin, then runs `then`. */
function stopHooks(then = "true"): void {
  const script = sb.script("stop.sh", `cat >> ${log}; echo >> ${log}; ${then}`)
  const entry = [{ hooks: [{ type: "command", command: script }] }]
  sb.write(
    join(sb.home, ".claude", "settings.json"),
    JSON.stringify({ hooks: { Stop: entry, SubagentStop: entry } }),
  )
}

/** The stdin of each hook run. */
function hookRuns(): Array<Record<string, unknown>> {
  if (!existsSync(log)) return []
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>)
}

/**
 * Run one worker turn. With `report`, the first response reports. Each later
 * one stops. With `halt`, one more `tool.didBatch` listener halts at priority 0.
 */
async function runWorker(report: boolean, halt = false) {
  const root = join(sb.root, "plugins")
  mkdirSync(root)
  for (const name of ["ma-hooks-plugin", "ma-prompt-template-plugin", "ma-sub-agents-plugin"]) {
    symlinkSync(join(PLUGINS, name), join(root, name))
  }
  const loader = await PluginLoader.load({
    roots: { embedded: [root], user: [], project: [] },
    logger: () => {},
  })
  let turnStops = 0
  loader.hooks().on("turn.willStop", () => void turnStops++, { caller: "agent" })
  if (halt) {
    const refuse = () => ({ halt: true, reason: "refused" })
    loader.hooks().on("tool.didBatch", refuse, { caller: "plugin", priority: 0 })
  }
  let requests = 0
  const core = await buildTestCore({
    auth: { type: "api-key", token: "test-token" },
    loader,
    sendFn: async function* () {
      requests++
      yield ""
      return report && requests === 1
        ? {
            blocks: [
              {
                type: "tool_use",
                id: "r1",
                name: "SubAgentsReportResult",
                input: { summary: "the result" },
              },
            ],
            text: "",
            stopReason: "tool_use",
          }
        : { blocks: [{ type: "text", text: "done" }], text: "done", stopReason: "end_turn" }
    },
  } as never)
  const started = Date.now()
  const run = core.run("do the task")
  let step = await run.next()
  while (!step.done) step = await run.next()
  return { requests, turnStops, outcome: step.value.outcome, ms: Date.now() - started }
}

describe("SubagentStop of a worker", () => {
  test("runs one time after a report, with no turn.willStop", async () => {
    stopHooks()
    const run = await runWorker(true)
    expect(existsSync(join(sb.root, "worker.result.json"))).toBe(true)
    expect(run).toMatchObject({ requests: 1, turnStops: 0, outcome: "completed" })
    expect(hookRuns()).toHaveLength(1)
    expect(hookRuns()[0]).toMatchObject({
      hook_event_name: "SubagentStop",
      agent_id: "A1",
      stop_hook_active: false,
    })
  })

  test("a refusal after a report does not continue the run", async () => {
    stopHooks(`echo '{"decision":"block","reason":"keep going"}'`)
    const run = await runWorker(true)
    expect(run).toMatchObject({ requests: 1, turnStops: 0, outcome: "completed" })
    expect(hookRuns()).toHaveLength(1)
  })

  test("a hook that fails does not remove endRun", async () => {
    stopHooks("exit 1")
    const run = await runWorker(true)
    expect(run).toMatchObject({ requests: 1, turnStops: 0, outcome: "completed" })
    expect(hookRuns()).toHaveLength(1)
  })

  test("a listener that throws does not remove endRun", async () => {
    // This context has no `abort` signal, so the listener rejects.
    const broken = {} as HookHandlerContext
    const payload = { results: [], round: 1, endRun: true }
    await expect(stopAfterEndRun(payload, broken)).rejects.toThrow()
    const hooks = new Hooks({ logger: () => {} })
    const listener = (p: typeof payload) => stopAfterEndRun(p, broken)
    hooks.on("tool.didBatch", listener, { caller: "plugin", priority: 0 })
    const r = await hooks.emitChain("tool.didBatch", payload)
    expect(r).toMatchObject({ halted: false, payload: { endRun: true } })
  })

  test("a halt of a later listener wins over endRun", async () => {
    stopHooks()
    const run = await runWorker(true, true)
    expect(run).toMatchObject({ requests: 1, turnStops: 0, outcome: "failed" })
    // The stop hooks ran before the halt. They do not run a second time.
    expect(hookRuns()).toHaveLength(1)
  })

  // The bus runs equal priorities in load order, and ma-hooks loads first.
  test("the real manifests: endRun is set before the stop hooks listen", () => {
    const priority = (hooks: ReadonlyArray<{ id: string; priority?: number }>, id: string) =>
      hooks.find((h) => h.id === id)?.priority ?? Number.NaN
    expect(priority(subAgents.headless.hooks, "end_after_report")).toBeGreaterThan(
      priority(manifest.headless.hooks, "hooks_stop_after_end_run"),
    )
  })

  test("a slow hook is stopped at the limit", async () => {
    stopHooks("sleep 20")
    const run = await runWorker(true)
    expect(run.outcome).toBe("completed")
    expect(hookRuns()).toHaveLength(1)
    expect(run.ms).toBeGreaterThan(2000)
    expect(run.ms).toBeLessThan(8000)
  }, 30_000)

  test("runs one time in a normal stop", async () => {
    stopHooks()
    const run = await runWorker(false)
    expect(run).toMatchObject({ requests: 1, turnStops: 1, outcome: "completed" })
    expect(hookRuns().map((h) => h.hook_event_name)).toEqual(["SubagentStop"])
  })
})
