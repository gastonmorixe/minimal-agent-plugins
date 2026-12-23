/** Event hooks through the real handlers: config changes, session end, and the mode. */

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "bun:test"

import type {
  CommandContext,
  HookEvents,
  HookHandlerContext,
} from "@minimal-agent/core/plugin-api/types/plugin"

import { makeSandbox, nativeConfig, type Sandbox } from "../engine/test-support.ts"

import dispatch, { asyncQueue, engineFor, events, resetEngine } from "./dispatch.ts"
import hooksCommand from "./hooks-command.ts"

const ENV_KEYS = ["HOME", "MINIMAL_AGENT_HOME", "MINIMAL_AGENT_CONFIG", "MA_TRUST_HOOKS"]
const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
const channel = "event.title.saved"

let sb: Sandbox
let warnings: string[]

beforeEach(() => {
  sb = makeSandbox()
  warnings = []
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.HOME = sb.home
  resetEngine()
})

afterEach(() => {
  resetEngine()
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  sb.cleanup()
})

/** One session: a fake event port, and the contexts that core gives to handlers. */
function session(sessionId: string) {
  const listeners = new Map<string, (payload: unknown) => Promise<void>>()
  const hookEvents: HookEvents = {
    on(name, fn) {
      listeners.set(name, fn)
      return () => {
        if (listeners.get(name) === fn) listeners.delete(name)
      }
    },
    isPrivate: () => false,
  }
  const noop = () => {}
  const log = {
    emergency: noop,
    alert: noop,
    critical: noop,
    error: noop,
    warn: (_source: string, msg: string) => void warnings.push(msg),
    notice: noop,
    info: noop,
    debug: noop,
  }
  const base = {
    agent: { sessionId, pid: 1, model: "m", version: "0" },
    hookEvents,
    cwd: sb.project,
    env: {},
    abort: new AbortController().signal,
    emit: noop,
    log,
  }
  const hook = (name: string): HookHandlerContext => ({
    ...base,
    channel: name,
    packageDir: "/pkg",
    priority: 50,
    countdown: async () => "elapsed",
  })
  const command: CommandContext = { ...base, name: "hooks", argv: "list", rawLine: "/hooks list" }
  return { listeners, hook, command, emit: async (p: unknown) => listeners.get("title.saved")?.(p) }
}

function writeHooks(text: string): void {
  sb.write(join(sb.agentHome, "hooks.json"), text)
}

function writeConfig(hooks: Record<string, unknown>): void {
  sb.write(join(sb.agentHome, "config.jsonc"), JSON.stringify({ plugins: { hooks } }))
}

/** A hook command that appends its stdin to a file, one line per run. */
function recorder(): string {
  return sb.script("record", `printf '%s\\n' "$(cat)" >> "$HOME/calls"`)
}

/** The recorded stdin objects. */
function calls(): Array<Record<string, unknown>> {
  const path = join(sb.home, "calls")
  if (!existsSync(path)) return []
  const lines = readFileSync(path, "utf8").trim().split("\n")
  return lines.map((l) => JSON.parse(l) as Record<string, unknown>)
}

test("an event that first sees a config change still runs, once, in every session", async () => {
  writeHooks(nativeConfig(channel, [recorder()]))
  const a = session("A")
  const b = session("B")
  for (const s of [a, b]) await dispatch({ text: "x" }, s.hook("turn.willStart"))
  const before = engineFor(sb.project)
  writeConfig({ maxAsync: 3 })
  await a.emit({ n: 1 })
  await b.emit({ n: 1 })
  await asyncQueue()?.idle()
  expect(engineFor(sb.project)).not.toBe(before)
  // Two sessions run at the same time, so either one can write first.
  const sids = calls().map((c) => c.sid)
  expect(sids.sort()).toEqual(["A", "B"])
  expect([a.listeners.size, b.listeners.size]).toEqual([1, 1])
  await a.emit({ n: 2 })
  await asyncQueue()?.idle()
  expect(calls()).toHaveLength(3)
})

