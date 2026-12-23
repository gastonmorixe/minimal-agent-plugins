import { readFileSync } from "node:fs"

import { afterEach, beforeEach, expect, test } from "bun:test"

import { listLines, runHooksCommand } from "../handlers/hooks-command.ts"

import { MAX_WAITING_OBSERVATIONS } from "./async-queue.ts"
import { HooksEngine } from "./engine.ts"
import { EventHooks, MAX_EVENT_SESSIONS } from "./event-hooks.ts"
import { buildHooksStartupRow } from "./startup-row.ts"
import { makeSandbox, nativeConfig, type Sandbox } from "./test-support.ts"

let sb: Sandbox
const channel = "event.title.saved"
const user = "home/.minimal-agent/hooks.json"
const project = "project/.minimal-agent/hooks.json"

beforeEach(() => {
  sb = makeSandbox()
})

afterEach(() => sb.cleanup())

function context(sessionId = "sid") {
  const listeners = new Map<string, (payload: unknown) => Promise<void>>()
  const names: string[] = []
  return {
    agent: { sessionId },
    names,
    listeners,
    hookEvents: {
      on(name: string, fn: (payload: unknown) => Promise<void>) {
        names.push(name)
        listeners.set(name, fn)
        return () => listeners.delete(name)
      },
      isPrivate: (name: string) => name === "secret",
    },
  }
}

function setup() {
  const log: string[] = []
  const eng = new HooksEngine({ cwd: sb.project, env: sb.env, log: (msg) => log.push(msg) })
  const events = new EventHooks(() => eng)
  return { eng, events, log }
}

test("only trusted exact public names subscribe, once per agent", async () => {
  const hooks = Object.fromEntries(
    [channel, "event.*", "event.title.*", "event.", "event.secret", "tool.willInvoke"].map((k) => [
      k,
      [{ hooks: [{ type: "command", command: "true" }] }],
    ]),
  )
  sb.write(user, JSON.stringify({ hooks }))
  const { eng, events, log } = setup()
  const a = context()
  const b = context("second")
  events.sync(a, eng)
  events.sync(a, eng)
  events.sync(b, eng)
  expect(a.names).toEqual(["title.saved"])
  expect(b.names).toEqual(a.names)
  expect(log.join(" ")).toContain("event.secret: private event")
  expect(eng.all.filter((h) => h.support === "unsupported-event")).toHaveLength(3)
  const stale = a.listeners.get("title.saved")
  events.sync(a, eng, true)
  expect(a.listeners.size).toBe(0)
  expect(b.listeners.size).toBe(1)
  await stale?.({})
  expect(eng.runs).toHaveLength(0)
  events.clear()
  expect(b.listeners.size).toBe(0)
})

test("trust, disable and changed content control the full event key", async () => {
  sb.write(project, nativeConfig(channel, ["true"]))
  const { eng, events } = setup()
  const ctx = context()
  events.sync(ctx, eng)
  expect(ctx.names).toEqual([])
  const key = eng.all[0]?.trustKey ?? ""
  expect(key).toContain(":event.title.saved:")
  expect(listLines(eng).join(" ")).toContain(key)
  for (const action of ["trust", "disable", "enable", "untrust", "trust"]) {
    runHooksCommand(eng, `${action} ${key}`)
    events.sync(ctx, eng)
    expect(ctx.listeners.size).toBe(action === "trust" || action === "enable" ? 1 : 0)
  }
  sb.write(project, nativeConfig(channel, ["echo changed"]))
  await ctx.listeners.get("title.saved")?.({})
  await eng.asyncQueue.idle()
  expect(ctx.listeners.size).toBe(0)
  expect(eng.runs).toHaveLength(0)
})

test("HTTP and command share trusted identity, not event data, and ignore outputs", async () => {
  let body: unknown
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      body = await req.json()
      return Response.json({ decision: "deny", context: "bad" })
    },
  })
  try {
    const script = sb.script(
      "observe",
      'cat > input\nprintf "%s" "$MA_CHANNEL" > channel\necho \'{"context":"bad","continue":false}\'',
    )
    sb.write(
      user,
      nativeConfig(channel, [
        { type: "command", command: "exit 2", failClosed: true },
        { type: "command", command: script, async: true },
        { type: "http", url: server.url.href },
      ]),
    )
    const { eng, events } = setup()
    const ctx = context()
    events.sync({ ...ctx, run: { subagent: { id: "child", leadSid: "lead" } } }, eng)
    const payload = { sid: "other", cwd: "/", agentId: "spoof", title: "new" }
    await ctx.listeners.get("title.saved")?.(payload)
    await eng.asyncQueue.idle()
    expect(readFileSync(`${sb.project}/channel`, "utf8")).toBe(channel)
    expect(body).toEqual(JSON.parse(readFileSync(`${sb.project}/input`, "utf8")))
    expect(body).toMatchObject({
      source: "event",
      event: "title.saved",
      channel,
      payload,
      sid: "sid",
      cwd: sb.project,
      agentId: "child",
      leadSid: "lead",
    })
    expect(eng.runs.map((r) => r.decision)).toEqual(["none", "none", "none"])
    expect(eng.asyncQueue.drain("sid")).toEqual([])
  } finally {
    await server.stop(true)
  }
})

