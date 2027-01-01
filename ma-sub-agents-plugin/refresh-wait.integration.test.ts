/**
 * The process end of a finished worker, with real processes.
 *
 * 1. The worker is the REAL CLI of the sibling checkout. Its run ends while a
 *    token refresh still runs (the refresh fixture provider of the CLI, with a
 *    slow token server on localhost). The lead must show the worker as done at
 *    once, and the worker must save the new token before its process ends.
 * 2. The same worker with this plugin loaded, and its lead ends during the save.
 * 3. The wait for one process holds a continue of the same worker, but not the
 *    tick or a different worker.
 *
 * All tokens are synthetic. The CLI gets an empty env with a temp home, and on
 * macOS a sandbox profile that permits only localhost. Tests 1 and 2 are skipped
 * with no sibling CLI.
 *
 * @module sub-agents/refresh-wait.integration.test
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
import {
  createServer,
  type Http2Server,
  type ServerHttp2Session,
  type ServerHttp2Stream,
} from "node:http2"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { AuthStore } from "@minimal-agent/core/host/auth-store"

import { renderFor } from "../tests/support/prompt-render.ts"

import onLeadWillStop from "./handlers/on_agent_will_stop.ts"
import { clearProbeDepsCache, supervisorDepsFromCtx } from "./lib/handler-deps.ts"
import type { HookHandlerContext, LiveAreaHandlerContext } from "./lib/host-types.ts"
import { ENV_LEAD_PID, ENV_LEAD_WATCH_MS, LEAD_GONE_EXIT_CODE } from "./lib/lead-watch.ts"
import { resolveDefinition } from "./lib/library.ts"
import { resolveSessionsDir } from "./lib/runtime.ts"
import { resumeAgent } from "./lib/service.ts"
import { ENV_RESULT_PATH, realProbeDeps, realSpawnDeps, streamPathFor } from "./lib/spawn.ts"
import { ENV_LEAD } from "./lib/spawn-plan.ts"
import { runSupervisor, type SupervisorDeps } from "./lib/supervisor-shell.ts"
import { type SubagentRecord, sessionId, subagentId } from "./lib/types.ts"

const LEAD = "ba0ad20f-1111-4111-8111-111111111111"
const SID_A = "9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978"
const SID_B = "9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6979"
const RESULT = JSON.stringify({ short: "reported", tokens: 1, tools: 1 })

const CLI_ROOT = resolve(import.meta.dir, "..", "..", "minimal-agent-cli")
const REFRESH_FIXTURE = join(CLI_ROOT, "src/e2e/fixtures/ma-llm-refresh-end-fixture-plugin")
const TEXT_FIXTURE = join(CLI_ROOT, "src/startup/fixtures/plugins/ma-text-stub-fixture-plugin")
const HAVE_CLI =
  existsSync(REFRESH_FIXTURE) && existsSync(join(CLI_ROOT, "node_modules/@minimal-agent/core"))
if (!HAVE_CLI) console.warn(`[refresh-wait] skipped: no sibling CLI at ${CLI_ROOT}`)

const PROVIDER = "refresh-end-fixture"
const OLD = { tokenType: "oauth", accessToken: "synthetic-at-1", refreshToken: "synthetic-rt-1" }
const NEW = { tokenType: "oauth", accessToken: "synthetic-at-2", refreshToken: "synthetic-rt-2" }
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
  console.warn("[refresh-wait] skipped: macOS refused a sandbox in the sandbox of this run")
}
const SKIP_CLI = !HAVE_CLI || SANDBOX_REFUSED

let home: string
let sessions: string
let server: Http2Server | undefined
const connections = new Set<ServerHttp2Session>()
const pids: number[] = []

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "subagents-refresh-wait-"))
  sessions = resolveSessionsDir({ MINIMAL_AGENT_HOME: home })
  mkdirSync(sessions, { recursive: true })
})
afterEach(() => {
  for (const pid of pids.splice(0)) if (alive(pid)) process.kill(pid, "SIGKILL")
  for (const c of connections) c.destroy()
  connections.clear()
  server?.close()
  server = undefined
  clearProbeDepsCache()
  rmSync(home, { recursive: true, force: true })
})

const probe = realProbeDeps()
const alive = (pid: number): boolean => probe.pidAlive(pid)

async function until(what: string, ok: () => boolean, limitMs = 20_000): Promise<void> {
  const end = Date.now() + limitMs
  while (!ok()) {
    if (Date.now() > end) throw new Error(`no ${what} in ${limitMs} ms`)
    await Bun.sleep(25)
  }
}

/** The hook context of the lead. */
function leadCtx(): LiveAreaHandlerContext {
  return {
    packageDir: import.meta.dir,
    cwd: home,
    env: { MINIMAL_AGENT_HOME: home, MINIMAL_AGENT_SUBAGENT_NO_PRESENCE: "1" },
    agent: { sessionId: LEAD, pid: process.pid, model: "test", version: "0" },
    abort: new AbortController().signal,
    stderr: process.stderr,
    log: console,
    tick: 1,
  } as unknown as LiveAreaHandlerContext
}

