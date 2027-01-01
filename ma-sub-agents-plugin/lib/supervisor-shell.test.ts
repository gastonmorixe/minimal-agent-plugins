import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { displayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"

import heartbeat from "../handlers/heartbeat.ts"

import { clearProbeDepsCache, supervisorDepsFromCtx } from "./handler-deps.ts"
import { createLeadDrain, resetLeadWakes } from "./lead-delivery.ts"
import { pendingDigests, resetLeadOutbox, takeDigests } from "./lead-outbox.ts"
import {
  drainUnreadMessages,
  mailboxPathFor,
  postMessage,
  resetMailboxCursor,
  SHOWN_MAX,
} from "./mailbox.ts"
import { readMesh } from "./presence.ts"
import { type ProbeDeps } from "./spawn.ts"
import { SubagentStore } from "./store.ts"
import { parseStream } from "./stream.ts"
import { DEFAULT_GRACE_SEC } from "./supervisor.ts"
import { runSupervisor, type SupervisorDeps } from "./supervisor-shell.ts"
import { type ResultDigest, type SubagentRecord, sessionId, subagentId } from "./types.ts"

const LEAD = "ba0ad20f-1111-4111-8111-111111111111"
const RESULT: ResultDigest = { short: "found it", tokens: 4000, tools: 9 }

function running(id: string, pid: number): SubagentRecord {
  return {
    id: subagentId(id),
    sid: sessionId("9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978"),
    label: "explorer",
    type: "explorer",
    model: "claude-haiku-4-5",
    task: "t",
    isolation: "fresh",
    workspace: "inherit-cwd",
    spawnedAt: "2026-05-30T11:59:00.000Z",
    status: {
      kind: "running",
      pid,
      startedAt: "2026-05-30T11:59:00.000Z",
      progress: { tools: 0, tokens: 0 },
    },
    depth: 1,
    leadSid: sessionId(LEAD),
  }
}

function makeDeps(
  store: SubagentStore,
  probe: ProbeDeps,
  over: Partial<SupervisorDeps> = {},
): SupervisorDeps & { emitted: { channel: string; payload: unknown }[]; killed: number[] } {
  const emitted: { channel: string; payload: unknown }[] = []
  const killed: number[] = []
  return {
    store,
    probeDeps: probe,
    emit: (channel, payload) => emitted.push({ channel, payload }),
    kill: (pid) => killed.push(pid),
    sessionsDir: "/tmp/ignored",
    leadSid: LEAD,
    now: () => new Date("2026-05-30T12:00:00.000Z"),
    tick: 0,
    ansi: false,
    emitted,
    killed,
    ...over,
  }
}

describe("runSupervisor", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "subagents-sup-"))
    resetLeadOutbox()
  })
  afterEach(() => {
    resetLeadOutbox()
    rmSync(dir, { recursive: true, force: true })
  })

  it("uses the live slot width on each render unless the caller overrides it", async () => {
    const ctx = {
      packageDir: dir,
      cwd: dir,
      env: { MINIMAL_AGENT_HOME: dir, MINIMAL_AGENT_SUBAGENT_NO_PRESENCE: "1" },
      agent: { sessionId: LEAD, pid: 1, model: "test", version: "0" },
      abort: new AbortController().signal,
      stderr: process.stderr,
      log: console,
      tick: 1,
      nowMs: Date.now(),
    }
    const tui = { columns: 30 }
    const deps = supervisorDepsFromCtx({ ...ctx, tui })!
    try {
      deps.store.upsert({ ...running("A1", 1), status: { kind: "queued" } })
      const narrow = await heartbeat({ ...ctx, tui })
      expect(narrow).toContain("Fleet")
      for (const row of (narrow ?? "").split("\n")) {
        expect(displayWidth(row)).toBeLessThanOrEqual(29)
      }
      const override = runSupervisor({ ...deps, columns: 90 })
      expect(override).toContain("queued…")
      tui.columns = 90
      expect(await heartbeat({ ...ctx, tui })).toBe(override)
      expect(await heartbeat(ctx)).toBe(override)
    } finally {
      clearProbeDepsCache(LEAD)
    }
  })

  it("leaves activity intact without a host or a dependency width", () => {
    const store = new SubagentStore(LEAD, { dir })
    const worker = running("A1", 4242)
    if (worker.status.kind !== "running") throw new Error("expected a running worker")
    const lastActivity = "x".repeat(150)
    store.upsert({
      ...worker,
      status: { ...worker.status, progress: { ...worker.status.progress, lastActivity } },
    })
    const deps = makeDeps(store, { pidAlive: () => true, readResult: () => undefined })
    expect(runSupervisor(deps)).toContain(lastActivity)
  })

  it("keeps a running worker running while alive and paints the widget", () => {
    const store = new SubagentStore(LEAD, { dir })
    store.upsert(running("A1", 4242))
    const deps = makeDeps(store, { pidAlive: () => true, readResult: () => undefined })
    const widget = runSupervisor(deps)
    expect(store.get("A1")?.status.kind).toBe("running")
    expect(widget).not.toBeNull()
    expect(widget).toContain("Fleet ")
    expect(deps.emitted).toHaveLength(0)
  })

  it("the row clock uses the host frame time, not the real time", () => {
    const store = new SubagentStore(LEAD, { dir })
    store.upsert(running("A1", 4242))
    const start = Date.parse("2026-05-30T11:59:00.000Z")
    const deps = makeDeps(
      store,
      { pidAlive: () => true, readResult: () => undefined },
      { frameNowMs: start + 74_321 },
    )
    const widget = runSupervisor(deps) ?? ""
    expect(widget).toContain("1m14")
    // The real time (12:00:00) gives 1m00. The widget must not show it.
    expect(widget).not.toContain("1m00")
  })

  it("without a frame time, the widget floors the real time to the second", () => {
    const store = new SubagentStore(LEAD, { dir })
    // A start with a sub-second part: the floor of the real time gives 1m14.
    // Without the floor, 75_100 ms after this start gives 1m15.
    const r = running("A1", 4242)
    const status = { kind: "running" as const, pid: 4242, progress: { tools: 0, tokens: 0 } }
    store.upsert({ ...r, status: { ...status, startedAt: "2026-05-30T11:59:00.600Z" } })
    const deps = makeDeps(
      store,
      { pidAlive: () => true, readResult: () => undefined },
      { now: () => new Date(Date.parse("2026-05-30T11:59:00.600Z") + 75_100) },
    )
    const widget = runSupervisor(deps) ?? ""
    expect(widget).toContain("1m14")
    expect(widget).not.toContain("1m15")
  })

  it("refreshes a running worker's live progress from the probe", () => {
    const store = new SubagentStore(LEAD, { dir })
    store.upsert(running("A1", 4242))
    const deps = makeDeps(store, {
      pidAlive: () => true,
      readResult: () => undefined,
      readProgress: () => ({
        tools: 9,
        tokens: 8200,
        lastTool: "Edit",
        lastActivity: "Edit: src/x.ts",
      }),
    })
    runSupervisor(deps)
    const st = store.get("A1")?.status
    expect(st?.kind).toBe("running")
    if (st?.kind === "running") {
      expect(st.progress.tools).toBe(9)
      expect(st.progress.tokens).toBe(8200)
      expect(st.progress.lastActivity).toBe("Edit: src/x.ts")
    }
  })

  it("reaps a finished worker: persists done, emits report+exit, injects a digest", () => {
    const store = new SubagentStore(LEAD, { dir })
    store.upsert(running("A1", 4242))
    const deps = makeDeps(store, {
      pidAlive: () => false,
      readResult: () => RESULT,
      exitCode: () => 0,
    })
    const widget = runSupervisor(deps)
    expect(store.get("A1")?.status.kind).toBe("done")
    const channels = deps.emitted.map((e) => e.channel)
    expect(channels).toContain("subagent.didReport")
    expect(channels).toContain("subagent.didExit")
    const inject = deps.emitted.find((e) => e.channel === "prompt.inject")
    expect(inject).toBeDefined()
    // The emit is a wake (S6 D1). The digest waits in the lead outbox.
    const wake = inject?.payload as { text: string; sessionId?: string }
    expect(wake.text).toBe("Sub-agent update: A1 finished. The digest is in this turn.")
    expect(wake.sessionId).toBe(LEAD)
    const digests = takeDigests(LEAD)
    expect(digests).toHaveLength(1)
    expect(digests[0]).toContain("AgentResult A1")
    // fleet now has no active workers → widget collapses
    expect(widget).toBeNull()
  })

  it("publishes presence (lead + fleet) when a presenceDir is set", () => {
    const store = new SubagentStore(LEAD, { dir })
    store.upsert(running("A1", 4242))
    const presenceDir = `${dir}/presence`
    const deps = makeDeps(
      store,
      { pidAlive: () => true, readResult: () => undefined },
      {
        presenceDir,
        leadPid: 999,
        leadModel: "claude-opus-4-8",
        leadCwd: "/repo",
      },
    )
    runSupervisor(deps)
    const mesh = readMesh(presenceDir)
    expect(mesh.get(LEAD)?.role).toBe("lead")
    expect(mesh.get(LEAD)?.pid).toBe(999)
    // the worker's own sid is in the mesh as a worker row
    const worker = [...mesh.values()].find((r) => r.role === "worker")
    expect(worker?.status).toBe("active")
  })

  it("kills a budget-tripped worker (deadline) and marks it failed", () => {
    const store = new SubagentStore(LEAD, { dir })
    const r = running("A1", 4242)
    if (r.status.kind !== "running") throw new Error("expected running status")
    store.upsert({
      ...r,
      status: { ...r.status, startedAt: "2026-05-30T11:58:00.000Z" },
      budget: { deadlineSec: 60 },
    })
    const terminated: number[] = []
    const deps = makeDeps(
      store,
      { pidAlive: () => true, readResult: () => undefined },
      { terminate: (pid) => terminated.push(pid) },
    )
    // Tick 1: the deadline sends SIGTERM once; the worker stays running.
    runSupervisor(deps)
    expect(store.get("A1")?.status.kind).toBe("running")
    expect(terminated).toEqual([4242])
    expect(deps.killed).toEqual([])
    // Tick 2, still in the grace: no second SIGTERM, no kill.
    runSupervisor(deps)
    expect(terminated).toEqual([4242])
    expect(deps.killed).toEqual([])
    // Tick 3, after the grace: SIGKILL and failed(timeout).
    const late = makeDeps(
      store,
      { pidAlive: () => true, readResult: () => undefined },
      {
        terminate: (pid) => terminated.push(pid),
        now: () => new Date(Date.parse("2026-05-30T12:00:00.000Z") + DEFAULT_GRACE_SEC * 1000),
      },
    )
    runSupervisor(late)
    const st = store.get("A1")?.status
    expect(st?.kind).toBe("failed")
    if (st?.kind === "failed") expect(st.error).toBe("timed out (budget deadline exceeded)")
    expect(late.killed).toEqual([4242])
    expect(terminated).toEqual([4242])
  })

  describe("the process end of a finished worker", () => {
    const line = (body: string): string => `{${body},"sessionId":"s","seq":1,"ts":1}\n`
    const ENDED = parseStream(
      line('"type":"result","text":"Answer.","outcome":"completed","durationMs":5'),
    )

    /** One tick with worker A1 (pid 4242, alive) and what the shell did to its pid. */
    function tick(probe: Partial<ProbeDeps>, rec: Partial<SubagentRecord> = {}) {
      const store = new SubagentStore(LEAD, { dir })
      store.upsert({ ...running("A1", 4242), ...rec })
      const waits: [number, number][] = []
      const deps = makeDeps(
        store,
        { pidAlive: () => true, readResult: () => undefined, ...probe },
        { stopAfterFlush: (pid, ms) => waits.push([pid, ms]) },
      )
      runSupervisor(deps)
      return { store, deps, waits, status: store.get("A1")?.status.kind }
    }

    it("a finished run is done at once, and its process gets 30 s to end", () => {
      const { deps, waits, status } = tick({
        readStream: () => ENDED,
        readFinalText: () => "Answer.",
      })
      expect(status).toBe("done")
      expect(deps.killed).toEqual([])
      expect(waits).toEqual([[4242, 30_000]])
      expect(deps.emitted.map((e) => e.channel)).toContain("subagent.didExit")
    })

    it("a reported result is done at once, and its process gets 30 s to end", () => {
      const { deps, waits, status } = tick({ readResult: () => RESULT })
      expect(status).toBe("done")
      expect(deps.killed).toEqual([])
      expect(waits).toEqual([[4242, 30_000]])
    })

    it("the next tick does not wait again and does not kill", () => {
      const first = tick({ readResult: () => RESULT })
      runSupervisor(first.deps)
      expect(first.waits).toHaveLength(1)
      expect(first.deps.killed).toEqual([])
    })

    it("a token budget keeps the kill at once", () => {
      const spent = parseStream(
        line(
          '"type":"turn_completed","turn":1,"stopReason":"tool_use","usage":{"inputTokens":5,"outputTokens":50}',
        ),
      )
      const { deps, waits, status } = tick(
        { readStream: () => spent },
        { budget: { maxTokens: 10 } },
      )
      expect(status).toBe("failed")
      expect(deps.killed).toEqual([4242])
      expect(waits).toEqual([])
    })

    it("a wrap-up that ended with no report also gets 30 s to end", () => {
      const r = running("A1", 4242)
      if (r.status.kind !== "running") throw new Error("expected running status")
      const grace = { until: "2026-05-30T12:00:30.000Z", error: "timed out" }
      const { deps, waits, status } = tick(
        { readStream: () => ENDED },
        { status: { ...r.status, grace } },
      )
      expect(status).toBe("failed")
      expect(deps.killed).toEqual([])
      expect(waits).toEqual([[4242, 30_000]])
    })

    it("the end of a deadline grace keeps the kill at once", () => {
      const r = running("A1", 4242)
      if (r.status.kind !== "running") throw new Error("expected running status")
      const grace = { until: "2026-05-30T11:59:59.000Z", error: "timed out" }
      const { deps, waits, status } = tick({}, { status: { ...r.status, grace } })
      expect(status).toBe("failed")
      expect(deps.killed).toEqual([4242])
      expect(waits).toEqual([])
    })
  })

  it("a worker that reports in the grace ends done, with no SIGKILL for the deadline", () => {
    const store = new SubagentStore(LEAD, { dir })
    const r = running("A1", 4242)
    if (r.status.kind !== "running") throw new Error("expected running status")
    store.upsert({
      ...r,
      status: { ...r.status, startedAt: "2026-05-30T11:58:00.000Z" },
      budget: { deadlineSec: 60 },
    })
    const terminated: number[] = []
    let result: ResultDigest | undefined
    const deps = makeDeps(
      store,
      { pidAlive: () => true, readResult: () => result },
      { terminate: (pid) => terminated.push(pid) },
    )
    runSupervisor(deps)
    expect(terminated).toEqual([4242])
    result = RESULT
    runSupervisor(deps)
    expect(store.get("A1")?.status.kind).toBe("done")
    expect(terminated).toEqual([4242])
  })
})

