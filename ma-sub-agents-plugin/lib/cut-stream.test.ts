/**
 * Tests for a worker whose model stream was cut. The CLI then ends its stream
 * with `truncatedReason: "interrupted_text"` on the `result` line and exits
 * with code 1. The lead must read "ended by a cut stream", but a result that
 * the worker reported before the cut wins. No process and no network: the pid,
 * the exit code, the stream and the sentinel are fakes.
 *
 * @module sub-agents/lib/cut-stream.test
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { renderFor } from "../../tests/support/prompt-render.ts"
import agentResult from "../handlers/agent_result.ts"

import type { TUIContext } from "./host-types.ts"
import { resetLeadOutbox } from "./lead-outbox.ts"
import { resumeAgent, stopAgent } from "./service.ts"
import { type ProbeDeps, streamPathFor } from "./spawn.ts"
import { SubagentStore } from "./store.ts"
import { parseStream, streamReader } from "./stream.ts"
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
const CUT = "ended by a cut stream"
const PARTIAL = "The parser has three callers, and the second"
const REPORTED: ResultDigest = { short: "reported before the cut", tokens: 10, tools: 2 }

let home: string
let store: SubagentStore

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "subagents-cut-"))
  mkdirSync(join(home, "sessions"), { recursive: true })
  store = new SubagentStore(LEAD, { dir: join(home, "sessions") })
  resetLeadOutbox()
})
afterEach(() => {
  resetLeadOutbox()
  rmSync(home, { recursive: true, force: true })
})

function addWorker(extra: Partial<SubagentRecord> = {}): void {
  store.upsert({
    id: subagentId("A1"),
    sid: sessionId("9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978"),
    label: "worker",
    type: "worker",
    model: "m",
    task: "t",
    isolation: "fresh",
    workspace: "inherit-cwd",
    spawnedAt: new Date(NOW_MS - 120_000).toISOString(),
    status: {
      kind: "running",
      pid: 4242,
      startedAt: new Date(NOW_MS - 120_000).toISOString(),
      progress: { tools: 0, tokens: 0 },
    },
    depth: 1,
    leadSid: sessionId(LEAD),
    ...extra,
  })
}

const ndjson = (...lines: object[]): string => lines.map((l) => `${JSON.stringify(l)}\n`).join("")

/** The end of a run with outcome `truncated`. With `cut`, the new CLI field is set. */
function truncatedRun(opts: { cut: boolean; text?: string; turns?: number; output?: number }) {
  return ndjson(
    { type: "session_started", model: "m" },
    { type: "turn_started", turn: opts.turns ?? 1 },
    { type: "turn_completed", usage: { inputTokens: 5, outputTokens: opts.output ?? 7 } },
    { type: "run_finished", outcome: "truncated" },
    {
      type: "result",
      outcome: "truncated",
      text: opts.text ?? PARTIAL,
      ...(opts.cut ? { truncatedReason: "interrupted_text" } : {}),
    },
  )
}

interface World extends Partial<ProbeDeps> {
  readonly alive?: boolean
  readonly exit?: number
  readonly stream?: string
  readonly reported?: ResultDigest
}

