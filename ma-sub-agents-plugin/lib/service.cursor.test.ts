/**
 * The lead writes the cursor file of a worker at spawn and at continue
 * (S2 4.5, 25-delivery-state.md 4.3, W7).
 *
 * @module sub-agents/lib/service.cursor.test
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { renderFor } from "../../tests/support/prompt-render.ts"

import { cursorFileFor, mailboxPathFor, postMessage, resetMailboxCursor } from "./mailbox.ts"
import { resumeAgent, type ServiceDeps, spawnAgent } from "./service.ts"
import { SubagentStore } from "./store.ts"
import { sessionId } from "./types.ts"

const testRender = renderFor("ma-sub-agents-plugin", `${import.meta.dirname}/..`)
const LEAD = sessionId("ba0ad20f-1111-4111-8111-111111111111")
const FIXED_SID = "9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978"

function makeDeps(dir: string): ServiceDeps {
  return {
    store: new SubagentStore(LEAD, { dir }),
    spawnDeps: { launch: () => 5000 },
    agentBin: ["minimal-agent"],
    leadSid: LEAD,
    depth: 0,
    cwd: "/repo",
    sessionsDir: dir,
    defaultModel: "claude-sonnet-4-6",
    newSid: () => FIXED_SID,
    now: () => new Date("2026-05-30T12:00:00.000Z"),
    renderPrompt: testRender,
  }
}

describe("spawn and continue write the cursor file (S2 4.5)", () => {
  let dir: string
  beforeEach(() => {
    resetMailboxCursor()
    dir = mkdtempSync(join(tmpdir(), "subagents-svccursor-"))
  })
  afterEach(() => {
    resetMailboxCursor()
    rmSync(dir, { recursive: true, force: true })
  })
  const mailPath = () => mailboxPathFor(dir, LEAD)
  const stateOf = (reader: string) => {
    const file = cursorFileFor(mailPath(), reader)
    if (!file) throw new Error("no cursor file path")
    return JSON.parse(readFileSync(file, "utf-8"))
  }
  function post(id: string, to: string, kind = "note"): void {
    postMessage(mailPath(), {
      id,
      ts: "2026-05-30T11:00:00.000Z",
      from: "lead",
      to,
      kind,
      body: id,
    })
  }

  it("T7: a spawn writes offset = end and shown = [], so no old broadcast", async () => {
    post("m-old", "*")
    const deps = makeDeps(dir)
    const r = await spawnAgent({ task: "job" }, deps)
    expect(r.ok).toBe(true)
    expect(existsSync(cursorFileFor(mailPath(), "A1") as string)).toBe(true)
    expect(stateOf("A1")).toEqual({ v: 1, offset: statSync(mailPath()).size, shown: [] })
  })

  it("T8: a continue keeps offset and shown and sets broadcastFloor = end", async () => {
    post("m-to-id", "A1")
    const deps = makeDeps(dir)
    expect((await spawnAgent({ task: "job" }, deps)).ok).toBe(true)
    const rec = deps.store.get("A1")
    if (!rec) throw new Error("test setup: no A1")
    const file = cursorFileFor(mailPath(), "A1") as string
    const before = { v: 1, offset: 0, shown: ["m-to-id"] }
    writeFileSync(file, JSON.stringify(before))
    deps.store.upsert({
      ...rec,
      status: {
        kind: "done",
        endedAt: "2026-05-30T12:01:00.000Z",
        result: { short: "r", tokens: 1, tools: 1 },
      },
    })
    post("m-bc", "*")
    expect((await resumeAgent("A1", "again", deps)).ok).toBe(true)
    const s = stateOf("A1")
    expect(s.offset).toBe(before.offset)
    expect(s.broadcastFloor).toBe(statSync(mailPath()).size)
  })

  it("T8: a continue with no cursor file writes offset = end", async () => {
    const deps = makeDeps(dir)
    expect((await spawnAgent({ task: "job" }, deps)).ok).toBe(true)
    const rec = deps.store.get("A1")
    if (!rec) throw new Error("test setup: no A1")
    rmSync(cursorFileFor(mailPath(), "A1") as string, { force: true })
    deps.store.upsert({
      ...rec,
      status: {
        kind: "done",
        endedAt: "2026-05-30T12:01:00.000Z",
        result: { short: "r", tokens: 1, tools: 1 },
      },
    })
    post("m-bc", "*")
    expect((await resumeAgent("A1", "again", deps)).ok).toBe(true)
    expect(stateOf("A1")).toEqual({ v: 1, offset: statSync(mailPath()).size, shown: [] })
  })
})