describe("lead drain mailbox alert (F4 wording)", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "subagents-alert-"))
    resetMailboxCursor()
    resetLeadWakes()
  })
  afterEach(() => {
    resetMailboxCursor()
    resetLeadWakes()
    rmSync(dir, { recursive: true, force: true })
  })

  function alertWith(notes: number): string {
    const path = mailboxPathFor(dir, LEAD)
    const at = "2026-05-30T12:00:00.000Z"
    for (let i = 0; i < notes; i++)
      postMessage(path, { id: `m-n${i}`, ts: at, from: "A1", to: "lead", kind: "note", body: "n" })
    for (let i = 0; i < SHOWN_MAX + 1; i++)
      postMessage(path, {
        id: `m-b${i}`,
        ts: at,
        from: "A1",
        to: "lead",
        kind: "blocker",
        body: "b",
      })
    const store = new SubagentStore(LEAD, { dir })
    const deps = makeDeps(
      store,
      { pidAlive: () => true, readResult: () => undefined },
      { sessionsDir: dir },
    )
    runSupervisor(deps)
    // The tick only wakes. The overflow text is in the lead drain block.
    expect(deps.emitted.some((e) => e.channel === "prompt.inject")).toBe(true)
    return createLeadDrain(path, LEAD).consumeAll()[0]?.text ?? ""
  }

  it("says '1 older message was' for one passed-over message", () => {
    expect(alertWith(1)).toContain("\n1 older message was not shown. Use SubAgentsMailbox read.")
  })

  it("says 'N older messages were' for more than one", () => {
    const text = alertWith(2)
    expect(text).toContain("\n2 older messages were not shown. Use SubAgentsMailbox read.")
    expect(text).not.toContain("notes")
  })
})

