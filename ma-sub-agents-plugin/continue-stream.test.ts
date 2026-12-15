/**
 * A continue of a worker whose old stream ended must not be killed on the
 * first supervisor tick (S1 F10, 4.3 Parts 1, 3 and 4). The reader is primed
 * on the old stream, and the launcher stub creates the new stream file, as
 * `realSpawnDeps` does. Tests R1, R1b, R2, R3, R6.
 *
 * @module sub-agents/continue-stream.test
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { renderFor } from "../tests/support/prompt-render.ts"

import { resolveDefinition } from "./lib/library.ts"
import { resumeAgent, type ServiceDeps } from "./lib/service.ts"
import { realProbeDeps } from "./lib/spawn.ts"
import { SubagentStore } from "./lib/store.ts"
import { parseStream, streamEnded, streamReader } from "./lib/stream.ts"
import { runSupervisor } from "./lib/supervisor-shell.ts"
import { type SubagentRecord, type SubagentStatus, sessionId, subagentId } from "./lib/types.ts"

const testRender = renderFor("ma-sub-agents-plugin", import.meta.dir)
const LEAD = sessionId("ba0ad20f-1111-4111-8111-111111111111")
const CHILD = sessionId("9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978")
const NOW = "2026-11-27T12:00:00.000Z"
const NOW_MS = Date.parse(NOW)

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "subagents-continue-"))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function makeRec(
  id: string,
  status: SubagentStatus,
  extra?: Partial<SubagentRecord>,
): SubagentRecord {
  return {
    id: subagentId(id),
    sid: CHILD,
    label: "worker",
    type: "worker",
    model: "claude-sonnet-4-6",
    task: "test task",
    isolation: "fresh",
    workspace: "inherit-cwd",
    spawnedAt: "2026-11-27T11:50:00.000Z",
    status,
    depth: 1,
    leadSid: LEAD,
    ...extra,
  }
}

function makeServiceDeps(
  launched: { argv: readonly string[]; env: Record<string, string> }[],
  overrides: Partial<ServiceDeps> = {},
): ServiceDeps {
  return {
    store: new SubagentStore(LEAD, { dir }),
    spawnDeps: {
      launch: (argv, opts) => {
        launched.push({ argv, env: opts.env })
        return 8000 + launched.length
      },
    },
    agentBin: ["minimal-agent"],
    leadSid: LEAD,
    depth: 0,
    cwd: dir,
    sessionsDir: dir,
    defaultModel: "claude-sonnet-4-6",
    newSid: () => CHILD,
    now: () => new Date(NOW),
    renderPrompt: testRender,
    resolveDefinition: (name) => resolveDefinition(name, testRender),
    ...overrides,
  }
}

describe("continue of a worker whose old stream ended (S1 F10)", () => {
  const sEnv = (seq: number, ts: number) => `"sessionId":"${CHILD}","seq":${seq},"ts":${ts}`
  /** An old run that ended: its `result` line makes `streamEnded` true. */
  const OLD_RUN = `${[
    `{"type":"session_started","sessionId":"${CHILD}","resumedFrom":null,"model":"claude-sonnet-4-6","seq":0,"ts":1000}`,
    `{"type":"turn_started","turn":1,${sEnv(1, 1005)}}`,
    `{"type":"turn_completed","turn":1,"stopReason":"end_turn","usage":{"inputTokens":5,"outputTokens":50},${sEnv(2, 1100)}}`,
    `{"type":"run_finished","outcome":"completed",${sEnv(3, 1101)}}`,
    `{"type":"result","text":"Old answer.","outcome":"completed","durationMs":101,${sEnv(4, 1102)}}`,
  ].join("\n")}\n`
  const START = `{"type":"session_started","sessionId":"${CHILD}","resumedFrom":null,"seq":0,"ts":${NOW_MS - 2000}}\n`
  /** A new run of exactly `bytes` bytes (at least START): `session_started`, then one padded notice. */
  const newRun = (bytes: number): string => {
    if (bytes === 0) return ""
    const open = `{"type":"notice","notice":{"message":"`
    const close = `"},${sEnv(1, NOW_MS - 1000)}}\n`
    const pad = bytes - START.length - open.length - close.length
    if (pad < 0) throw new Error("test setup: size too small")
    return `${START}${open}${"x".repeat(pad)}${close}`
  }

  /**
   * Arrange the production order: the old stream is on disk, the SAME reader
   * read it (primed offset), then `resumeAgent` moves it aside and the stub
   * creates the new file (0 bytes, as `realSpawnDeps` does), then `newText`
   * is written before the first tick. Act: one supervisor tick, pid alive.
   */
  async function continueThenTick(
    newText: string,
    opts: { maxTokens?: number; transcriptOutput?: number } = {},
  ) {
    const streamPath = join(dir, `${CHILD}.stream.ndjson`)
    writeFileSync(streamPath, OLD_RUN)
    if (opts.transcriptOutput !== undefined) {
      const line = { kind: "assistant", content: [{ type: "text", text: "old" }] }
      writeFileSync(
        join(dir, `${CHILD}.jsonl`),
        `${JSON.stringify({ ...line, usage: { input_tokens: 10, output_tokens: opts.transcriptOutput } })}\n`,
      )
    }
    const readStream = streamReader()
    expect(streamEnded(readStream(streamPath) ?? parseStream(""))).toBe(true)

    const launched: { argv: readonly string[]; env: Record<string, string> }[] = []
    const deps = makeServiceDeps(launched, {
      spawnDeps: {
        launch: (argv, o) => {
          launched.push({ argv, env: o.env })
          if (o.streamPath) writeFileSync(o.streamPath, newText, { flag: "a" })
          return 8101
        },
      },
    })
    const budget = opts.maxTokens !== undefined ? { budget: { maxTokens: opts.maxTokens } } : {}
    deps.store.upsert(
      makeRec(
        "A1",
        { kind: "done", endedAt: NOW, result: { short: "old", tokens: 1, tools: 1 } },
        budget,
      ),
    )
    const res = await resumeAgent("A1", "check file B too", deps)
    expect(res.ok).toBe(true)

    const killed: number[] = []
    const emitted: { channel: string; payload: unknown }[] = []
    runSupervisor({
      store: deps.store,
      probeDeps: {
        pidAlive: () => true,
        readResult: () => undefined,
        readProgress: realProbeDeps().readProgress,
        readFinalText: () => "Old answer.",
        readStream,
      },
      emit: (channel, payload) => emitted.push({ channel, payload }),
      kill: (pid) => killed.push(pid),
      stopAfterFlush: (pid) => killed.push(pid),
      terminate: (pid) => killed.push(pid),
      sessionsDir: dir,
      leadSid: LEAD,
      now: () => new Date(NOW),
      tick: 1,
      ansi: false,
    })
    return { rec: deps.store.get("A1"), killed, streamPath }
  }

  it("R1: a new 0-byte stream keeps the resumed worker running on the first tick", async () => {
    const { rec, killed, streamPath } = await continueThenTick(newRun(0))
    expect(rec?.status.kind).toBe("running")
    expect(killed).toEqual([])
    expect(readFileSync(join(dir, `${CHILD}.stream.1.ndjson`), "utf-8")).toBe(OLD_RUN)
    expect(readFileSync(streamPath, "utf-8")).toBe("")
  })

  it("R1b: a new stream of the SAME size as the old one keeps it running", async () => {
    const { rec, killed } = await continueThenTick(newRun(OLD_RUN.length))
    expect(rec?.status.kind).toBe("running")
    expect(killed).toEqual([])
  })

  it("R1b: a new stream LARGER than the old one keeps it running", async () => {
    const { rec, killed } = await continueThenTick(newRun(OLD_RUN.length + 200))
    expect(rec?.status.kind).toBe("running")
    expect(killed).toEqual([])
  })

  it("R2: a new stream SMALLER than the old one keeps it running", async () => {
    const { rec, killed } = await continueThenTick(START)
    expect(rec?.status.kind).toBe("running")
    expect(killed).toEqual([])
  })

  it("R3: the progress of the first tick is of the new run only", async () => {
    const { rec } = await continueThenTick(newRun(OLD_RUN.length + 200))
    expect(rec?.status.kind).toBe("running")
    if (rec?.status.kind === "running") expect(rec.status.progress.output ?? 0).toBe(0)
  })

  it("R6: maxTokens counts from the new run, not the transcript total", async () => {
    const { rec, killed } = await continueThenTick(newRun(0), {
      maxTokens: 1000,
      transcriptOutput: 5000,
    })
    expect(rec?.status.kind).toBe("running")
    expect(killed).toEqual([])
  })
})
