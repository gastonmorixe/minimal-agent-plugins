/**
 * Tests for a worker whose `result` line has the outcome `truncated`, with no
 * reported result: the output limit or a stop signal ended the run before the
 * answer was complete. The lead must not read `done`. No process and no
 * network: the pid, the exit code, the stream and the sentinel are fakes.
 *
 * @module sub-agents/lib/truncated-answer.test
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import agentResult from "../handlers/agent_result.ts"

import type { TUIContext } from "./host-types.ts"
import { resetLeadOutbox } from "./lead-outbox.ts"
import type { ProbeDeps } from "./spawn.ts"
import { SubagentStore } from "./store.ts"
import { parseStream } from "./stream.ts"
import { runSupervisor } from "./supervisor-shell.ts"
import {
  type ResultDigest,
  SALVAGE_MAX_CHARS,
  type SubagentRecord,
  type SubagentStatus,
  sessionId,
  subagentId,
} from "./types.ts"

const LEAD = "ba0ad20f-1111-4111-8111-111111111111"
const NOW_MS = Date.parse("2026-05-30T12:00:00.000Z")
const LIMIT = "the answer was cut at the output limit"
const STOPPED = "the run was stopped before its answer was complete"
const CUT = "the model stream was cut before the answer was complete"
const EARLIER = "The text is from an earlier reply"

let home: string
let store: SubagentStore

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "subagents-truncated-"))
  mkdirSync(join(home, "sessions"), { recursive: true })
  store = new SubagentStore(LEAD, { dir: join(home, "sessions") })
  resetLeadOutbox()
})
afterEach(() => {
  resetLeadOutbox()
  rmSync(home, { recursive: true, force: true })
})

function addWorker(extra: Partial<SubagentRecord> = {}): void {
  const at = new Date(NOW_MS - 120_000).toISOString()
  store.upsert({
    id: subagentId("A1"),
    sid: sessionId("9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978"),
    label: "worker",
    type: "worker",
    model: "m",
    task: "t",
    isolation: "fresh",
    workspace: "inherit-cwd",
    spawnedAt: at,
    status: { kind: "running", pid: 4242, startedAt: at, progress: { tools: 0, tokens: 0 } },
    depth: 1,
    leadSid: sessionId(LEAD),
    ...extra,
  })
}

const start = (turn: number) => ({ type: "turn_started", turn })
const text = (value: string) => ({ type: "item_completed", itemType: "text", text: value })
const done = (stopReason: string) => ({
  type: "turn_completed",
  stopReason,
  usage: { inputTokens: 5, outputTokens: 7 },
})
const notice = (kind: string) => ({ type: "notice", notice: { kind, severity: "warn", cap: 5 } })
const end = (value: string, more: object = {}) => [
  { type: "run_finished", outcome: "truncated" },
  { type: "result", outcome: "truncated", text: value, stopReason: null, ...more },
]

/** The output limit ended the answer, after a tool round. */
const LIMIT_RUN = [
  start(1),
  text("LET ME READ."),
  done("tool_use"),
  start(2),
  text("HALF AN ANS"),
  notice("max_tokens_capped"),
  ...end("HALF AN ANS", { stopReason: "tool_use" }),
]
/** A SIGTERM ended the run, and the final short turn gave some text. */
const STOPPED_RUN = [start(1), text("WRAP"), done("end_turn"), ...end("WRAP")]

interface World extends Partial<ProbeDeps> {
  readonly alive?: boolean
  readonly exit?: number
  readonly lines: readonly object[]
  readonly reported?: ResultDigest
}

/** One supervisor pass over the fake world. */
function pass(world: World, nowMs = NOW_MS) {
  const { alive = false, exit, lines, reported, ...over } = world
  const digests: string[] = []
  const killed: number[] = []
  const tasks: Record<string, unknown>[] = []
  runSupervisor({
    store,
    probeDeps: {
      pidAlive: () => alive,
      exitCode: () => exit,
      readStream: () => parseStream(lines.map((l) => `${JSON.stringify(l)}\n`).join("")),
      readResult: () => reported,
      ...over,
    },
    emit: (channel, payload) => {
      if (channel === "prompt.inject") digests.push((payload as { text: string }).text)
      if (channel === "subagent.taskUpdate") tasks.push(payload as Record<string, unknown>)
    },
    kill: (pid) => killed.push(pid),
    deliverByInject: true,
    sessionsDir: join(home, "sessions"),
    leadSid: LEAD,
    now: () => new Date(nowMs),
    tick: 0,
    ansi: false,
  })
  const status = store.get("A1")?.status
  if (!status) throw new Error("no record")
  return { status, digest: digests.join("\n"), killed, tasks }
}