/** One supervisor pass over the fake world. Gives the status, digest and kills. */
function pass(world: World, nowMs = NOW_MS) {
  const { alive = false, exit, stream = "", reported, ...over } = world
  const digests: string[] = []
  const killed: number[] = []
  runSupervisor({
    store,
    probeDeps: {
      pidAlive: () => alive,
      exitCode: () => exit,
      readStream: () => parseStream(stream),
      readResult: () => reported,
      ...over,
    },
    emit: (channel, payload) => {
      if (channel === "prompt.inject") digests.push((payload as { text: string }).text)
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
  return { status, digest: digests.join("\n"), killed }
}

function failed(s: SubagentStatus): Extract<SubagentStatus, { kind: "failed" }> {
  if (s.kind !== "failed") throw new Error(`expected failed, got ${s.kind}`)
  return s
}

const cutExit = (extra: World = {}): World => ({
  exit: 1,
  stream: truncatedRun({ cut: true }),
  ...extra,
})

describe("a cut stream with no reported result", () => {
  it("exit 1 with the field: failed, with the reason and the partial text as salvage", () => {
    addWorker()
    const st = failed(pass(cutExit()).status)
    expect(st.error.startsWith(CUT)).toBe(true)
    expect(st.error).toContain("incomplete")
    expect(st.error).toContain("can have changed files")
    expect(st.error).not.toContain("exited with code")
    expect(st.salvage).toBe(PARTIAL)
    expect(st.exitCode).toBe(1)
    expect(st.output).toBe(7)
  })

  it("an unknown exit code (a lead restart) gives the same reason", () => {
    addWorker()
    const st = failed(pass({ stream: truncatedRun({ cut: true }) }).status)
    expect(st.error.startsWith(CUT)).toBe(true)
    expect(st.salvage).toBe(PARTIAL)
  })

  it("the process still lives after the result line: failed at once, and the pid is stopped", () => {
    addWorker()
    const out = pass(cutExit({ alive: true }))
    const st = failed(out.status)
    expect(st.error.startsWith(CUT)).toBe(true)
    expect(st.salvage).toBe(PARTIAL)
    expect(out.killed).toEqual([4242])
    // The exit on a later tick changes nothing.
    const later = pass(cutExit(), NOW_MS + 1000)
    expect(later.status).toEqual(st)
    expect(later.digest).toBe("")
  })

  it("no text at all: the cut is the reason, not a line of the log", () => {
    addWorker()
    const stream = truncatedRun({ cut: true, text: "" })
    const st = failed(pass(cutExit({ stream, readCrash: () => "Error: noise" })).status)
    expect(st.error.startsWith(CUT)).toBe(true)
    expect(st.error).not.toContain("noise")
    expect(st.salvage).toBeUndefined()
  })

  it("a long partial text is clipped and marked", () => {
    addWorker()
    const stream = truncatedRun({ cut: true, text: "x".repeat(SALVAGE_MAX_CHARS + 1) })
    const st = failed(pass(cutExit({ stream })).status)
    expect(st.salvage).toHaveLength(SALVAGE_MAX_CHARS)
    expect(st.salvageClipped).toBe(true)
  })

  it("a missing contracted file does not hide the cut", () => {
    addWorker({ expectArtifacts: ["/out.md"] })
    const st = failed(pass(cutExit({ missingArtifacts: (p) => [...p] })).status)
    expect(st.error.startsWith(CUT)).toBe(true)
  })

  it("a new run in the same stream file drops the old cut", () => {
    addWorker()
    const next = ndjson(
      { type: "session_started", model: "m" },
      { type: "result", outcome: "completed", text: "all done" },
    )
    const { status } = pass({ exit: 0, stream: truncatedRun({ cut: true }) + next })
    expect(status.kind === "done" && status.result.short).toBe("all done")
  })
})

describe("a result reported before the cut wins", () => {
  for (const alive of [false, true]) {
    it(`done, with the reported text (alive: ${alive})`, () => {
      addWorker()
      const { status } = pass(cutExit({ alive, reported: REPORTED }))
      expect(status.kind === "done" && status.result.short).toBe(REPORTED.short)
    })
  }

  it("incomplete, when the worker reported incomplete", () => {
    addWorker()
    const { status } = pass(cutExit({ reported: { ...REPORTED, incomplete: true } }))
    expect(status.kind === "incomplete" && status.reason).toBe(
      "worker reported it could not finish",
    )
  })

  it("a missing contracted file is incomplete, as with no cut", () => {
    addWorker({ expectArtifacts: ["/out.md"] })
    const { status } = pass(cutExit({ reported: REPORTED, missingArtifacts: (p) => [...p] }))
    if (status.kind !== "incomplete") throw new Error(`expected incomplete, got ${status.kind}`)
    expect(status.reason).toBe("missing 1/1 required artifact(s): /out.md")
    expect(status.salvage).toBe(REPORTED.short)
  })

  it("a missing declared file keeps its warning", () => {
    addWorker()
    const reported = { ...REPORTED, artifacts: ["/claimed.md"] }
    const { status } = pass(cutExit({ reported, missingArtifacts: (p) => [...p] }))
    expect(status.kind === "done" && status.result.short).toContain(
      "1/1 declared artifact(s) missing: /claimed.md",
    )
  })
})

describe("controls: no field keeps the present behavior", () => {
  it("exit 1 with no field: exited with code 1", () => {
    addWorker()
    const st = failed(pass({ exit: 1, stream: truncatedRun({ cut: false }) }).status)
    expect(st.error).toBe("exited with code 1")
    expect(st.salvage).toBeUndefined()
  })

  it("exit 1 with no field and a reported result: the result wins", () => {
    addWorker()
    const { status } = pass({ exit: 1, stream: truncatedRun({ cut: false }), reported: REPORTED })
    expect(status.kind === "done" && status.result.short).toBe(REPORTED.short)
  })

  it("exit 1 with no result line and a reported result: still failed", () => {
    addWorker()
    const stream = ndjson({ type: "turn_started", turn: 1 })
    expect(failed(pass({ exit: 1, stream, reported: REPORTED }).status).error).toBe(
      "exited with code 1",
    )
  })

  it("an unknown reason value is not a cut", () => {
    addWorker()
    const stream = ndjson({ type: "result", outcome: "truncated", truncatedReason: "other" })
    expect(pass({ exit: 1, stream }).status.kind).toBe("incomplete")
  })

  it("keeps text before a tool as salvage when the final reply is empty", () => {
    addWorker()
    const text = "I will read the file first."
    const stream = ndjson(
      { type: "item_completed", itemType: "text", text },
      { type: "item_completed", itemType: "tool_call", name: "Read" },
      { type: "result", outcome: "completed", text: "", emptyReply: true },
    )
    const { status } = pass({ exit: 0, stream })
    expect(status.kind).toBe("incomplete")
    if (status.kind === "incomplete") {
      expect(status.reason).toContain("empty reply")
      expect(status.salvage).toBe(text)
    }
  })

  it("names the empty reply even without earlier text", () => {
    addWorker()
    const stream = ndjson({ type: "result", outcome: "completed", text: "", emptyReply: true })
    const { status } = pass({ exit: 0, stream })
    expect(status.kind).toBe("incomplete")
    if (status.kind === "incomplete") {
      expect(status.reason).toContain("empty reply")
      expect(status.salvage).toBeUndefined()
    }
  })

  it("keeps a reported result when the final reply is empty", () => {
    addWorker()
    const stream = ndjson({ type: "result", outcome: "completed", text: "", emptyReply: true })
    expect(pass({ exit: 0, stream, reported: REPORTED }).status.kind).toBe("done")
  })

  it("truncated with exit 0 and no field: incomplete, not failed and not done", () => {
    addWorker()
    const { status } = pass({ exit: 0, stream: truncatedRun({ cut: false }) })
    if (status.kind !== "incomplete") throw new Error(`expected incomplete, got ${status.kind}`)
    expect(status.salvage).toBe(PARTIAL)
  })

  it("an older CLI, truncated with exit 0 and no text: incomplete", () => {
    addWorker()
    const { status } = pass({ exit: 0, stream: truncatedRun({ cut: false, text: "" }) })
    expect(status.kind).toBe("incomplete")
  })
})

describe("a stop or a limit keeps its reason when the stream was also cut", () => {
  it("stopped by the lead", () => {
    addWorker()
    stopAgent("A1", "obsolete", { store, kill: () => {}, now: () => new Date(NOW_MS) })
    const out = pass(cutExit())
    expect(out.status.kind === "stopped" && out.status.reason).toBe("obsolete")
    expect(out.digest).toBe("")
  })

  it("over maxTurns", () => {
    addWorker({ budget: { maxTurns: 2 } })
    const st = failed(pass(cutExit({ stream: truncatedRun({ cut: true, turns: 3 }) })).status)
    expect(st.error).toBe("budget exceeded: started turn 3 with maxTurns 2")
  })

  it("over maxTokens", () => {
    addWorker({ budget: { maxTokens: 50 } })
    const st = failed(pass(cutExit({ stream: truncatedRun({ cut: true, output: 60 }) })).status)
    expect(st.error).toBe("budget exceeded: 60 output tokens with maxTokens 50")
  })

  it("over the deadline", () => {
    addWorker({ budget: { deadlineSec: 60 } })
    expect(failed(pass(cutExit()).status).error).toBe("timed out (budget deadline exceeded)")
  })

  it("in the grace phase, with the log line that follows the limit text", () => {
    addWorker({ budget: { deadlineSec: 60 } })
    expect(pass({ alive: true }).status.kind).toBe("running")
    const stream = truncatedRun({ cut: true, text: "" })
    const st = failed(
      pass(cutExit({ stream, readCrash: () => "Error: noise" }), NOW_MS + 5000).status,
    )
    expect(st.error).toBe("timed out (budget deadline exceeded); then Error: noise")
  })
})

describe("what the lead reads", () => {
  const readResult = async (): Promise<string> => {
    const res = await agentResult({
      trigger: { type: "tool", input: { id: "A1" } },
      env: { MINIMAL_AGENT_HOME: home },
      agent: { sessionId: LEAD },
    } as unknown as TUIContext)
    return res.content
  }

  it("the digest and SubAgentsAgentResult name the cut and mark the text", async () => {
    addWorker()
    const { digest } = pass(cutExit())
    expect(digest).toContain(`Sub-agent A1 (worker) failed: ${CUT}`)
    expect(digest).toContain("can have changed files.")
    expect(digest).toContain("not verified")
    const text = await readResult()
    expect(text).toContain(`failed: ${CUT}`)
    expect(text).toContain("incomplete")
    expect(text).toContain(`--- salvaged findings ---\n${PARTIAL}`)
  })

  it("SubAgentsAgentResult names the cut when there is no text", async () => {
    addWorker()
    pass(cutExit({ stream: truncatedRun({ cut: true, text: "" }) }))
    const text = await readResult()
    expect(text).toContain(`failed: ${CUT}`)
    expect(text).not.toContain("salvaged findings")
  })
})

describe("a truncated run that died before its result line", () => {
  const NO_RESULT = "the run ended truncated with no result line"
  const noResultLine = (text = PARTIAL): string =>
    ndjson(
      { type: "session_started", model: "m" },
      { type: "turn_started", turn: 1 },
      ...(text ? [{ type: "item_completed", itemType: "text", text }] : []),
      { type: "run_finished", outcome: "truncated" },
    )

  for (const exit of [undefined, 0]) {
    it(`failed, with the partial text as salvage (exit: ${exit})`, () => {
      addWorker()
      const out = pass({ stream: noResultLine(), ...(exit === undefined ? {} : { exit }) })
      const st = failed(out.status)
      expect(st.error.startsWith(NO_RESULT)).toBe(true)
      expect(st.error).toContain("can have changed files")
      expect(st.error).not.toContain("cut stream")
      expect(st.salvage).toBe(PARTIAL)
      expect(out.digest).toContain(`failed: ${NO_RESULT}`)
    })
  }

  it("no text: failed, and a log line follows the reason", () => {
    addWorker()
    const st = failed(pass({ stream: noResultLine(""), readCrash: () => "Error: boom" }).status)
    expect(st.error.startsWith(NO_RESULT)).toBe(true)
    expect(st.error).toEndWith("; then Error: boom")
    expect(st.salvage).toBeUndefined()
  })

  it("a reported result wins", () => {
    addWorker()
    const { status } = pass({ stream: noResultLine(), reported: REPORTED })
    expect(status.kind === "done" && status.result.short).toBe(REPORTED.short)
  })

  it("a live process stays running: the result line can still come", () => {
    addWorker()
    expect(pass({ alive: true, stream: noResultLine() }).status.kind).toBe("running")
  })

  it("the deadline keeps its reason", () => {
    addWorker({ budget: { deadlineSec: 60 } })
    const st = failed(pass({ stream: noResultLine() }).status)
    expect(st.error).toBe("timed out (budget deadline exceeded)")
  })

  it("exit 1 keeps its present text", () => {
    addWorker()
    expect(failed(pass({ exit: 1, stream: noResultLine() }).status).error).toBe(
      "exited with code 1",
    )
  })

  it("control: a truncated result line with an unknown exit code is incomplete", () => {
    addWorker()
    expect(pass({ stream: truncatedRun({ cut: false }) }).status.kind).toBe("incomplete")
  })
})

describe("a cut and an exit code that is not 1 is a crash", () => {
  for (const exit of [139, 137, 2]) {
    it(`exit ${exit}, with and without a reported result`, () => {
      addWorker()
      expect(failed(pass(cutExit({ exit, reported: REPORTED })).status).error).toBe(
        `exited with code ${exit}`,
      )
      addWorker()
      expect(failed(pass(cutExit({ exit })).status).error).toBe(`exited with code ${exit}`)
    })
  }
})

describe("continue after a cut", () => {
  it("starts again in the same session, and the old failure does not stay", async () => {
    addWorker()
    const sid = String(store.get("A1")?.sid)
    const sessionsDir = join(home, "sessions")
    const live = streamPathFor(sessionsDir, sid)
    const readStream = streamReader()
    writeFileSync(live, truncatedRun({ cut: true }))
    expect(failed(pass({ exit: 1, readStream }).status).error.startsWith(CUT)).toBe(true)

    const launched: string[][] = []
    const resumed = await resumeAgent("A1", "go on", {
      store,
      spawnDeps: {
        launch: (argv, opts) => {
          launched.push([...argv])
          if (opts.streamPath) writeFileSync(opts.streamPath, "", { flag: "a" })
          return 4243
        },
      },
      agentBin: ["minimal-agent"],
      leadSid: sessionId(LEAD),
      depth: 0,
      cwd: home,
      sessionsDir,
      defaultModel: "m",
      newSid: () => "00000000-0000-4000-8000-000000000000",
      now: () => new Date(NOW_MS),
      renderPrompt: renderFor("ma-sub-agents-plugin", `${import.meta.dirname}/..`),
    })
    expect(resumed.ok).toBe(true)
    const argv = launched[0] ?? []
    expect(launched).toHaveLength(1)
    expect(argv[argv.indexOf("--resume-same-sid") + 1]).toBe(sid)

    expect(pass({ alive: true, readStream }).status.kind).toBe("running")
    expect(JSON.stringify(store.get("A1"))).not.toContain(CUT)
    writeFileSync(live, ndjson({ type: "result", outcome: "completed", text: "all done" }))
    const out = pass({ exit: 0, readStream })
    expect(out.status.kind === "done" && out.status.result.short).toBe("all done")
    expect(out.digest).not.toContain(CUT)
  })
})