describe("runSupervisor lead wake (S6 D1)", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "subagents-wake-"))
    resetMailboxCursor()
    resetLeadWakes()
    resetLeadOutbox()
  })
  afterEach(() => {
    resetMailboxCursor()
    resetLeadWakes()
    resetLeadOutbox()
    rmSync(dir, { recursive: true, force: true })
  })

  it("tick with an unread blocker emits one wake with sessionId and keeps the mail unread", () => {
    const path = mailboxPathFor(dir, LEAD)
    postMessage(path, {
      id: "m-1a2b3c4d",
      ts: "2026-05-30T12:00:00.000Z",
      from: "A3",
      to: "lead",
      kind: "blocker",
      body: "NEED-KEY-7",
    })
    const store = new SubagentStore(LEAD, { dir })
    const deps = makeDeps(
      store,
      { pidAlive: () => true, readResult: () => undefined },
      { sessionsDir: dir },
    )
    runSupervisor(deps)
    runSupervisor(deps)
    const wakes = deps.emitted.filter((e) => e.channel === "prompt.inject")
    expect(wakes).toHaveLength(1)
    const payload = wakes[0]?.payload as { text: string; sessionId: string; source: string }
    expect(payload.sessionId).toBe(LEAD)
    expect(payload.source).toBe("subagents:mailbox")
    expect(payload.text).toBe(
      "Sub-agent update: blocker from A3 (m-1a2b3c4d). The text is in this turn.",
    )
    expect(payload.text).not.toContain("NEED-KEY-7")
    // T1: the tick did not mark the mail.
    expect(drainUnreadMessages(path, "lead").map((m) => m.body)).toEqual(["NEED-KEY-7"])
  })

  it("inject effect pushes the digest to the lead outbox and emits a wake", () => {
    const store = new SubagentStore(LEAD, { dir })
    store.upsert(running("A1", 4242))
    const deps = makeDeps(
      store,
      { pidAlive: () => false, readResult: () => RESULT, exitCode: () => 0 },
      { sessionsDir: dir },
    )
    runSupervisor(deps)
    runSupervisor(deps)
    const wakes = deps.emitted.filter((e) => e.channel === "prompt.inject")
    expect(wakes).toHaveLength(1)
    expect((wakes[0]?.payload as { sessionId?: string } | undefined)?.sessionId).toBe(LEAD)
    const blocks = createLeadDrain(mailboxPathFor(dir, LEAD), LEAD).consumeAll()
    expect(blocks).toHaveLength(1)
    expect(blocks[0]?.text).toContain("AgentResult A1")
    expect(blocks[0]?.sideband).toEqual({ kind: "mailbox" })
    expect(takeDigests(LEAD)).toEqual([])
  })
})

