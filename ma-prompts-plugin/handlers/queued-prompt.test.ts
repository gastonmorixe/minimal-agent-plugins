import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { expect, it } from "bun:test"

import { createRuntime } from "@minimal-agent/core"
import { createLifecyclePort } from "@minimal-agent/core/host-kit/lifecycle-port-adapter"
import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"

it("expands saved prompts in the next tool round but keeps the raw queue event", async () => {
  const tmp = join(process.cwd(), "tmp")
  mkdirSync(tmp, { recursive: true })
  const home = mkdtempSync(join(tmp, "queued-prompt-"))
  const oldHome = process.env.MINIMAL_AGENT_HOME
  const oldConfig = process.env.MINIMAL_AGENT_CONFIG
  const runtime = createRuntime()
  try {
    process.env.MINIMAL_AGENT_HOME = home
    process.env.MINIMAL_AGENT_CONFIG = join(home, "config.jsonc")
    mkdirSync(join(home, "prompts"))
    writeFileSync(
      join(home, "prompts", "review.md"),
      "---\nname: review\ndescription: review\n---\nReview this change and keep &review literal.",
    )
    const plugins = join(home, "plugins")
    mkdirSync(plugins)
    for (const name of ["ma-sideband-plugin", "ma-prompts-plugin"]) {
      symlinkSync(join(import.meta.dir, "../..", name), join(plugins, name))
    }
    const loader = await PluginLoader.load({
      roots: { embedded: [plugins], user: [], project: [] },
      logger: () => {},
    })
    const raw = "please &review\n\nand &unknown"
    const start = await loader.hooks().emitChain("turn.willStart", { text: raw })
    expect(start.payload.text).toContain("Review this change")
    const pending = [raw]
    const sent: string[] = []
    const session = runtime.openSession({
      auth: { type: "api-key", token: "test" },
      model: "m",
      lifecycle: createLifecyclePort(loader.hooks()),
      sideband: loader.sideband(),
      ports: { inputQueue: { take: () => pending.shift() ?? null } },
      sendFn: async function* ({ messages }) {
        sent.push(JSON.stringify(messages.at(-1)?.content))
        if (sent.length === 1) {
          return {
            blocks: [{ type: "tool_use", id: "t1", name: "NoSuchTool", input: {} }],
            text: "",
            stopReason: "tool_use",
          }
        }
        return { blocks: [{ type: "text", text: "ok" }], text: "ok", stopReason: "end_turn" }
      },
    })
    const queued: string[] = []
    for await (const entry of session.run("go")) {
      if (entry.ch === "event" && entry.data.type === "user_message" && entry.data.queued) {
        queued.push(entry.data.text)
      }
    }
    expect(queued).toEqual([raw])
    expect(sent).toHaveLength(2)
    expect(sent[0]).not.toContain("Review this change")
    expect(sent[1]).toContain(JSON.stringify(start.payload.text))
  } finally {
    runtime.close()
    if (oldHome === undefined) delete process.env.MINIMAL_AGENT_HOME
    else process.env.MINIMAL_AGENT_HOME = oldHome
    if (oldConfig === undefined) delete process.env.MINIMAL_AGENT_CONFIG
    else process.env.MINIMAL_AGENT_CONFIG = oldConfig
    rmSync(home, { recursive: true, force: true })
  }
})