function incomplete(s: SubagentStatus): Extract<SubagentStatus, { kind: "incomplete" }> {
  if (s.kind !== "incomplete") throw new Error(`expected incomplete, got ${s.kind}`)
  return s
}

const readResult = async (): Promise<string> => {
  const res = await agentResult({
    trigger: { type: "tool", input: { id: "A1" } },
    env: { MINIMAL_AGENT_HOME: home },
    agent: { sessionId: LEAD },
  } as unknown as TUIContext)
  return res.content
}

describe("a truncated run with no reported result is incomplete, not done", () => {
  for (const [name, world] of [
    ["exit 0", { exit: 0 }],
    ["an unknown exit code", {}],
    ["the process still lives", { alive: true }],
  ] as const) {
    it(`the output limit, ${name}`, () => {
      addWorker()
      const out = pass({ ...world, lines: LIMIT_RUN })
      const st = incomplete(out.status)
      expect(st.reason).toBe(LIMIT)
      expect(st.salvage).toBe("HALF AN ANS")
      expect(st.output).toBe(7)
      expect(out.killed).toEqual("alive" in world ? [4242] : [])
    })
  }

  for (const alive of [false, true]) {
    it(`a stop signal that the lead did not send (alive: ${alive})`, () => {
      addWorker()
      const st = incomplete(pass({ alive, lines: STOPPED_RUN }).status)
      expect(st.reason).toBe(STOPPED)
      expect(st.salvage).toBe("WRAP")
    })
  }

  it("the output limit with no notice: the stop reason of the result line tells it", () => {
    addWorker()
    const lines = [start(1), text("HALF"), ...end("HALF", { stopReason: "max_tokens" })]
    expect(incomplete(pass({ lines }).status).reason).toBe(LIMIT)
  })

  it("a cut stream from an older CLI, with no reason field", () => {
    addWorker()
    // The stop reason is of an earlier turn, so the notice wins.
    const last = end("HALF", { stopReason: "max_tokens" })
    const lines = [start(1), text("HALF"), notice("stream_interrupted_capped"), ...last]
    expect(incomplete(pass({ lines }).status).reason).toBe(CUT)
  })

  it("the final reply has no text: the reason says that the text is from an earlier reply", () => {
    addWorker()
    const lines = [
      start(1),
      text("LET ME READ."),
      done("tool_use"),
      start(2),
      notice("max_tokens_capped"),
      ...end(""),
    ]
    const st = incomplete(pass({ lines }).status)
    expect(st.reason).toBe(`${LIMIT}. ${EARLIER}`)
    expect(st.salvage).toBe("LET ME READ.")
  })

  it("no text at all: the reason is the cause, and there is no salvage", () => {
    addWorker()
    const st = incomplete(pass({ exit: 0, lines: [start(1), ...end("")] }).status)
    expect(st.reason).toBe(STOPPED)
    expect(st.salvage).toBeUndefined()
  })

  it("a missing contracted file: the reason has the file and the cause", () => {
    addWorker({ expectArtifacts: ["/out.md"] })
    const { status } = pass({ lines: LIMIT_RUN, missingArtifacts: (p) => [...p] })
    const st = incomplete(status)
    expect(st.reason).toBe(`missing 1/1 required artifact(s): /out.md. Also, ${LIMIT}`)
    expect(st.salvage).toBe("HALF AN ANS")
  })

  it("the contracted file is there: still incomplete", () => {
    addWorker({ expectArtifacts: ["/out.md"] })
    const { status } = pass({ lines: LIMIT_RUN, missingArtifacts: () => [] })
    expect(incomplete(status).reason).toBe(LIMIT)
  })

  it("a linked task is canceled, not done", () => {
    addWorker({ taskId: "7" })
    const { tasks, digest } = pass({ lines: LIMIT_RUN })
    expect(tasks).toEqual([
      { taskId: "7", status: "canceled", reason: `incomplete: ${LIMIT}`, bySubagent: "A1" },
    ])
    expect(digest).toContain("Linked task 7 was automatically canceled")
  })
})

describe("what the lead reads", () => {
  it("the digest and SubAgentsAgentResult name the cause and give the text", async () => {
    addWorker()
    const { digest } = pass({ lines: LIMIT_RUN })
    expect(digest).toContain(`Sub-agent A1 (worker) finished INCOMPLETE: ${LIMIT}. Not a clean`)
    const content = await readResult()
    expect(content).toContain(`finished INCOMPLETE: ${LIMIT}`)
    expect(content).toContain("not verified")
    expect(content).toContain("--- salvaged findings ---\nHALF AN ANS")
    expect(content).not.toContain("it reported that it could not finish")
  })

  it("control: a worker that reported incomplete keeps its text", async () => {
    addWorker()
    pass({ lines: LIMIT_RUN, reported: { short: "half", tokens: 0, tools: 0, incomplete: true } })
    const content = await readResult()
    expect(content).toContain("finished INCOMPLETE: it reported that it could not finish")
    expect(content).toContain("--- its summary ---\nhalf")
  })
})