describe("runSupervisor TUI path (deliverByInject, B2)", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "subagents-tui-"))
    resetMailboxCursor()
    resetLeadWakes()
    resetLeadOutbox()
  })
  afterEach(() => {
    resetMailboxCursor()
    resetLeadWakes()
    resetLeadOutbox()
    rmSync(dir, { recursive: true, force: true })
  })

  function setup(deliverByInject: boolean) {
    const path = mailboxPathFor(dir, LEAD)
    postMessage(path, {
      id: "m-note0001",
      ts: "2026-05-30T12:00:00.000Z",
      from: "A3",
      to: "lead",
      kind: "note",
      body: "halfway",
    })
    postMessage(path, {
      id: "m-1a2b3c4d",
      ts: "2026-05-30T12:00:00.000Z",
      from: "A3",
      to: "lead",
      kind: "blocker",
      body: "NEED-KEY-7",
    })
    const store = new SubagentStore(LEAD, { dir })
    store.upsert(running("A1", 4242))
    const deps = makeDeps(
      store,
      { pidAlive: () => false, readResult: () => RESULT, exitCode: () => 0 },
      { sessionsDir: dir, deliverByInject },
    )
    runSupervisor(deps)
    runSupervisor(deps)
    const texts = deps.emitted
      .filter((e) => e.channel === "prompt.inject")
      .map((e) => (e.payload as { text: string }).text)
    return { path, texts }
  }

  it("true: injects the full alert and the full digest, marks the blocker, writes no outbox", () => {
    const { path, texts } = setup(true)
    expect(texts).toHaveLength(2)
    expect(texts.some((t) => t.includes("AgentResult A1"))).toBe(true)
    expect(texts).toContain("Sub-agent mailbox alert:\n1. [A3 blocker (m-1a2b3c4d)] NEED-KEY-7")
    expect(pendingDigests(LEAD)).toBe(0)
    // The tick marked the blocker. The note stays unread.
    expect(drainUnreadMessages(path, "lead").map((m) => m.body)).toEqual(["halfway"])
  })

  it("false: only wakes, the outbox holds the digest and the blocker stays unread", () => {
    const { path, texts } = setup(false)
    expect(texts).toHaveLength(2)
    expect(texts.some((t) => t.includes("NEED-KEY-7") || t.includes("AgentResult"))).toBe(false)
    expect(pendingDigests(LEAD)).toBe(1)
    expect(takeDigests(LEAD)[0]).toContain("AgentResult A1")
    expect(drainUnreadMessages(path, "lead").map((m) => m.body)).toEqual(["halfway", "NEED-KEY-7"])
  })
})