test("one hook runs its observations in order: a slow old title never wins", async () => {
  // The first run is slow, the second is fast. Both write the same file.
  const script = sb.script(
    "title",
    'in=$(cat)\ncase "$in" in *\'"title":"old"\'*) sleep 0.4; echo old > title;; *) echo new > title;; esac',
  )
  sb.write(user, nativeConfig(channel, [script]))
  const { eng, events } = setup()
  const ctx = context()
  events.sync(ctx, eng)
  const emit = ctx.listeners.get("title.saved")
  void emit?.({ title: "old" })
  void emit?.({ title: "new" })
  await eng.asyncQueue.idle()
  expect(eng.runs).toHaveLength(2)
  expect(readFileSync(`${sb.project}/title`, "utf8").trim()).toBe("new")
})

test("an event about another session is delivered, and stdin sid stays the own session", async () => {
  // A worker's subagent.didExit carries the worker sid. The lead must get it.
  const script = sb.script("exit", "cat > input")
  sb.write(user, nativeConfig("event.subagent.didExit", [script]))
  const { eng, events } = setup()
  const ctx = context("lead")
  events.sync(ctx, eng)
  await ctx.listeners.get("subagent.didExit")?.({ sid: "worker" })
  await eng.asyncQueue.idle()
  const input: unknown = JSON.parse(readFileSync(`${sb.project}/input`, "utf8"))
  expect(input).toMatchObject({ sid: "lead", payload: { sid: "worker" } })
})

test("a slow hook does not delay another hook or another session", async () => {
  sb.write(user, nativeConfig(channel, ["slow", "fast"]))
  const { eng, events } = setup()
  const gate = Promise.withResolvers<void>()
  const seen: string[] = []
  eng.runOne = async (hook, _channel, payload, inv) => {
    const command = hook.handler.type === "command" ? hook.handler.command : ""
    if (command === "slow") await gate.promise
    seen.push(`${inv.sid}:${command}:${String(payload)}`)
    return { decision: "none", context: [] }
  }
  const a = context("a")
  const b = context("b")
  for (const ctx of [a, b]) events.sync(ctx, eng)
  for (const n of [1, 2]) for (const ctx of [a, b]) await ctx.listeners.get("title.saved")?.(n)
  await Bun.sleep(5)
  expect(seen.toSorted()).toEqual(["a:fast:1", "a:fast:2", "b:fast:1", "b:fast:2"])
  gate.resolve()
  await eng.asyncQueue.idle()
  expect(seen.filter((s) => s.startsWith("a:slow"))).toEqual(["a:slow:1", "a:slow:2"])
})

test("a burst drops the oldest waiting observations, keeps the newest, and logs once", async () => {
  sb.write(user, nativeConfig(channel, ["true"]))
  const { eng, events, log } = setup()
  const ctx = context()
  const calls: unknown[] = []
  const gate = Promise.withResolvers<void>()
  eng.runOne = async (_hook, _channel, payload) => {
    calls.push(payload)
    await gate.promise
    throw new Error("observation failed")
  }
  events.sync(ctx, eng)
  for (let i = 0; i < 100; i++) await ctx.listeners.get("title.saved")?.(i)
  expect(calls).toEqual([0])
  gate.resolve()
  await eng.asyncQueue.idle()
  const newest = Array.from({ length: MAX_WAITING_OBSERVATIONS }, (_, i) => 68 + i)
  expect(calls).toEqual([0, ...newest])
  expect(log.filter((l) => l.includes("dropped"))).toHaveLength(1)
})

test("an abort drops waiting observations, and the next one still runs", async () => {
  sb.write(user, nativeConfig(channel, ["true"]))
  const { eng, events } = setup()
  const ctx = context()
  const calls: unknown[] = []
  const gate = Promise.withResolvers<void>()
  eng.runOne = async (_hook, _channel, payload) => {
    calls.push(payload)
    if (payload === 1) await gate.promise
    return { decision: "none", context: [] }
  }
  events.sync(ctx, eng)
  const emit = ctx.listeners.get("title.saved")
  await emit?.(1)
  await emit?.(2)
  eng.asyncQueue.abort("sid")
  await emit?.(3)
  await emit?.(4)
  gate.resolve()
  await eng.asyncQueue.idle()
  expect(calls).toEqual([1, 3, 4])
})

