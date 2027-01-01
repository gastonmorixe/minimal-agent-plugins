/**
 * The count of sub-agents on the real hook bus, through the real heartbeat.
 * A `sleep` process plays each sub-agent. No model and no CLI runs.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { Hooks } from "@minimal-agent/core/host-kit/hooks"

import heartbeat from "../handlers/heartbeat.ts"

import { resetBackgroundCountForTests } from "./background-count.ts"
import { clearProbeDepsCache } from "./handler-deps.ts"
import type { LiveAreaHandlerContext } from "./host-types.ts"
import { resetLeadOutbox } from "./lead-outbox.ts"
import { stopAgent } from "./service.ts"
import { SubagentStore } from "./store.ts"
import { type SubagentRecord, sessionId, subagentId } from "./types.ts"

const LEAD = "ba0ad20f-1111-4111-8111-111111111111"
const OTHER_LEAD = "ba0ad20f-2222-4222-8222-222222222222"
const COUNT = "background.didChange"

let home: string
let sessions: string
let store: SubagentStore
let hooks: Hooks
/** `count:<n>` or `inject`, in the order of the bus. */
let seen: string[]
let children: ReturnType<typeof sleeper>[]

function sleeper() {
  return Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "subagents-count-"))
  sessions = join(home, "sessions")
  mkdirSync(sessions)
  store = new SubagentStore(LEAD, { dir: sessions })
  hooks = new Hooks({ logger: () => {} })
  seen = []
  children = []
  hooks.on(
    COUNT,
    (payload: unknown) => {
      expect(payload).toMatchObject({ sid: LEAD, source: "sub-agents" })
      seen.push(`count:${(payload as { waking: number }).waking}`)
    },
    { caller: "plugin" },
  )
  hooks.eventBus.on("prompt.inject", () => void seen.push("inject"))
  resetBackgroundCountForTests()
  resetLeadOutbox()
})

afterEach(async () => {
  for (const child of children) child.kill("SIGKILL")
  await Promise.all(children.map((child) => child.exited))
  hooks.dispose()
  clearProbeDepsCache()
  resetLeadOutbox()
  resetBackgroundCountForTests()
  rmSync(home, { recursive: true, force: true })
})

/** One heartbeat. Gives the events of this beat. */
async function beat(over: Partial<LiveAreaHandlerContext> = {}): Promise<string[]> {
  seen.length = 0
  await heartbeat({
    packageDir: home,
    cwd: home,
    env: { MINIMAL_AGENT_HOME: home, MINIMAL_AGENT_SUBAGENT_NO_PRESENCE: "1" },
    agent: { sessionId: LEAD, pid: 1, model: "test", version: "0" },
    abort: new AbortController().signal,
    stderr: process.stderr,
    log: console,
    tick: 1,
    emit: (channel: string, payload?: unknown) => hooks.eventBus.emit(channel, payload),
    ...over,
  } as LiveAreaHandlerContext)
  await new Promise<void>((resolve) => setImmediate(resolve))
  return [...seen]
}

function record(id: string, status: SubagentRecord["status"], lead = LEAD): SubagentRecord {
  return {
    id: subagentId(id),
    sid: sessionId(`9c1a4f2e-0b3d-4a6c-8e1f-00000000000${id.slice(1)}`),
    label: "explorer",
    type: "explorer",
    model: "test",
    task: "t",
    isolation: "fresh",
    workspace: "inherit-cwd",
    spawnedAt: new Date().toISOString(),
    status,
    depth: 1,
    leadSid: sessionId(lead),
  }
}

function runningStatus(pid: number): SubagentRecord["status"] {
  return {
    kind: "running",
    pid,
    startedAt: new Date().toISOString(),
    progress: { tools: 0, tokens: 0 },
  }
}

/** `silent`: the process ends with no result and no event. */
type End = "done" | "failed" | "silent"

