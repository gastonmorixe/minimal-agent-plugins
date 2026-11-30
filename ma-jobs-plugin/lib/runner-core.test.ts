import { describe, expect, test } from "bun:test"

import {
  buildRunnerEnv,
  encodeOp,
  OpLineReader,
  outcomeSidecar,
  parseOpLine,
  parseRunnerSpec,
  parseSidecar,
  RUNNER_PROTOCOL,
  RUNNER_SPEC_ENV,
  type RunnerSpec,
  stripRunnerEnv,
} from "./runner-core.ts"
import type { ProcessOutcome } from "./supervise.ts"

const spec: RunnerSpec = {
  id: "j1",
  argv: ["bash", "-c", "echo hi"],
  cwd: "/tmp",
  env: { PATH: "/bin", MA_BG_COMMAND: "leak", MA_JOBS_X: "leak", TERM: "dumb" },
  logPath: "/tmp/j1.log",
  statusPath: "/tmp/j1.status.json",
  timeoutMs: 1000,
}

describe("runner spec", () => {
  test("round trip through the env, runner keys never reach the job", () => {
    const env = buildRunnerEnv({ HOME: "/h", MA_BG_JOB_ID: "old" }, spec)
    expect(env.MA_BG_JOB_ID).toBeUndefined()
    const parsed = parseRunnerSpec(env)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.value.argv).toEqual(["bash", "-c", "echo hi"])
    expect(parsed.value.env).toEqual({ PATH: "/bin", TERM: "dumb" })
    expect(stripRunnerEnv({ MA_BG_A: "1", B: "2" })).toEqual({ B: "2" })
  })

  test("bad specs are refused", () => {
    expect(parseRunnerSpec({}).ok).toBe(false)
    expect(parseRunnerSpec({ [RUNNER_SPEC_ENV]: "{" }).ok).toBe(false)
    expect(parseRunnerSpec({ [RUNNER_SPEC_ENV]: JSON.stringify({ ...spec, argv: [] }) }).ok).toBe(
      false,
    )
    expect(
      parseRunnerSpec({ [RUNNER_SPEC_ENV]: JSON.stringify({ ...spec, timeoutMs: -1 }) }).ok,
    ).toBe(false)
    expect(
      parseRunnerSpec({ [RUNNER_SPEC_ENV]: JSON.stringify({ ...spec, timeoutMs: null }) }).ok,
    ).toBe(true)
  })
})

describe("stdin ops", () => {
  test("timeout and stop ops parse, unknown and broken lines are ignored", () => {
    expect(parseOpLine('{"op":"timeout","ms":500}')).toEqual({ op: "timeout", ms: 500 })
    expect(parseOpLine('{"op":"timeout","ms":"infinite"}')).toEqual({ op: "timeout", ms: null })
    expect(parseOpLine('{"op":"timeout","ms":null}')).toEqual({ op: "timeout", ms: null })
    expect(parseOpLine('{"op":"stop"}')).toEqual({ op: "stop" })
    expect(parseOpLine('{"op":"dance"}')).toBeUndefined()
    expect(parseOpLine('{"op":"timeout","ms":-1}')).toBeUndefined()
    expect(parseOpLine("not json")).toBeUndefined()
    expect(encodeOp({ op: "timeout", ms: 5 })).toBe('{"op":"timeout","ms":5}\n')
  })

  test("a partial line waits for its newline", () => {
    const r = new OpLineReader()
    expect(r.push('{"op":"time')).toEqual([])
    expect(r.push('out","ms":7}\n{"op":"x"}\n{"op":"st')).toEqual([{ op: "timeout", ms: 7 }])
    expect(r.push('op"}\n')).toEqual([{ op: "stop" }])
  })
})

describe("sidecar", () => {
  const base = { id: "j1", runnerPid: 10, jobPid: 11, startedAt: 1 }
  const o = (end: ProcessOutcome["end"], extra: Partial<ProcessOutcome> = {}): ProcessOutcome => ({
    kind: "process",
    end,
    exitCode: null,
    signal: null,
    stdout: "",
    stderr: "",
    tail: "",
    tailWrapped: false,
    bytes: 3,
    timeoutMs: 100,
    promoted: false,
    startedAt: 1,
    endedAt: 2,
    ...extra,
  })

  test("outcomes map to phases, with the protocol version", () => {
    const ex = outcomeSidecar(base, o("exited", { exitCode: 0 }))
    expect(ex.phase).toBe("exited")
    expect(ex.proto).toBe(RUNNER_PROTOCOL)
    expect(outcomeSidecar(base, o("timedout")).phase).toBe("timedout")
    expect(outcomeSidecar(base, o("stopped", { reason: "r" })).reason).toBe("r")
    expect(outcomeSidecar(base, o("capped")).reason).toBe("output_cap")
    expect(outcomeSidecar(base, o("failed", { error: "e", errno: "EAGAIN" })).errno).toBe("EAGAIN")
    expect(parseSidecar(JSON.parse(JSON.stringify(ex)))?.phase).toBe("exited")
    expect(parseSidecar({ v: 1, id: "j1", phase: "running" })).toBeUndefined()
  })
})
