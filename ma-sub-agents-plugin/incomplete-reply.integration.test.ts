/**
 * A worker whose last model reply is incomplete, with real processes. The worker
 * is the REAL CLI of the sibling checkout, and a fake model server on localhost
 * ends its reply with `pause_turn`, with a full context window, or with a
 * `response.incomplete` for a new reason. The CLI then exits with code 1. The
 * lead must read `incomplete` with the cause and the text, for a known and an
 * unknown exit code and while the process lives. A reported result must win.
 *
 * The provider plugin has a fixed https URL. The fetch preload of the CLI tests
 * sends each request to the fake server. The key is synthetic. The CLI gets an
 * empty env with a temp home, and on macOS a sandbox profile that permits only
 * localhost. The tests are skipped with no sibling CLI.
 *
 * @module sub-agents/incomplete-reply.integration.test
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { AuthStore } from "@minimal-agent/core/host/auth-store"

import { realProbeDeps, realSpawnDeps, streamPathFor } from "./lib/spawn.ts"
import { SubagentStore } from "./lib/store.ts"
import { runSupervisor } from "./lib/supervisor-shell.ts"
import { type SubagentStatus, sessionId, subagentId } from "./lib/types.ts"

const LEAD = "ba0ad20f-1111-4111-8111-111111111111"
const SID = "9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978"
const ANSWER = "HALF AN ANS"

const CLI_ROOT = resolve(import.meta.dir, "..", "..", "minimal-agent-cli")
const PRELOAD = join(CLI_ROOT, "src/e2e/fixtures/fetch-to-local.preload.ts")
const TEXT_FIXTURE = join(CLI_ROOT, "src/startup/fixtures/plugins/ma-text-stub-fixture-plugin")
const PROVIDER_PLUGIN = resolve(import.meta.dir, "..", "ma-llm-opencode-zen-plugin")
const HAVE_CLI =
  existsSync(PRELOAD) && existsSync(join(CLI_ROOT, "node_modules/@minimal-agent/core"))
if (!HAVE_CLI) console.warn(`[incomplete-reply] skipped: no sibling CLI at ${CLI_ROOT}`)

const LOCALHOST_ONLY = [
  "(version 1)",
  "(allow default)",
  "(deny network*)",
  // Not `network*` with `local ip`: that also permits a connect to each address.
  '(allow network-bind (local ip "localhost:*"))',
  '(allow network-inbound (local ip "localhost:*"))',
  '(allow network-outbound (remote ip "localhost:*"))',
].join("\n")
const SANDBOX = process.platform === "darwin" ? ["/usr/bin/sandbox-exec", "-p", LOCALHOST_ONLY] : []
/** macOS refuses a sandbox in a sandbox. The CLI must not start without its profile. */
const SANDBOX_REFUSED =
  SANDBOX.length > 0 &&
  Bun.spawnSync([...SANDBOX, "/usr/bin/true"]).stderr.includes("sandbox_apply")
if (SANDBOX_REFUSED) {
  console.warn("[incomplete-reply] skipped: macOS refused a sandbox in the sandbox of this run")
}

type Frame = { type: string } & Record<string, unknown>

const sse = (frames: readonly Frame[]): Response =>
  new Response(frames.map((f) => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  })

/** One reply of the Messages surface. */
function messagesReply(block: object, delta: object, stopReason: string): Response {
  const usage = { input_tokens: 5, output_tokens: 3 }
  const message = { id: "msg_1", type: "message", role: "assistant", model: "m", content: [] }
  return sse([
    { type: "message_start", message: { ...message, stop_reason: null, usage } },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ])
}