/** Put a running sub-agent in the store. Gives a function that ends it. */
function start(id: string): (how: End) => Promise<void> {
  const child = sleeper()
  children.push(child)
  const rec = record(id, runningStatus(child.pid))
  store.upsert(rec)
  return async (how) => {
    if (how === "done") {
      const result = JSON.stringify({ short: "ok", tokens: 1, tools: 1 })
      writeFileSync(join(sessions, `${rec.sid}.result.json`), result)
    }
    if (how === "failed") {
      const head = { v: 1, sid: rec.sid, seq: 1, ts: new Date().toISOString() }
      const lines = [
        { type: "error", message: "the provider refused the request", ...head },
        { type: "run_finished", outcome: "failed", ...head, seq: 2 },
      ]
      const stream = lines.map((line) => JSON.stringify(line)).join("\n")
      writeFileSync(join(sessions, `${rec.sid}.stream.ndjson`), `${stream}\n`)
    }
    child.kill("SIGKILL")
    await child.exited
  }
}

describe("the count of sub-agents", () => {
  it("comes one time at the first heartbeat, and then only on a change", async () => {
    expect(await beat()).toEqual(["count:0"])
    expect(await beat()).toEqual([])
    start("A1")
    expect(await beat()).toEqual(["count:1"])
    expect(await beat()).toEqual([])
  })

  it("goes down after the prompt of the sub-agent that ended", async () => {
    const end = start("A1")
    expect(await beat()).toEqual(["count:1"])
    await end("done")
    expect(await beat()).toEqual(["inject", "count:0"])
    expect(store.get("A1")?.status.kind).toBe("done")
    expect(await beat()).toEqual([])
  })

  for (const [how, kind] of [
    ["failed", "failed"],
    ["silent", "incomplete"],
  ] as const) {
    it(`goes down after the prompt of a sub-agent with the end state ${kind}`, async () => {
      const end = start("A1")
      await beat()
      await end(how)
      expect(await beat()).toEqual(["inject", "count:0"])
      expect(store.get("A1")?.status.kind).toBe(kind)
    })
  }

  it("has each of two sub-agents that run at the same time", async () => {
    const endFirst = start("A1")
    const endSecond = start("A2")
    expect(await beat()).toEqual(["count:2"])
    await endFirst("done")
    expect(await beat()).toEqual(["inject", "count:1"])
    await endSecond("done")
    expect(await beat()).toEqual(["inject", "count:0"])
  })

  it("is one event when two sub-agents end in one beat", async () => {
    const ends = [start("A1"), start("A2")]
    await beat()
    await Promise.all(ends.map((end) => end("done")))
    expect(await beat()).toEqual(["inject", "count:0"])
  })

  it("gives no event when one ends and a different one starts in one beat", async () => {
    const end = start("A1")
    await beat()
    await end("done")
    start("A2")
    expect(await beat()).toEqual(["inject"])
  })

  it("goes down with no prompt when the lead stops a sub-agent", async () => {
    start("A1")
    await beat()
    stopAgent("A1", "not necessary", {
      store,
      kill: () => undefined,
      now: () => new Date(),
      emit: (channel, payload) => hooks.eventBus.emit(channel, payload),
    })
    expect(await beat()).toEqual(["count:0"])
  })

  it("has a queued sub-agent", async () => {
    store.upsert(record("A1", { kind: "queued" }))
    expect(await beat()).toEqual(["count:1"])
  })

  it("goes up again when the lead continues a sub-agent", async () => {
    const end = start("A1")
    await beat()
    await end("silent")
    await beat()
    start("A1")
    expect(await beat()).toEqual(["count:1"])
  })

  it("is correct at the first heartbeat of a resumed lead", async () => {
    start("A1")
    const end = start("A2")
    await end("silent")
    // A2 ended while no lead ran. A1 still runs.
    expect(await beat()).toEqual(["inject", "count:1"])
  })

  it("does not have the sub-agents of a different lead", async () => {
    const child = sleeper()
    children.push(child)
    const other = new SubagentStore(OTHER_LEAD, { dir: sessions })
    other.upsert(record("A1", runningStatus(child.pid), OTHER_LEAD))
    expect(await beat()).toEqual(["count:0"])
  })

  it("gives no event when the plugin is off, and waits for a bus", async () => {
    start("A1")
    const env = { MINIMAL_AGENT_HOME: home, MINIMAL_AGENT_SUBAGENT_NO_PRESENCE: "1" }
    expect(await beat({ env: { ...env, MINIMAL_AGENT_DISABLE_SUBAGENTS: "1" } })).toEqual([])
    expect(await beat({ emit: undefined })).toEqual([])
    expect(await beat()).toEqual(["count:1"])
  })
})