test("a reload that keeps the hook keeps its waiting observations", async () => {
  const config = nativeConfig(channel, ["true"])
  sb.write(user, config)
  const { eng, events } = setup()
  const ctx = context()
  const calls: unknown[] = []
  const gate = Promise.withResolvers<void>()
  eng.runOne = async (_hook, _channel, payload) => {
    calls.push(payload)
    await gate.promise
    return { decision: "none", context: [] }
  }
  events.sync(ctx, eng)
  const emit = ctx.listeners.get("title.saved")
  await emit?.("first")
  await emit?.("second")
  sb.write(user, `${config}\n`)
  gate.resolve()
  await eng.asyncQueue.idle()
  expect(calls).toEqual(["first", "second"])
})

test("/hooks list and the startup row do not show a private event as active", () => {
  const entry = [{ hooks: [{ type: "command", command: "true" }] }]
  sb.write(user, JSON.stringify({ hooks: { "event.secret": entry, [channel]: entry } }))
  const { eng } = setup()
  const ctx = context()
  const lines = listLines(eng, undefined, ctx)
  const at = lines.indexOf("(unsupported event event.secret):")
  expect(at).toBeGreaterThan(lines.indexOf(`${channel}:`))
  expect(lines).not.toContain("event.secret:")
  expect(lines[at + 4]).toContain("unsupported-event (private event: config hooks cannot use it)")
  expect(lines[lines.indexOf(`${channel}:`) + 4]).toContain(", supported,")
  const result = runHooksCommand(eng, "list", ctx)
  expect(JSON.stringify(result)).toContain("private event")
  const row = buildHooksStartupRow(eng.status(ctx))
  expect(row?.children?.map((c) => c.label)).toEqual([channel])

  // An older host has no event port, so no event hook can run there.
  expect(listLines(eng).join("\n")).toContain("unsupported-event (this host has no event access")
  expect(buildHooksStartupRow(eng.status())).toBeNull()
})

test("a matcher on an event hook gives a warning and has no effect", () => {
  const group = { matcher: "Bash", hooks: [{ type: "command", command: "true" }] }
  const path = sb.write(
    user,
    JSON.stringify({ hooks: { [channel]: [group], "tool.willInvoke": [group] } }),
  )
  const { eng, log } = setup()
  const warnings = log.filter((l) => l.includes("matcher"))
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toContain(`${path}: hooks.${channel}[0]: matcher "Bash" is ignored`)
  expect(eng.selectHooks(channel, {})).toHaveLength(1)
  expect(eng.all.map((h) => h.matcher)).toEqual([undefined, "Bash"])
})

test.each([
  ["event.", 'no event name after "event."'],
  ["event.*", "patterns are not supported"],
  ["event.title.*", "patterns are not supported"],
  ["event.title saved", "not a valid event name"],
])("%p is unsupported, with a reason in the log and in /hooks list", (key, reason) => {
  const path = sb.write(user, nativeConfig(key, ["true"]))
  const { eng, events, log } = setup()
  const ctx = context()
  events.sync(ctx, eng)
  expect(ctx.names).toEqual([])
  expect(eng.active).toEqual([])
  expect(eng.all.map((h) => h.support)).toEqual(["unsupported-event"])
  expect(log.join("\n")).toContain(`${path}: hooks.${key}: ${reason}`)
  const lines = listLines(eng, undefined, ctx)
  expect(lines[0]).toBe(`(unsupported event ${key}):`)
  expect(lines[4]).toContain(`unsupported-event (${reason}`)
})

test("a non-zero exit of an event hook is logged and shown, with no decision", async () => {
  const fail = sb.script("fail", "echo first line >&2; echo second line >&2; exit 3")
  sb.write(user, nativeConfig(channel, [fail, "exit 4"]))
  const { eng, events, log } = setup()
  const ctx = context()
  events.sync(ctx, eng)
  await ctx.listeners.get("title.saved")?.({})
  await eng.asyncQueue.idle()
  expect(eng.runs.map((r) => r.decision)).toEqual(["none", "none"])
  expect(eng.runs.map((r) => r.error).toSorted()).toEqual(["exit 3: first line", "exit 4"])
  expect(log.filter((l) => l.endsWith(": exit 3: first line"))).toHaveLength(1)
  expect(listLines(eng, undefined, ctx).join("\n")).toContain("last: error: exit 3: first line at")
  expect(eng.asyncQueue.drain("sid")).toEqual([])
})