describe("controls", () => {
  for (const alive of [false, true]) {
    it(`a reported result wins (alive: ${alive})`, () => {
      addWorker()
      const reported = { short: "reported", tokens: 1, tools: 1 }
      const { status } = pass({ alive, lines: LIMIT_RUN, reported })
      expect(status.kind === "done" && status.result.short).toBe("reported")
    })
  }

  it("a known exit code 143 stays failed", () => {
    addWorker()
    const { status } = pass({ exit: 143, lines: STOPPED_RUN })
    expect(status.kind === "failed" && status.error).toBe("exited with code 143")
  })

  it("the grace after a limit of the lead stays failed", () => {
    addWorker({ budget: { deadlineSec: 60 } })
    expect(pass({ alive: true, lines: [start(1)] }).status.kind).toBe("running")
    const { status } = pass({ lines: STOPPED_RUN }, NOW_MS + 5000)
    expect(status.kind === "failed" && status.error).toBe("timed out (budget deadline exceeded)")
  })

  it("a completed run is done, also after a turn that the output limit ended", () => {
    addWorker()
    const lines = [
      ...LIMIT_RUN.slice(0, -1),
      start(3),
      text("FULL"),
      done("end_turn"),
      { type: "run_finished", outcome: "completed" },
      { type: "result", outcome: "completed", text: "FULL", stopReason: "end_turn" },
    ]
    const { status } = pass({ lines })
    expect(status.kind === "done" && status.result.short).toBe("FULL")
  })

  it("a new turn drops the limit of an earlier turn", () => {
    addWorker()
    const lines = [...LIMIT_RUN.slice(0, -1), start(3), text("WRAP"), ...end("WRAP")]
    expect(incomplete(pass({ lines }).status).reason).toBe(STOPPED)
  })

  it("a result line with no outcome stays failed", () => {
    addWorker()
    expect(pass({ lines: [start(1), { type: "result", text: "x" }] }).status.kind).toBe("failed")
  })
})

