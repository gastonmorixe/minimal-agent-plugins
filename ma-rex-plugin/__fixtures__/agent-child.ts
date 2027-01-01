/**
 * A small agent process for the tests: it has one session and the real
 * handlers of the plugin. The test sends one JSON command in each line of
 * stdin, and gets one line on stdout when the command is complete.
 *
 * Arguments: the path of the fake `rex`, the session id, and the saved title
 * or an empty text. With `MA_REX_TEST_LOADER`, a folder with the plugin, the
 * real loader of core starts the handlers.
 *
 * @module rex/fixtures/agent-child
 */

import type {
  EventHandlerContext,
  HookHandlerContext,
  RunModeFact,
} from "@minimal-agent/core/plugin-api/types/plugin"

import onSessionWillStart from "../pane-title/on_session_will_start.ts"
import onTitleSaved from "../pane-title/on_title_saved.ts"
import { paneTitle } from "../pane-title/runtime.ts"

import { assertFakeOnly } from "./fake-rex.ts"

const [program = "", sid = "", savedTitle = ""] = process.argv.slice(2)
// Before all other work: this process must not be able to find the real rex.
assertFakeOnly(process.env, program, process.cwd())

const run: RunModeFact = { mode: "repl", interactive: true }

const ctx = {
  env: process.env,
  cwd: process.cwd(),
  run,
  log: { debug() {}, info() {}, warn() {}, error() {} },
  agent: { sessionId: sid, pid: process.pid, model: "test", version: "0" },
  host: { sessions: { title: () => savedTitle || null } },
}

/** The two events that the plugin gets. */
interface Events {
  start(): Promise<void>
  title(title: string): void
}

const direct: Events = {
  async start() {
    const payload = { source: "startup", sid, cwd: process.cwd(), model: "test" }
    onSessionWillStart(payload, ctx as unknown as HookHandlerContext)
  },
  title(title) {
    const payload = { sid, title, source: "ai" }
    onTitleSaved({ ...ctx, payload } as unknown as EventHandlerContext)
  },
}

async function loaded(root: string): Promise<Events> {
  const { PluginLoader } = await import("@minimal-agent/core/host-kit/plugin-loader")
  const loader = await PluginLoader.load({
    roots: { user: [root] },
    agent: ctx.agent,
    runMode: () => run,
    logger: (line) => process.stderr.write(`${line}\n`),
  })
  return {
    async start() {
      const payload = { source: "startup", sid, cwd: process.cwd(), model: "test" }
      const result = await loader.hooks().emitChain("session.willStart", payload)
      if (result.additionalContext?.length) throw new Error("the hook gave context")
    },
    title: (title) => loader.bus().emit("title.saved", { sid, title, source: "ai" }),
  }
}

async function settle(): Promise<void> {
  // The bus calls a listener in a microtask.
  await Bun.sleep(5)
  await paneTitle.idle()
}

const reply = (line: string): void => void process.stdout.write(`${line}\n`)

// As the CLI does: a signal ends in `process.exit`.
process.on("SIGINT", () => process.exit(130))

async function main(): Promise<void> {
  const loaderRoot = process.env.MA_REX_TEST_LOADER
  const events = loaderRoot ? await loaded(loaderRoot) : direct
  await events.start()
  reply("started")

  for await (const line of console) {
    const [command, value = ""] = JSON.parse(line) as [string, string?]
    if (command === "idle") await settle()
    if (command === "title") events.title(value)
    if (command === "exit") process.exit(0)
    if (command === "crash") {
      setTimeout(() => {
        throw new Error("test crash")
      }, 0)
      await Bun.sleep(10_000)
    }
    reply(command)
  }
}

// Not a top-level `await`: Bun would delay the exit after a crash.
void main()
