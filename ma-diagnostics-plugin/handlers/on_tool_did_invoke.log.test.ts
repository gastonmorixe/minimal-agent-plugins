/**
 * The handler reports through the {@link PluginLogger} object that core gives
 * to each hook. Core runs the real path here: `registerHookSub`, the hook bus
 * and `createPluginLogger`.
 */
import { writeFileSync } from "node:fs"
import { join, relative } from "node:path"

import { afterAll, afterEach, describe, expect, it } from "bun:test"

import {
  createDiagnosticBus,
  type LogEvent,
} from "../../node_modules/@minimal-agent/core/src/bus/diagnostic-bus.ts"
import { Hooks } from "../../node_modules/@minimal-agent/core/src/plugins/hooks/hooks.ts"
import { registerHookSub } from "../../node_modules/@minimal-agent/core/src/plugins/loader/event-subs.ts"
import {
  alive,
  type FakeProject,
  type FakeServerOptions,
  fakeProject,
  waitFor,
} from "../__fixtures__/lsp-harness.ts"

import onToolDidInvoke, { getActivePersistentProvidersDetailed } from "./on_tool_did_invoke.ts"

const projects: FakeProject[] = []
function project(options: FakeServerOptions): FakeProject {
  const p = fakeProject(options)
  projects.push(p)
  return p
}
afterEach(() => {
  for (const p of projects.splice(0)) p.cleanup()
})

const CONFIG_ENV = "MINIMAL_AGENT_CONFIG_PATH"
const originalConfig = process.env[CONFIG_ENV]
afterAll(() => {
  if (originalConfig === undefined) delete process.env[CONFIG_ENV]
  else process.env[CONFIG_ENV] = originalConfig
})

/** The handler, registered in core as the loader does it, for one session. */
function hostHook(sessionId: string): { hooks: Hooks; events: LogEvent[] } {
  const bus = createDiagnosticBus()
  const events: LogEvent[] = []
  bus.on("*", (e) => events.push(e))
  const hooks = new Hooks({ logger: () => {} })
  registerHookSub(
    hooks,
    "/pkg",
    {
      definition: {
        id: "on_tool_did_invoke",
        channel: "tool.didInvoke",
        handler: { type: "module", path: "./handlers/on_tool_did_invoke.ts" },
      },
      entryAbsolute: "/pkg/handlers/on_tool_did_invoke.ts",
      invoke: (payload, ctx) =>
        onToolDidInvoke(payload as Parameters<typeof onToolDidInvoke>[0], ctx),
    },
    () => {},
    "diagnostics",
    { sessionId, pid: process.pid, model: "test", version: "0.0.0" },
    undefined,
    undefined,
    bus,
  )
  return { hooks, events }
}

function editPayload(p: FakeProject): Parameters<typeof onToolDidInvoke>[0] {
  return {
    tool: "Edit",
    input: { file_path: p.file },
    cwd: p.root,
    ok: true,
    filePath: p.file,
    findings: [],
    notes: [],
  }
}

describe("on_tool_did_invoke logging", () => {
  it("logs a handler error through the logger object and does not throw", async () => {
    const { hooks, events } = hostHook("a")
    const payload = {
      tool: "Edit",
      ok: true,
      get filePath(): string {
        throw new Error("boom")
      },
    }
    const result = await hooks.emitChain("tool.didInvoke", payload)
    expect(result.halted).toBe(false)
    expect(events.map((e) => [e.source, e.message])).toEqual([
      ["diagnostics.handler-error", "The diagnostics handler failed: boom"],
    ])
  })

  it("reports a memory stop between two tool calls, to each session, with no model note", async () => {
    const p = project({})
    const config = join(p.root, "config.json")
    const lspMemory = { limitMb: 150, checkIntervalMs: 1000 }
    writeFileSync(config, JSON.stringify({ plugins: { diagnostics: { lspMemory } } }))
    process.env[CONFIG_ENV] = config

    const a = hostHook("a")
    const b = hostHook("b")
    const payload = editPayload(p)
    await a.hooks.emitChain("tool.didInvoke", payload)
    // The hook returned, and the server is alive and small.
    expect(a.events).toEqual([])
    expect(p.pids().map(alive)).toEqual([true])
    // It grows between two tool calls, so only the timer can find it.
    p.configure({ allocMb: 200 })
    expect(await waitFor(() => a.events.length > 0, 20_000)).toBe(true)
    expect(await waitFor(() => !alive(p.pids()[0]), 1500)).toBe(true)
    expect(a.events[0]?.source).toBe("diagnostics.lsp-memory")
    expect(a.events[0]?.structuredData).toMatchObject({ server: "tsc", root: p.root, limitMb: 150 })

    // Session b learns it on its own next edit. No session gets it twice.
    expect(b.events).toEqual([])
    for (const { hooks } of [a, b, a, b]) await hooks.emitChain("tool.didInvoke", payload)
    expect(a.events).toHaveLength(1)
    expect(b.events.map((e) => e.message)).toEqual(a.events.map((e) => e.message))
    expect(p.pids()).toHaveLength(1)
    expect(payload.notes).toEqual([])
    expect(payload.findings).toEqual([])
  }, 40_000)
})

// Last: the handler reads its config one time, and the test above sets it.
describe("on_tool_did_invoke file path", () => {
  it("starts the server for a relative path, the same as for an absolute path", async () => {
    const p = project({})
    const { hooks, events } = hostHook("relative")
    const payload = editPayload(p)
    payload.filePath = relative(process.cwd(), p.file)
    payload.input = { file_path: payload.filePath }
    await hooks.emitChain("tool.didInvoke", payload)
    expect(p.pids().map(alive)).toEqual([true])
    expect(getActivePersistentProvidersDetailed()).toContainEqual({ id: "tsc", root: p.root })
    // The absolute path uses the same server.
    await hooks.emitChain("tool.didInvoke", editPayload(p))
    expect(p.pids()).toHaveLength(1)
    expect(events).toEqual([])
  })
})