/** The reply of the Responses surface that ends for a reason that is not known. */
function responsesReply(): Response {
  const at = { item_id: "msg_1", output_index: 0, content_index: 0 }
  const item = { id: "msg_1", type: "message", role: "assistant" }
  const part = { type: "output_text", text: ANSWER, annotations: [] }
  const usage = { input_tokens: 5, output_tokens: 3, total_tokens: 8 }
  const end = { id: "r1", status: "incomplete", incomplete_details: { reason: "new_limit" }, usage }
  return sse([
    { type: "response.created", response: { id: "r1", model: "m", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    { type: "response.content_part.added", ...at, part: { ...part, text: "" } },
    { type: "response.output_text.delta", ...at, delta: ANSWER },
    { type: "response.output_text.done", ...at, text: ANSWER },
    { type: "response.content_part.done", ...at, part },
    { type: "response.output_item.done", output_index: 0, item: { ...item, content: [part] } },
    { type: "response.incomplete", response: end },
  ])
}

/** The reason on the `result` line, the model, its stop reasons, and the text for the lead. */
const CASES = [
  {
    reason: "pause_turn",
    model: "claude-haiku-5-5",
    wire: "pause_turn",
    stopReason: "pause_turn",
    cause: "the provider paused the turn before the answer was complete",
  },
  {
    reason: "context_window_exceeded",
    model: "claude-haiku-5-5",
    wire: "model_context_window_exceeded",
    stopReason: "context_window_exceeded",
    cause: "the context window of the model was full before the answer was complete",
  },
  {
    reason: "response_incomplete",
    model: "gpt-6-luna",
    wire: "",
    stopReason: "error",
    cause: "the provider ended the reply before it was complete",
  },
] as const

let home: string
let sessions: string
let server: ReturnType<typeof Bun.serve> | undefined
const pids: number[] = []
const probe = realProbeDeps()

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "subagents-incomplete-"))
  sessions = join(home, "sessions")
  mkdirSync(sessions, { recursive: true })
})
afterEach(async () => {
  for (const pid of pids.splice(0)) if (probe.pidAlive(pid)) process.kill(pid, "SIGKILL")
  await server?.stop(true)
  server = undefined
  rmSync(home, { recursive: true, force: true })
})

async function until(what: string, ok: () => boolean, limitMs = 30_000): Promise<void> {
  const end = Date.now() + limitMs
  while (!ok()) {
    if (Date.now() > end) throw new Error(`no ${what} in ${limitMs} ms`)
    await Bun.sleep(25)
  }
}

/** The fake model server. The Messages surface gives a tool round first. */
function startServer(wire: string, onLastRequest: () => void): string {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const { pathname } = new URL(req.url)
      if (req.method !== "POST") return Response.json({ object: "list", data: [] })
      const body = await req.text()
      if (pathname.endsWith("/responses")) {
        onLastRequest()
        return responsesReply()
      }
      if (!body.includes('"tool_result"')) {
        const input = JSON.stringify({ file_path: join(home, "note.txt") })
        const block = { type: "tool_use", id: "toolu_1", name: "Read", input: {} }
        return messagesReply(block, { type: "input_json_delta", partial_json: input }, "tool_use")
      }
      onLastRequest()
      return messagesReply({ type: "text", text: "" }, { type: "text_delta", text: ANSWER }, wire)
    },
  })
  return `http://127.0.0.1:${server.port}`
}

/** The argv of the real CLI, as a worker of the lead. */
function cliWorker(model: string, url: string, linger: boolean): string[] {
  const plugins = join(home, "test-plugins")
  mkdirSync(plugins)
  for (const dir of [PROVIDER_PLUGIN, TEXT_FIXTURE]) symlinkSync(dir, join(plugins, basename(dir)))
  writeFileSync(join(home, "note.txt"), "a note\n")
  const authFile = join(home, "auth.jsonc")
  new AuthStore({ path: authFile }).set("opencode-api-key", "opencode-api-key-1", {
    tokenType: "api-key",
    apiKey: "synthetic-key",
  })
  const preload = join(home, "preload.ts")
  // An open handle keeps the process alive after its run.
  const handle = linger ? "setInterval(() => {}, 1000)\n" : ""
  writeFileSync(preload, `import ${JSON.stringify(PRELOAD)}\n${handle}`)
  const env = {
    PATH: process.env.PATH ?? "",
    TMPDIR: tmpdir(),
    HOME: home,
    NODE_ENV: "test",
    MA_TEST_FETCH_TARGET: url,
    MINIMAL_AGENT_TRANSPORT: "fetch",
    MINIMAL_AGENT_HOME: home,
    MINIMAL_AGENT_AUTH_FILE: authFile,
    MINIMAL_AGENT_PROVIDER: "opencode-zen",
    MINIMAL_AGENT_MODEL: model,
    MINIMAL_AGENT_OPENCODE_VERSION: "2.0.32",
    MINIMAL_AGENT_PLUGIN_SIBLINGS: plugins,
    MINIMAL_AGENT_NO_UPDATE_CHECK: "1",
    MINIMAL_AGENT_NO_PLUGIN_SYNC: "1",
    MINIMAL_AGENT_NO_BINARY_SETUP: "1",
  }
  return [
    // An empty env: the launcher puts the env of this process under the overlay.
    "/usr/bin/env",
    "-i",
    ...Object.entries(env).map(([k, v]) => `${k}=${v}`),
    ...SANDBOX,
    process.execPath,
    "--preload",
    preload,
    join(CLI_ROOT, "src/index.ts"),
    "--skip-quota",
    "--session-id",
    SID,
    "--output-format",
    "stream-json",
    "--prompt",
    "go",
  ]
}

