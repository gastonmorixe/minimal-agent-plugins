/**
 * Tests for a worker whose run returned `failed` (the repeat breaker, or a
 * `tool.didBatch` halt). The CLI writes `error`, `run_finished: failed` and
 * `result: failed`, and exits with code 1. An older CLI exits with code 0.
 * In both cases the lead must read the reason, not "exited with code 1", and a
 * result that the worker reported before must win. No process and no network.
 *
 * @module sub-agents/lib/failed-run.test
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import agentResult from "../handlers/agent_result.ts"

import type { TUIContext } from "./host-types.ts"
import { resetLeadOutbox } from "./lead-outbox.ts"
import { SubagentStore } from "./store.ts"
import { parseStream } from "./stream.ts"
import { runSupervisor } from "./supervisor-shell.ts"
import { type ResultDigest, type SubagentStatus, sessionId, subagentId } from "./types.ts"

const LEAD = "ba0ad20f-1111-4111-8111-111111111111"
const NOW_MS = Date.parse("2026-05-30T12:00:00.000Z")
const STARTED = new Date(NOW_MS - 120_000).toISOString()
const REPORTED: ResultDigest = { short: "reported before the failure", tokens: 10, tools: 2 }

const REPEATED = {
  line: {
    type: "error",
    message: "The tool Read failed 4 times with the same input. The turn stopped.",
    code: "repeated_tool_error",
    recoverable: true,
  },
  reason: "The tool Read failed 4 times with the same input. The turn stopped.",
}
const HALTED = {
  line: {
    type: "error",
    message: "",
    error: {
      kind: "LifecycleDeniedError",
      fields: { hook: "tool.didBatch", reason: "tests fail" },
    },
  },
  reason: "tool.didBatch hook denied: tests fail",
}

let home: string
let store: SubagentStore

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "subagents-failed-"))
  mkdirSync(join(home, "sessions"), { recursive: true })
  store = new SubagentStore(LEAD, { dir: join(home, "sessions") })
  resetLeadOutbox()
  store.upsert({
    id: subagentId("A1"),
    sid: sessionId("9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978"),
    label: "worker",
    type: "worker",
    model: "m",
    task: "t",
    isolation: "fresh",
    workspace: "inherit-cwd",
    spawnedAt: STARTED,
    status: { kind: "running", pid: 4242, startedAt: STARTED, progress: { tools: 0, tokens: 0 } },
    depth: 1,
    leadSid: sessionId(LEAD),
  })
})
afterEach(() => {
  resetLeadOutbox()
  rmSync(home, { recursive: true, force: true })
})

/** The stream of a run that ends with `outcome`, after the `error` line (if any). */
function stream(error: object | undefined, outcome = "failed"): string {
  return [
    { type: "session_started", model: "m" },
    { type: "turn_started", turn: 1 },
    { type: "item_completed", itemType: "text", text: "half an answer" },
    ...(error ? [error] : []),
    { type: "run_finished", outcome },
    { type: "result", outcome, text: "half an answer" },
  ]
    .map((l) => `${JSON.stringify(l)}\n`)
    .join("")
}

interface World {
  readonly alive?: boolean
  readonly exit?: number
  readonly stream: string
  readonly reported?: ResultDigest
}

/** One supervisor pass over the fake world. Gives the status and the digest. */
function pass(world: World): { status: SubagentStatus; digest: string } {
  const digests: string[] = []
  runSupervisor({
    store,
    probeDeps: {
      pidAlive: () => world.alive ?? false,
      exitCode: () => world.exit,
      readStream: () => parseStream(world.stream),
      readResult: () => world.reported,
    },
    emit: (channel, payload) => {
      if (channel === "prompt.inject") digests.push((payload as { text: string }).text)
    },
    kill: () => {},
    deliverByInject: true,
    sessionsDir: join(home, "sessions"),
    leadSid: LEAD,
    now: () => new Date(NOW_MS),
    tick: 0,
    ansi: false,
  })
  const status = store.get("A1")?.status
  if (!status) throw new Error("no record")
  return { status, digest: digests.join("\n") }
}

for (const [name, cause] of [
  ["repeated_tool_error", REPEATED],
  ["a tool.didBatch halt", HALTED],
] as const) {
  describe(`a worker run that failed: ${name}`, () => {
    for (const world of [{ exit: 1 }, { exit: 0 }, {}, { alive: true }]) {
      it(`${JSON.stringify(world)}: failed, with the reason`, () => {
        const { status, digest } = pass({ ...world, stream: stream(cause.line) })
        expect(status.kind === "failed" && status.error).toBe(cause.reason)
        expect(digest).toContain("Sub-agent A1 (worker) failed: ")
        expect(digest).toContain(cause.reason.replace(/\.$/, ""))
      })
    }

    for (const world of [{ exit: 1 }, { exit: 0 }, { alive: true }]) {
      it(`${JSON.stringify(world)}: a result reported before wins`, () => {
        const { status } = pass({ ...world, stream: stream(cause.line), reported: REPORTED })
        expect(status.kind === "done" && status.result.short).toBe(REPORTED.short)
      })
    }
  })
}

it("SubAgentsAgentResult gives the reason to the lead", async () => {
  pass({ exit: 1, stream: stream(REPEATED.line) })
  const res = await agentResult({
    trigger: { type: "tool", input: { id: "A1" } },
    env: { MINIMAL_AGENT_HOME: home },
    agent: { sessionId: LEAD },
  } as unknown as TUIContext)
  expect(res.content).toContain(`failed: ${REPEATED.reason}`)
})

describe("controls", () => {
  it("a reported result and a completed run: done", () => {
    const world = { exit: 0, stream: stream(undefined, "completed"), reported: REPORTED }
    expect(pass(world).status.kind).toBe("done")
  })

  it("exit 1 after a completed run keeps its present text", () => {
    const { status } = pass({ exit: 1, stream: stream(undefined, "completed") })
    expect(status.kind === "failed" && status.error).toBe("exited with code 1")
  })

  for (const exit of [2, 137, 143]) {
    it(`exit ${exit} after a failed run keeps its present text, with a result too`, () => {
      const { status } = pass({ exit, stream: stream(REPEATED.line), reported: REPORTED })
      expect(status.kind === "failed" && status.error).toBe(`exited with code ${exit}`)
    })
  }
})