/** The supervisor deps of a real lead heartbeat. */
function supervisor(): SupervisorDeps {
  const deps = supervisorDepsFromCtx(leadCtx())
  if (!deps) throw new Error("no supervisor deps")
  return deps
}

/** Start a worker process with the real launcher, and store its running record. */
function startWorker(deps: SupervisorDeps, id: string, sid: string, argv: string[]): number {
  const pid = realSpawnDeps().launch(argv, {
    cwd: home,
    env: {},
    logPath: join(sessions, `${sid}.log`),
    streamPath: streamPathFor(sessions, sid),
  })
  pids.push(pid)
  const now = new Date().toISOString()
  const rec: SubagentRecord = {
    id: subagentId(id),
    sid: sessionId(sid),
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
  }
  deps.store.upsert(rec)
  return pid
}

/** Start a token server that answers after 3 s. `seenFile` marks the request. */
async function startTokenServer(seenFile: string): Promise<string> {
  const s = createServer()
  server = s
  s.on("session", (c) => {
    connections.add(c)
    c.on("error", () => {})
  })
  s.on("stream", (raw) => {
    const stream = raw as ServerHttp2Stream
    stream.on("error", () => {})
    writeFileSync(seenFile, "seen")
    setTimeout(() => {
      if (stream.destroyed || stream.closed) return
      stream.respond({ ":status": 200, "content-type": "application/json" })
      stream.end(JSON.stringify(NEW))
    }, 3_000)
  })
  await new Promise<void>((done) => s.listen(0, "127.0.0.1", done))
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`
}

/**
 * The argv of a real CLI worker whose warm-up refreshes account 1 while account
 * 2 runs. With `leadPid`, it loads this plugin and watches that process.
 */
async function cliWorker(authFile: string, leadPid?: number): Promise<string[]> {
  const plugins = join(home, "test-plugins")
  mkdirSync(plugins)
  const dirs = [REFRESH_FIXTURE, TEXT_FIXTURE, ...(leadPid ? [import.meta.dir] : [])]
  for (const dir of dirs) symlinkSync(dir, join(plugins, basename(dir)))
  const seen = join(home, "seen")
  const env = {
    PATH: process.env.PATH ?? "",
    TMPDIR: tmpdir(),
    HOME: home,
    NODE_ENV: "test",
    MINIMAL_AGENT_HOME: home,
    MINIMAL_AGENT_AUTH_FILE: authFile,
    MINIMAL_AGENT_PROVIDER: PROVIDER,
    MINIMAL_AGENT_MODEL: "refresh-end-fixture-model",
    MINIMAL_AGENT_PLUGIN_SIBLINGS: plugins,
    MINIMAL_AGENT_NO_UPDATE_CHECK: "1",
    MINIMAL_AGENT_NO_PLUGIN_SYNC: "1",
    MINIMAL_AGENT_NO_BINARY_SETUP: "1",
    REFRESH_END_SEEN: seen,
    REFRESH_END_URL: await startTokenServer(seen),
    ...(leadPid
      ? {
          [ENV_LEAD]: LEAD,
          [ENV_LEAD_PID]: String(leadPid),
          [ENV_LEAD_WATCH_MS]: "100",
          [ENV_RESULT_PATH]: join(sessions, `${SID_A}.result.json`),
        }
      : {}),
  }
  return [
    // An empty env: the launcher puts the env of this process under the overlay.
    "/usr/bin/env",
    "-i",
    ...Object.entries(env).map(([k, v]) => `${k}=${v}`),
    ...SANDBOX,
    process.execPath,
    join(CLI_ROOT, "src/index.ts"),
    "--skip-quota",
    "--credential-name",
    `${PROVIDER}-2`,
    "--session-id",
    SID_A,
    "--output-format",
    "stream-json",
    "--prompt",
    "hello",
  ]
}

/** The profile check needs macOS, and no sandbox around this run. */
const SKIP_PROFILE = SANDBOX.length === 0 || SANDBOX_REFUSED

describe.skipIf(SKIP_PROFILE)("the sandbox profile of the CLI", () => {
  it("refuses a connect to an address that is not localhost", () => {
    // 192.0.2.1 is a documentation address (RFC 5737). No host has it.
    const cmd = [...SANDBOX, "/usr/bin/nc", "-v", "-z", "-G", "1", "192.0.2.1", "443"]
    const run = Bun.spawnSync(cmd, { env: {}, stdin: "ignore", timeout: 5_000 })
    expect(run.stderr.toString()).toContain("Operation not permitted")
    expect(run.exitCode).toBe(1)
  })
})

describe("a real CLI worker that ends during a slow token refresh", () => {
  for (const reported of [false, true]) {
    const name = reported ? "with a reported result" : "with a finished run"
    it.skipIf(SKIP_CLI)(
      `${name}: done at once, and the new login is saved`,
      async () => {
        const authFile = join(home, "auth.jsonc")
        const store = new AuthStore({ path: authFile })
        store.set(PROVIDER, `${PROVIDER}-1`, OLD)
        store.set(PROVIDER, `${PROVIDER}-2`, OLD)
        const saved = () => store.getSecrets(PROVIDER, `${PROVIDER}-1`)
        const deps = supervisor()
        const pid = startWorker(deps, "A1", SID_A, await cliWorker(authFile))
        await until("token request", () => existsSync(join(home, "seen")) || !alive(pid))
        if (reported) writeFileSync(join(sessions, `${SID_A}.result.json`), RESULT)
        await until("finished worker", () => {
          runSupervisor(deps)
          return deps.store.get("A1")?.status.kind !== "running"
        })
        expect(deps.store.get("A1")?.status.kind).toBe("done")
        // Finished for the lead, but the process still waits for its refresh.
        expect(alive(pid)).toBe(true)
        expect(saved()).toEqual(OLD)
        await until("process end", () => !alive(pid))
        expect(saved()).toEqual(NEW)
        expect(probe.exitCode?.(pid)).toBe(0)
      },
      60_000,
    )
  }
})

describe("a real CLI worker whose lead ends during a slow token refresh", () => {
  for (const killed of [false, true]) {
    it.skipIf(SKIP_CLI)(
      `${killed ? "the lead is killed" : "the lead exits"}: the new login is saved`,
      async () => {
        const authFile = join(home, "auth.jsonc")
        const store = new AuthStore({ path: authFile })
        store.set(PROVIDER, `${PROVIDER}-1`, OLD)
        store.set(PROVIDER, `${PROVIDER}-2`, OLD)
        const saved = () => store.getSecrets(PROVIDER, `${PROVIDER}-1`)
        // The pid that the worker watches. This process does the work of the lead.
        const lead = Bun.spawn(["sleep", "60"], { stdio: ["ignore", "ignore", "ignore"] })
        pids.push(lead.pid)
        const deps = supervisor()
        const pid = startWorker(deps, "A1", SID_A, await cliWorker(authFile, lead.pid))
        await until("finished worker", () => {
          runSupervisor(deps)
          return deps.store.get("A1")?.status.kind !== "running"
        })
        expect(deps.store.get("A1")?.status.kind).toBe("done")
        expect(alive(pid)).toBe(true)
        expect(saved()).toEqual(OLD)

        const start = performance.now()
        if (!killed) onLeadWillStop(undefined, leadCtx() as unknown as HookHandlerContext)
        // The exit of the lead does not wait for the worker.
        expect(performance.now() - start).toBeLessThan(500)
        lead.kill("SIGKILL")
        await until("process end", () => !alive(pid))
        expect(saved()).toEqual(NEW)
        // It ended by itself or by its lead watch, not by a kill.
        expect([0, LEAD_GONE_EXIT_CODE]).toContain(probe.exitCode?.(pid) ?? -1)
      },
      60_000,
    )
  }
})

describe("the wait for the process of a finished worker", () => {
  const SLEEP = ["/bin/sh", "-c", "exec sleep 40"]

  /**
   * A worker process. The first run reports, and lives until the file
   * `release` is there. Then it does what an old process can do at its end: a
   * late second report, and the delete of its control file. The run of a
   * continue writes `next` (is the old process alive?) and stays alive.
   */
  function workerScript(): string {
    const file = (name: string): string => JSON.stringify(join(home, name))
    const session = (ext: string): string => JSON.stringify(join(sessions, `${SID_A}.${ext}`))
    const script = join(home, "worker.ts")
    writeFileSync(
      script,
      `import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
if (process.argv.includes("--resume-same-sid")) {
  let old = "ended"
  try { process.kill(Number(readFileSync(${file("old-pid")}, "utf8")), 0); old = "alive" } catch {}
  writeFileSync(${file("next")}, old)
  await Bun.sleep(40_000)
} else {
  writeFileSync(${file("old-pid")}, String(process.pid))
  writeFileSync(${session("result.json")}, ${JSON.stringify(RESULT)})
  while (!existsSync(${file("release")})) await Bun.sleep(10)
  writeFileSync(${session("result.json")}, ${JSON.stringify(RESULT.replace("reported", "late"))})
  rmSync(${session("control.jsonl")}, { force: true })
}
`,
    )
    return script
  }

  it("holds a continue of that worker, but not the tick or a different worker", async () => {
    const deps = supervisor()
    const resultA = join(sessions, `${SID_A}.result.json`)
    const control = join(sessions, `${SID_A}.control.jsonl`)
    const bin = [process.execPath, workerScript()]
    const first = startWorker(deps, "A1", SID_A, [...bin, "--session-id", SID_A])
    const other = startWorker(deps, "B1", SID_B, SLEEP)
    await until("report", () => existsSync(resultA))
    // A tick is synchronous, so a return with a live process shows no wait.
    runSupervisor(deps)
    expect(deps.store.get("A1")?.status.kind).toBe("done")
    expect(deps.store.get("B1")?.status.kind).toBe("running")

    const render = renderFor("ma-sub-agents-plugin", import.meta.dir)
    const pending = resumeAgent("A1", "check file B too", {
      store: deps.store,
      spawnDeps: realSpawnDeps(),
      agentBin: bin,
      leadSid: sessionId(LEAD),
      depth: 0,
      cwd: home,
      sessionsDir: sessions,
      defaultModel: "",
      newSid: () => sessionId(SID_A),
      now: () => new Date(),
      renderPrompt: render,
      resolveDefinition: (n) => resolveDefinition(n, render),
    })
    // Past the old kill limit of 500 ms. The continue still waits.
    await Bun.sleep(800)
    expect(alive(first)).toBe(true)
    expect(existsSync(join(home, "next"))).toBe(false)
    expect(deps.store.get("A1")?.status.kind).toBe("done")
    writeFileSync(join(sessions, `${SID_B}.result.json`), RESULT)
    runSupervisor(deps)
    expect(deps.store.get("B1")?.status.kind).toBe("done")

    writeFileSync(join(home, "release"), "")
    const resumed = await pending
    if (!resumed.ok) throw new Error(resumed.error)
    // A target switch right after the continue.
    writeFileSync(control, "switch\n")
    const next = resumed.value.lastPid ?? 0
    pids.push(next)
    await until("new run", () => existsSync(join(home, "next")))
    expect(readFileSync(join(home, "next"), "utf-8")).toBe("ended")
    expect(probe.exitCode?.(first)).toBe(0)
    // The late second report must not finish the new run.
    runSupervisor(deps)
    expect(deps.store.get("A1")?.status.kind).toBe("running")
    expect(existsSync(control)).toBe(true)
    expect(alive(next)).toBe(true)
    expect(alive(other)).toBe(true)
  }, 20_000)
})
