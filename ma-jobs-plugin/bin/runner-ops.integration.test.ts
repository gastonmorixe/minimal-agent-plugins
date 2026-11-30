/**
 * End-to-end tests of the detached runner (PROPOSAL 9.7 row
 * `bin/runner-ops.integration.test.ts`). They start the real `bin/runner.ts`
 * through `launchRunner` and check the sidecar and the log.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, describe, expect, test } from "bun:test"

import { launchRunner, type RunnerHandle } from "../lib/launch.ts"
import { readJobLog } from "../lib/log.ts"
import { buildRunnerEnv, parseSidecar, type RunnerSpec, type Sidecar } from "../lib/runner-core.ts"
import { killGroup } from "../lib/supervise.ts"

const dir = mkdtempSync(join(tmpdir(), "ma-jobs-runner-"))
const RUNNER = join(import.meta.dir, "runner.ts")
const started: RunnerHandle[] = []
let n = 0

afterAll(() => {
  for (const h of started) {
    const s = sidecar(h)
    if (s?.jobPid) killGroup(s.jobPid, "SIGKILL")
    killGroup(h.pid, "SIGKILL")
  }
  rmSync(dir, { recursive: true, force: true })
})

const paths = new Map<RunnerHandle, string>()

function sidecar(h: RunnerHandle): Sidecar | undefined {
  const p = paths.get(h)
  if (!p || !existsSync(p)) return undefined
  try {
    return parseSidecar(JSON.parse(readFileSync(p, "utf8")))
  } catch {
    return undefined
  }
}

function start(cmd: string, timeoutMs: number | null = null) {
  n++
  const id = `j${n}`
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin" }
  const spec: RunnerSpec = {
    id,
    argv: ["bash", "-c", cmd],
    cwd: dir,
    env,
    logPath: join(dir, `${id}.log`),
    statusPath: join(dir, `${id}.status.json`),
    timeoutMs,
  }
  const h = launchRunner(spec, {
    argv: [process.execPath, RUNNER],
    baseEnv: { PATH: env.PATH ?? "", MA_BG_COMMAND: "leak" },
  })
  started.push(h)
  paths.set(h, spec.statusPath)
  return { h, spec }
}

async function settled(h: RunnerHandle, ms = 8000): Promise<Sidecar | undefined> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    const s = sidecar(h)
    if (s && s.phase !== "running") return s
    await Bun.sleep(25)
  }
  return sidecar(h)
}

describe("detached runner", () => {
  test("a job exits: exited with code, log has the output, no runner env leak", async () => {
    const { h, spec } = start("echo hi; env | grep -c '^MA_' || true; exit 4")
    const s = await settled(h)
    expect(s?.phase).toBe("exited")
    expect(s?.exitCode).toBe(4)
    expect(s?.proto).toBe(1)
    expect(readJobLog(spec.logPath)).toBe("hi\n0\n")
    h.closeStdin()
  })

  test("the timeout op extends the deadline", async () => {
    const { h } = start("sleep 0.6; echo done", 200)
    h.setDeadline(3000)
    const s = await settled(h)
    expect(s?.phase).toBe("exited")
    expect(s?.exitCode).toBe(0)
    h.closeStdin()
  })

  test("the timeout op shortens the deadline", async () => {
    const { h } = start("sleep 30", null)
    await Bun.sleep(200)
    expect(sidecar(h)?.phase).toBe("running")
    h.setDeadline(100)
    const s = await settled(h)
    expect(s?.phase).toBe("timedout")
    expect(s?.timeoutMs).toBe(100)
    h.closeStdin()
  })

  test("a partial line and an unknown op are ignored, the stop op stops", async () => {
    n++
    const id = `j${n}`
    const spec: RunnerSpec = {
      id,
      argv: ["bash", "-c", "sleep 30"],
      cwd: dir,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      logPath: join(dir, `${id}.log`),
      statusPath: join(dir, `${id}.status.json`),
      timeoutMs: 300,
    }
    const proc = Bun.spawn([process.execPath, RUNNER], {
      env: buildRunnerEnv({ PATH: spec.env.PATH ?? "" }, spec),
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    })
    const h: RunnerHandle = {
      pid: proc.pid,
      exited: proc.exited,
      setDeadline: () => undefined,
      stop: () => undefined,
      closeStdin: () => {
        void proc.stdin.end()
      },
    }
    started.push(h)
    paths.set(h, spec.statusPath)
    // An unknown op, a broken line, and the first half of a timeout op.
    void proc.stdin.write('{"op":"dance"}\nnot json\n{"op":"timeout",')
    void proc.stdin.flush()
    await Bun.sleep(150)
    // The second half arrives: the deadline moves from 300 ms to 60 s.
    void proc.stdin.write('"ms":60000}\n')
    void proc.stdin.flush()
    await Bun.sleep(400)
    expect(sidecar(h)?.phase).toBe("running")
    void proc.stdin.write('{"op":"stop","reason":"by test"}\n')
    void proc.stdin.flush()
    const s = await settled(h)
    expect(s?.phase).toBe("stopped")
    expect(s?.reason).toBe("by test")
    void proc.stdin.end()
  })

  test("EOF stops a running job", async () => {
    const { h } = start("sleep 30", null)
    await Bun.sleep(250)
    h.closeStdin()
    const s = await settled(h)
    expect(s?.phase).toBe("stopped")
    expect(s?.reason).toBe("harness exited (stdin closed)")
  })

  test("leader exit before EOF records exited (settle race)", async () => {
    const { h } = start("true", null)
    h.closeStdin()
    const s = await settled(h)
    expect(s?.phase).toBe("exited")
    expect(s?.exitCode).toBe(0)
  })
})