test("a payload that JSON cannot hold gives one log line, and the next event runs", async () => {
  const record = sb.script("record", `cat >> "$HOME/out"`)
  sb.write(user, nativeConfig(channel, [record]))
  const { eng, events, log } = setup()
  const ctx = context()
  events.sync(ctx, eng)
  const circular: Record<string, unknown> = {}
  circular.self = circular
  const emit = ctx.listeners.get("title.saved")
  for (const bad of [{ n: 1n }, circular]) {
    log.length = 0
    await emit?.(bad)
    await eng.asyncQueue.idle()
    expect(log).toHaveLength(1)
    expect(log[0]).toContain("TypeError")
  }
  await emit?.({ ok: true })
  await eng.asyncQueue.idle()
  const out: unknown = JSON.parse(readFileSync(`${sb.home}/out`, "utf8"))
  expect(out).toMatchObject({ payload: { ok: true } })
})

test("a session with no event listener is not kept", () => {
  sb.write(user, nativeConfig("turn.willStart", ["true"]))
  const { eng, events } = setup()
  const ctx = context()
  events.sync(ctx, eng)
  expect(events.size).toBe(0)
  sb.write(user, nativeConfig(channel, ["true"]))
  events.sync(ctx, eng)
  expect(events.size).toBe(1)
  sb.write(user, nativeConfig("turn.willStart", ["echo no more events"]))
  events.sync(ctx, eng)
  expect(events.size).toBe(0)
  expect(ctx.listeners.size).toBe(0)
})

test("a session is dropped when an event finds that its last hook is gone", async () => {
  sb.write(user, nativeConfig(channel, ["true"]))
  const { eng, events } = setup()
  const ctx = context()
  events.sync(ctx, eng)
  sb.write(user, JSON.stringify({ hooks: {} }))
  await ctx.listeners.get("title.saved")?.({})
  expect(events.size).toBe(0)
  expect(ctx.listeners.size).toBe(0)
})

test.each([
  ["agent.willStart", "session.willStart"],
  ["agent.didStart", "session.willStart"],
  ["agent.willStop", 'use the native channel "agent.willStop"'],
  ["agent.didStop", "agent.willStop"],
  ["instructions.didLoad", 'use the native channel "instructions.didLoad"'],
])("event.%s never subscribes and gives a reason", (name, reason) => {
  sb.write(user, nativeConfig(`event.${name}`, ["true"]))
  const { eng, events, log } = setup()
  const ctx = context()
  events.sync(ctx, eng)
  expect(ctx.names).toEqual([])
  expect(log.join("\n")).toContain(reason)
  const lines = listLines(eng, undefined, ctx)
  expect(lines[0]).toBe(`(unsupported event event.${name}):`)
  expect(lines[4]).toContain("unsupported-event (")
  expect(lines[4]).toContain(reason)
  expect(buildHooksStartupRow(eng.status(ctx))).toBeNull()
})

test("the session limit drops the least recently used session and logs once", () => {
  sb.write(user, nativeConfig(channel, ["true"]))
  const { eng, events, log } = setup()
  const all = Array.from({ length: MAX_EVENT_SESSIONS + 2 }, (_, i) => context(`s${i}`))
  const extra = all.splice(MAX_EVENT_SESSIONS)
  for (const ctx of all) events.sync(ctx, eng)
  const [first, second, third] = all
  if (first) events.sync(first, eng)
  for (const ctx of extra) events.sync(ctx, eng)
  expect(events.size).toBe(MAX_EVENT_SESSIONS)
  expect([first, second, third].map((c) => c?.listeners.size)).toEqual([1, 0, 0])
  expect(extra.map((c) => c.listeners.size)).toEqual([1, 1])
  expect(log.filter((l) => l.includes("least recently used"))).toHaveLength(1)
})

test("a waiting observation does not run after its hook loses trust, and another hook still runs", async () => {
  // The trusted hook keeps the listener, so only the check at delivery stops the other one.
  sb.write(project, nativeConfig(channel, ["keep", "drop"]))
  const { eng, events } = setup()
  eng.trust.trustHooks(eng.projectRoot, eng.all)
  const ctx = context()
  const calls: string[] = []
  const gate = Promise.withResolvers<void>()
  eng.runOne = async (hook, _channel, payload) => {
    const command = hook.handler.type === "command" ? hook.handler.command : ""
    calls.push(`${command}:${String(payload)}`)
    await gate.promise
    return { decision: "none", context: [] }
  }
  events.sync(ctx, eng)
  const emit = ctx.listeners.get("title.saved")
  await emit?.(1)
  await emit?.(2)
  runHooksCommand(eng, `untrust ${eng.all[1]?.trustKey ?? ""}`)
  gate.resolve()
  await eng.asyncQueue.idle()
  expect(ctx.listeners.size).toBe(1)
  expect(calls).toEqual(["keep:1", "drop:1", "keep:2"])
})