test("the engine that an event rebuilds keeps the log", async () => {
  writeHooks(nativeConfig(channel, ["echo broken >&2; exit 7"]))
  const s = session("A")
  await dispatch({ text: "x" }, s.hook("turn.willStart"))
  writeConfig({ maxAsync: 3 })
  await s.emit({})
  await asyncQueue()?.idle()
  expect(warnings.filter((w) => w.endsWith("exit 7: broken"))).toHaveLength(1)
})

test("an event that first sees enabled=false runs nothing and unsubscribes", async () => {
  writeHooks(nativeConfig(channel, [recorder()]))
  const s = session("A")
  await dispatch({ text: "x" }, s.hook("turn.willStart"))
  writeConfig({ enabled: false })
  await s.emit({})
  await asyncQueue()?.idle()
  expect(calls()).toEqual([])
  expect(s.listeners.size).toBe(0)
  expect(events.size).toBe(0)
})

test("a config change does not run a hook that lost its trust", async () => {
  const path = join(sb.project, ".minimal-agent", "hooks.json")
  sb.write(path, nativeConfig(channel, [recorder()]))
  const eng = engineFor(sb.project)
  eng.trust.trustHooks(eng.projectRoot, eng.all)
  const s = session("A")
  await dispatch({ text: "x" }, s.hook("turn.willStart"))
  expect(s.listeners.size).toBe(1)
  sb.write(path, nativeConfig(channel, [`${recorder()} changed`]))
  writeConfig({ maxAsync: 3 })
  await s.emit({})
  await asyncQueue()?.idle()
  expect(calls()).toEqual([])
  expect(s.listeners.size).toBe(0)
})

test("/hooks gives a log to the engine that it builds", () => {
  writeHooks("{ not json")
  hooksCommand(session("A").command)
  expect(warnings.join("\n")).toContain("[hooks] native:user:")
})

test("mode is the last agent mode of the session", async () => {
  writeHooks(nativeConfig(channel, [recorder()]))
  const s = session("A")
  const other = session("B")
  await dispatch({ text: "x", agentMode: "ask" }, s.hook("turn.willStart"))
  await dispatch({ text: "x" }, other.hook("turn.willStart"))
  await s.emit({})
  await other.emit({})
  await dispatch({ results: [] }, s.hook("tool.didBatch"))
  await s.emit({})
  // A turn with no agentMode is a turn in the default mode.
  await dispatch({ text: "x" }, s.hook("turn.willStart"))
  await s.emit({})
  await asyncQueue()?.idle()
  const modes = (sid: string) => calls().flatMap((c) => (c.sid === sid ? [c.mode] : []))
  expect(modes("A")).toEqual(["ask", "ask", "default"])
  expect(modes("B")).toEqual(["default"])
})

test("agent.willStop unsubscribes, and aborts the runs of both session ids", async () => {
  writeHooks(nativeConfig(channel, [recorder()]))
  const s = session("context-sid")
  const other = session("other")
  for (const x of [s, other]) await dispatch({ text: "x" }, x.hook("turn.willStart"))
  const signals = new Map<string, AbortSignal>()
  const gate = Promise.withResolvers<void>()
  for (const key of ["context-sid", "payload-sid", "other"]) {
    asyncQueue()?.push(async (signal) => {
      signals.set(key, signal)
      await gate.promise
      return []
    }, key)
  }
  const stale = s.listeners.get("title.saved")
  await dispatch({ sid: "payload-sid" }, s.hook("agent.willStop"))
  expect([...signals].map(([key, signal]) => [key, signal.aborted])).toEqual([
    ["context-sid", true],
    ["payload-sid", true],
    ["other", false],
  ])
  expect([s.listeners.size, other.listeners.size]).toEqual([0, 1])
  await stale?.({})
  gate.resolve()
  await asyncQueue()?.idle()
  expect(calls()).toEqual([])
})
