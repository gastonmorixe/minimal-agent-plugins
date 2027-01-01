/**
 * The plugin through the real loader of core: the manifest is valid, each
 * handler connects, and `ui.setup` and the handlers share one runtime.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test"

import { createAgentContext } from "@minimal-agent/core/host/agent-context"
import { getSessionId } from "@minimal-agent/core/host/session-id"
import { pluginPackageFor } from "@minimal-agent/core/host-kit/embedded-plugins"
import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"

import { flush, HANDLERS } from "./__fixtures__/bench.ts"
import { FakeTerminal, readStatus } from "./__fixtures__/fake-terminal.ts"
import manifest from "./manifest.json" with { type: "json" }

const SID = getSessionId()
const CLEAN = { ok: true, outcome: "completed", stopReason: "end_turn" }
const ENV_KEYS = ["MINIMAL_AGENT_CONFIG", "MINIMAL_AGENT_HOME", "MINIMAL_AGENT_AGENT_NAME"]

let root: string
let configPath: string
let loader: PluginLoader
const logs: string[] = []
const before = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))

interface Connected {
  terminal: FakeTerminal
  warnings: string[]
  last: () => string | undefined
}

/** Run `ui.setup` in the same way as the CLI. */
async function setup(terminal: FakeTerminal | undefined): Promise<Connected> {
  const [pkg] = loader.loadedPackages()
  const mod = (await pluginPackageFor(pkg?.packageDir ?? "").importModule(
    manifest.ui.setup.path,
  )) as { default: (ctx: unknown) => void }
  const warnings: string[] = []
  const log = { warn: (_source: string, message: string) => warnings.push(message) }
  mod.default({ tui: {}, pluginId: "terminal", packageDir: pkg?.packageDir, log, terminal })
  const used = terminal ?? new FakeTerminal()
  return { terminal: used, warnings, last: () => used.payloads(7501).map(readStatus).at(-1) }
}

async function emit(channel: string, payload: unknown): Promise<void> {
  loader.bus().emit(channel, payload)
  await flush()
}

/** Wait for a status that comes after a real hold. */
async function waitFor(read: () => string | undefined, wanted: string): Promise<void> {
  const end = performance.now() + 4_000
  while (read() !== wanted && performance.now() < end) await Bun.sleep(20)
  expect(read()).toBe(wanted)
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "terminal-contract-"))
  configPath = join(root, "config.jsonc")
  process.env.MINIMAL_AGENT_CONFIG = configPath
  process.env.MINIMAL_AGENT_HOME = root
  process.env.MINIMAL_AGENT_AGENT_NAME = "Juan"
  const sessionsDir = join(root, "sessions")
  mkdirSync(sessionsDir)
  // The host gives a title only for a session that has a file.
  writeFileSync(join(sessionsDir, `${SID}.jsonl`), "")
  const title = { kind: "title", v: 1, sid: SID, title: "Saved title", source: "ai" }
  writeFileSync(
    join(sessionsDir, "index-meta.jsonl"),
    `${JSON.stringify({ ...title, at: new Date().toISOString() })}\n`,
  )
  const plugins = join(root, "plugins")
  mkdirSync(plugins)
  symlinkSync(import.meta.dir, join(plugins, "ma-terminal-plugin"))
  loader = await PluginLoader.load({
    roots: { embedded: [plugins] },
    logger: (message) => logs.push(message),
    agent: createAgentContext({ sessionId: SID, pid: process.pid, model: "m", version: "0" }),
    hostOptions: { sessionsDir },
  })
})

afterEach(async () => {
  // A new setup frees the codes of the old one. Its host refuses each code.
  await setup(new FakeTerminal(undefined, []))
  rmSync(configPath, { force: true })
})

afterAll(() => {
  loader.bus().dispose()
  for (const [key, value] of before) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(root, { recursive: true, force: true })
})