interface WorkerRun {
  readonly status: SubagentStatus
  /** The process was alive when the lead gave the worker its end status. */
  readonly alive: boolean
  readonly result: Record<string, unknown>
}

/** Run one worker to its end status. `look`: when the lead looks, and if it knows the exit code. */
async function runWorker(
  c: (typeof CASES)[number],
  look: "known" | "unknown" | "alive",
  reported = false,
): Promise<WorkerRun> {
  const url = startServer(c.wire, () => {
    if (!reported) return
    const digest = JSON.stringify({ short: "reported", tokens: 1, tools: 1 })
    writeFileSync(join(sessions, `${SID}.result.json`), digest)
  })
  const streamPath = streamPathFor(sessions, SID)
  const pid = realSpawnDeps().launch(cliWorker(c.model, url, look === "alive"), {
    cwd: home,
    env: {},
    logPath: join(sessions, `${SID}.log`),
    streamPath,
  })
  pids.push(pid)
  const store = new SubagentStore(LEAD, { dir: sessions })
  const now = new Date().toISOString()
  store.upsert({
    id: subagentId("A1"),
    sid: sessionId(SID),
    label: "worker",
    type: "worker",
    model: "",
    task: "t",
    isolation: "fresh",
    workspace: "inherit-cwd",
    spawnedAt: now,
    status: { kind: "running", pid, startedAt: now, progress: { tools: 0, tokens: 0 } },
    lastPid: pid,
    depth: 1,
    leadSid: sessionId(LEAD),
  })
  const resultLine = (): string | undefined =>
    existsSync(streamPath)
      ? readFileSync(streamPath, "utf-8")
          .split("\n")
          .find((l) => l.includes('"type":"result"'))
      : undefined
  if (look === "alive") await until("result line", () => resultLine() !== undefined)
  else await until("process end", () => !probe.pidAlive(pid))
  const alive = probe.pidAlive(pid)
  if (look !== "alive") expect(probe.exitCode?.(pid)).toBe(1)
  runSupervisor({
    store,
    probeDeps: look === "unknown" ? { ...probe, exitCode: () => undefined } : probe,
    emit: () => {},
    kill: () => {},
    deliverByInject: true,
    sessionsDir: sessions,
    leadSid: LEAD,
    now: () => new Date(),
    tick: 0,
    ansi: false,
  })
  const status = store.get("A1")?.status
  if (!status) throw new Error("no record")
  const line = resultLine()
  if (!line) throw new Error(readFileSync(join(sessions, `${SID}.log`), "utf-8"))
  return { status, alive, result: JSON.parse(line) as Record<string, unknown> }
}

describe.skipIf(SANDBOX.length === 0 || SANDBOX_REFUSED)("the sandbox profile of the CLI", () => {
  it("refuses a connect to an address that is not localhost", () => {
    // 192.0.2.1 is a documentation address (RFC 5737). No host has it.
    const cmd = [...SANDBOX, "/usr/bin/nc", "-v", "-z", "-G", "1", "192.0.2.1", "443"]
    const run = Bun.spawnSync(cmd, { env: {}, stdin: "ignore", timeout: 5_000 })
    expect(run.stderr.toString()).toContain("Operation not permitted")
    expect(run.exitCode).toBe(1)
  })
})

describe.skipIf(!HAVE_CLI || SANDBOX_REFUSED)("a real worker with an incomplete reply", () => {
  for (const c of CASES) {
    for (const look of ["known", "unknown", "alive"] as const) {
      it(`${c.reason}, exit code ${look}: incomplete, with the cause and the text`, async () => {
        const run = await runWorker(c, look)
        // The stop reason is the one of the last reply, not of the tool round.
        expect(run.result).toMatchObject({
          outcome: "truncated",
          truncatedReason: c.reason,
          stopReason: c.stopReason,
          text: ANSWER,
        })
        expect(run.alive).toBe(look === "alive")
        expect(run.status).toMatchObject({ kind: "incomplete", reason: c.cause, salvage: ANSWER })
      }, 60_000)
    }

    it(`${c.reason}, exit code 1: a reported result wins`, async () => {
      const { status, result } = await runWorker(c, "known", true)
      expect(result.truncatedReason).toBe(c.reason)
      expect(status.kind === "done" && status.result.short).toBe("reported")
    }, 60_000)
  }
})
