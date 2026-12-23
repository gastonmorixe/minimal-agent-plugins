import { mkdirSync, readFileSync, symlinkSync } from "node:fs"
import { join, resolve } from "node:path"

import { expect, test } from "bun:test"

import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"

import { makeSandbox, nativeConfig } from "../engine/test-support.ts"

import { asyncQueue, resetEngine } from "./dispatch.ts"

const ENV_KEYS = ["HOME", "MINIMAL_AGENT_HOME", "MINIMAL_AGENT_CONFIG", "MA_TRUST_HOOKS"]

test("session.willStart activates event.title.saved once without /hooks", async () => {
  const sb = makeSandbox()
  const cwd = process.cwd()
  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
  let loader: PluginLoader | undefined
  try {
    process.chdir(sb.project)
    process.env.HOME = sb.home
    process.env.MINIMAL_AGENT_HOME = sb.agentHome
    delete process.env.MINIMAL_AGENT_CONFIG
    delete process.env.MA_TRUST_HOOKS
    resetEngine()

    const root = join(sb.root, "plugins")
    mkdirSync(root)
    symlinkSync(resolve(import.meta.dir, ".."), join(root, "ma-hooks-plugin"))
    const record = sb.script("record", `printf '%s\\n' "$(cat)" >> "$HOME/calls.jsonl"`)
    sb.write(join(sb.agentHome, "hooks.json"), nativeConfig("event.title.saved", [`"${record}"`]))

    const sid = "worker-session"
    const subagent = { id: "A1", leadSid: "lead-session" }
    loader = await PluginLoader.load({
      roots: { user: [root] },
      sessionId: sid,
      runMode: () => ({ mode: "subagent", interactive: false, subagent }),
      logger: () => {},
    })
    const bus = loader.bus()
    const hooks = loader.hooks()
    await hooks.emitChain("session.willStart", {
      source: "startup",
      sid,
      cwd: sb.project,
      model: "test",
    })
    expect(bus.listenerCount("title.saved")).toBe(1)
    await hooks.emitChain("turn.willStart", { text: "first" })
    await hooks.emitChain("turn.willStart", { text: "second" })
    expect(bus.listenerCount("title.saved")).toBe(1)

    const title = "Test title"
    bus.emit("title.saved", { sid, title, source: "ai" })
    // EventBus schedules delivery in a microtask. Then wait for the command to exit.
    await Promise.resolve()
    await asyncQueue()?.idle()
    const calls = readFileSync(join(sb.home, "calls.jsonl"), "utf8").trim().split("\n")
    expect(calls).toHaveLength(1)
    expect(JSON.parse(calls[0] ?? "")).toMatchObject({
      channel: "event.title.saved",
      sid,
      agentId: subagent.id,
      leadSid: subagent.leadSid,
      payload: { title },
    })
  } finally {
    loader?.bus().dispose()
    resetEngine()
    process.chdir(cwd)
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    sb.cleanup()
  }
})