describe("manifest", () => {
  test("core accepts the plugin with no problem", () => {
    expect(loader.loadedPackages().map((pkg) => pkg.id)).toEqual(["terminal"])
    expect(logs).toEqual([])
  })

  test("the hooks are the channels of the test bench and `session.willStart`", () => {
    const channels = manifest.headless.hooks.map((hook) => hook.channel)
    expect(channels.toSorted()).toEqual([...Object.keys(HANDLERS), "session.willStart"].toSorted())
    expect(manifest.headless.events.map((event) => event.on)).toEqual(["title.saved"])
  })

  test("each hook has its permission, and no permission is without a use", () => {
    expect(manifest.permissions).toEqual([
      "ui:osc:0",
      "ui:osc:7",
      "ui:osc:9",
      "ui:osc:99",
      "ui:osc:777",
      "ui:osc:7501",
      ...manifest.headless.hooks.map((hook) => `hooks:${hook.channel}`),
    ])
  })

  test("only the session start gets the host, and it cannot hold the session", () => {
    const withHost = manifest.headless.hooks.filter((hook) => "host" in hook)
    expect(withHost).toMatchObject([
      { channel: "session.willStart", host: true, observeOnly: true, timeoutMs: 1000 },
    ])
  })

  test("the title plugin sends the event that we read", () => {
    const path = join(import.meta.dir, "..", "ma-title-plugin", "lib", "generate.ts")
    expect(readFileSync(path, "utf8")).toContain('TITLE_SAVED_EVENT = "title.saved"')
  })
})

describe("the loaded plugin", () => {
  test("a full turn, with the saved title", async () => {
    const { terminal, last } = await setup(new FakeTerminal())
    terminal.attach()
    terminal.reply({ name: "ghostty 1.3.0", settled: true })
    await loader.hooks().emitChain("session.willStart", {
      source: "resume",
      sid: SID,
      cwd: root,
      model: "m",
    })
    expect(terminal.payloads(0).at(-1)).toBe("Saved title \u00b7 Juan")

    await emit("editor.submitted", { text: "x" })
    await emit("work.didChange", { sid: SID, state: "active", workId: 1 })
    expect(last()).toBe("working: Working")
    expect(terminal.payloads(9)).toEqual(["4;3;0"])
    await emit("wait.didChange", { sid: SID, state: "open", waitId: "w", kind: "permission" })
    expect(last()).toBe("blocked: Needs your approval")
    await emit("wait.didChange", { sid: SID, state: "closed", waitId: "w", kind: "permission" })
    expect(last()).toBe("working: Working")
    await emit("title.saved", { sid: SID, title: "New title", source: "ai" })
    expect(terminal.payloads(0).at(-1)).toBe("New title \u00b7 Juan")

    loader.bus().emit("turn.didEnd", CLEAN)
    loader.bus().emit("work.didChange", { sid: SID, state: "idle", workId: 1 })
    await waitFor(last, "done: Finished")
    await emit("editor.buffer.changed", { text: "y" })
    expect(last()).toBe("idle: Ready")
    expect(terminal.rejected).toEqual([])
    expect(logs).toEqual([])
  })

  test("a CLI with no ctx.terminal", async () => {
    const { warnings } = await setup(undefined)
    await emit("work.didChange", { sid: SID, state: "active", workId: 2 })
    await emit("work.didChange", { sid: SID, state: "idle", workId: 2 })
    expect(warnings).toEqual([])
    expect(logs).toEqual([])
  })

  test("the settings file", async () => {
    writeFileSync(configPath, '{ "plugins": { "terminal": { "signal": "progress", "title": 1 } } }')
    const { terminal, warnings } = await setup(new FakeTerminal())
    terminal.attach()
    await emit("work.didChange", { sid: SID, state: "active", workId: 3 })
    expect(terminal.payloads(7501)).toEqual([])
    expect(terminal.payloads(9)).toEqual(["4;3;0"])
    expect(terminal.payloads(0)).toHaveLength(1)
    expect(warnings).toHaveLength(1)
  })

  describe("the start directory", () => {
    const titleAt = async (cwd: () => string): Promise<string | undefined> => {
      const spy = spyOn(process, "cwd").mockImplementation(cwd)
      try {
        const { terminal } = await setup(new FakeTerminal())
        terminal.attach()
        return terminal.payloads(0).at(-1)
      } finally {
        spy.mockRestore()
      }
    }

    test("the home directory shows as ~", async () => {
      expect(await titleAt(homedir)).toBe("Juan \u00b7 ~")
    })

    test("a directory that was removed: the plugin still connects", async () => {
      const removed = (): string => {
        throw new Error("ENOENT")
      }
      expect(await titleAt(removed)).toBe("Juan")
    })
  })

  test("a bad settings file: the defaults and one warning", async () => {
    writeFileSync(configPath, "{ bad")
    const { terminal, warnings, last } = await setup(new FakeTerminal())
    terminal.attach()
    await emit("work.didChange", { sid: SID, state: "active", workId: 4 })
    expect(last()).toBe("working: Working")
    expect(warnings).toHaveLength(1)
  })
})