describe("the result line names why the last reply is not complete", () => {
  const PAUSED = "the provider paused the turn before the answer was complete"
  const GENERAL = "the run ended before its answer was complete"
  const REASONS = [
    ["response_incomplete", "the provider ended the reply before it was complete"],
    ["pause_turn", PAUSED],
    [
      "context_window_exceeded",
      "the context window of the model was full before the answer was complete",
    ],
    ["a_new_reason", `${GENERAL} (a_new_reason)`],
    ["Free text with a secret", GENERAL],
  ] as const
  const WORLDS = [
    ["exit 1", { exit: 1 }],
    ["an unknown exit code", {}],
    ["the process still lives", { alive: true }],
  ] as const
  const REPORTED: ResultDigest = { short: "reported", tokens: 1, tools: 1 }

  /** A continued reply at the output limit, a tool round, then the incomplete reply. */
  const incompleteRun = (reason: string, value = "HALF AN ANS") => [
    start(1),
    text("PIECE, "),
    { type: "notice", notice: { kind: "max_tokens_continuing", attempt: 1, cap: 5 } },
    start(2),
    text("LET ME READ."),
    done("tool_use"),
    start(3),
    ...(value ? [text(value)] : []),
    done("error"),
    { type: "notice", notice: { kind: "reply_incomplete", reason, detail: null } },
    ...end(value, { truncatedReason: reason, stopReason: "error" }),
  ]

  for (const [reason, cause] of REASONS) {
    for (const [name, world] of WORLDS) {
      it(`${reason}, ${name}: incomplete, with the cause and the text`, () => {
        addWorker({ taskId: "7" })
        const out = pass({ ...world, lines: incompleteRun(reason) })
        const st = incomplete(out.status)
        expect(st.reason).toBe(cause)
        expect(st.salvage).toBe("HALF AN ANS")
        expect(st.output).toBe(14)
        expect(out.tasks.map((t) => t.status)).toEqual(["canceled"])
        expect(out.killed).toEqual("alive" in world ? [4242] : [])
      })
    }
  }

  for (const [name, world] of WORLDS) {
    it(`${name}: a reported result wins`, () => {
      addWorker({ taskId: "7" })
      const lines = incompleteRun("pause_turn")
      const { status, tasks } = pass({ ...world, lines, reported: REPORTED })
      expect(status.kind === "done" && status.result.short).toBe("reported")
      expect(tasks.map((t) => t.status)).toEqual(["done"])
    })

    it(`${name}: a worker that reported incomplete keeps its own reason`, () => {
      addWorker()
      const reported = { ...REPORTED, incomplete: true }
      const { status } = pass({ ...world, lines: incompleteRun("pause_turn"), reported })
      expect(incomplete(status).reason).toBe("worker reported it could not finish")
    })

    it(`${name}: no text in the last reply, and a log line is not the cause`, () => {
      addWorker()
      const lines = [start(1), ...end("", { truncatedReason: "pause_turn" })]
      const st = incomplete(pass({ ...world, lines, readCrash: () => "Error: noise" }).status)
      expect(st.reason).toBe(PAUSED)
      expect(st.salvage).toBeUndefined()
    })

    it(`${name}: the text of an earlier reply is marked`, () => {
      addWorker()
      const st = incomplete(pass({ ...world, lines: incompleteRun("pause_turn", "") }).status)
      expect(st.reason).toBe(`${PAUSED}. ${EARLIER}`)
      // The reply before the tool call continues the first piece, so both are in it.
      expect(st.salvage).toBe("PIECE, LET ME READ.")
    })

    it(`${name}: a missing contracted file is named, with the cause`, () => {
      addWorker({ expectArtifacts: ["/out.md"] })
      const lines = incompleteRun("pause_turn")
      const st = incomplete(pass({ ...world, lines, missingArtifacts: (p) => [...p] }).status)
      expect(st.reason).toBe(`missing 1/1 required artifact(s): /out.md. Also, ${PAUSED}`)
      expect(st.salvage).toBe("HALF AN ANS")
    })

    it(`${name}: the run ended, so a turn limit or a deadline is not the cause`, () => {
      addWorker({ budget: { maxTurns: 2, deadlineSec: 60 } })
      const { status } = pass({ ...world, lines: incompleteRun("pause_turn") })
      expect(incomplete(status).reason).toBe(PAUSED)
    })
  }

  for (const exit of [2, 137, 143]) {
    it(`exit ${exit} is a crash or a stop, also with a reported result`, () => {
      for (const reported of [undefined, REPORTED]) {
        addWorker()
        const world = { exit, lines: incompleteRun("pause_turn"), ...(reported && { reported }) }
        const { status } = pass(world)
        expect(status.kind === "failed" && status.error).toBe(`exited with code ${exit}`)
      }
    })
  }

  it("the reason of a completed run does not count", () => {
    addWorker()
    const last = { type: "result", outcome: "completed", text: "FULL", truncatedReason: "x" }
    const { status } = pass({ exit: 0, lines: [start(1), text("FULL"), last] })
    expect(status.kind === "done" && status.result.short).toBe("FULL")
  })

  // Artificial: core and the CLI send no such pair. After one of these notices, the line
  // has the reason `interrupted_text` (a cut) or no reason (the output limit).
  for (const kind of ["max_tokens_capped", "stream_interrupted_capped"]) {
    it(`artificial: the reason goes before a ${kind} notice of the same turn`, () => {
      addWorker()
      const last = end("HALF", { truncatedReason: "pause_turn", stopReason: "pause_turn" })
      const lines = [start(1), text("HALF"), notice(kind), ...last]
      expect(incomplete(pass({ exit: 1, lines }).status).reason).toBe(PAUSED)
    })
  }

  it("with no text, the lead does not read that the worker exited cleanly", async () => {
    addWorker()
    pass({ exit: 1, lines: [start(1), ...end("", { truncatedReason: "pause_turn" })] })
    const content = await readResult()
    expect(content).toContain(`WITHOUT a deliverable: ${PAUSED}.`)
    expect(content).not.toContain("exited cleanly")
  })
})

describe("a salvaged text above the limit", () => {
  const long = "x".repeat(SALVAGE_MAX_CHARS + 1)
  const CLIPPED = `The text is clipped at ${SALVAGE_MAX_CHARS} characters.`
  const world = { lines: [start(1), text(long), ...end(long)] }

  it("the lead reads that the text is clipped, and where the full text is", async () => {
    addWorker()
    const st = incomplete(pass(world).status)
    expect(st.salvage).toHaveLength(SALVAGE_MAX_CHARS)
    expect(st.salvageClipped).toBe(true)
    const content = await readResult()
    expect(content).toContain(CLIPPED)
    expect(content).toContain("9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978.stream.ndjson")
  })

  it("also when a contracted file is missing", async () => {
    addWorker({ expectArtifacts: ["/out.md"] })
    const { status } = pass({ ...world, missingArtifacts: (p) => [...p] })
    expect(incomplete(status).salvageClipped).toBe(true)
    expect(await readResult()).toContain(CLIPPED)
  })

  it("control: a text at the limit is not clipped", async () => {
    addWorker()
    const full = long.slice(1)
    const { status } = pass({ lines: [start(1), text(full), ...end(full)] })
    expect(incomplete(status).salvage).toBe(full)
    expect("salvageClipped" in status).toBe(false)
    expect(await readResult()).not.toContain("clipped")
  })
})
