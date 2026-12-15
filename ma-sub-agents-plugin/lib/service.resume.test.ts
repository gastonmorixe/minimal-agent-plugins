/**
 * `resumeAgent` moves the old stream and log aside, so a continue gets a new
 * stream (S1 4.3 Part 1, E4, E5, E11). Tests R5, R5b, R5c.
 *
 * @module sub-agents/lib/service.resume.test
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { renderFor } from "../../tests/support/prompt-render.ts"

import { resumeAgent, type ServiceDeps, spawnAgent } from "./service.ts"
import { SubagentStore } from "./store.ts"
import { sessionId } from "./types.ts"

const testRender = renderFor("ma-sub-agents-plugin", `${import.meta.dirname}/..`)

const LEAD = sessionId("ba0ad20f-1111-4111-8111-111111111111")
const FIXED_SID = "9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978"

function makeDeps(
  dir: string,
  over: Partial<ServiceDeps> = {},
): ServiceDeps & { launched: string[][] } {
  const launched: string[][] = []
  return {
    store: new SubagentStore(LEAD, { dir }),
    spawnDeps: {
      launch: (argv) => {
        launched.push([...argv])
        return 5000 + launched.length
      },
    },
    agentBin: ["minimal-agent"],
    leadSid: LEAD,
    depth: 0,
    cwd: "/repo",
    sessionsDir: dir,
    defaultModel: "claude-sonnet-4-6",
    newSid: () => FIXED_SID,
    now: () => new Date("2026-05-30T12:00:00.000Z"),
    launched,
    renderPrompt: testRender,
    ...over,
  }
}

describe("resumeAgent: a new stream for each run (S1 4.3 Part 1)", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "subagents-resume-"))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const live = (d: string) => join(d, `${FIXED_SID}.stream.ndjson`)
  const sentinel = (d: string) => join(d, `${FIXED_SID}.result.json`)
  const archive = (d: string, n: number) => join(d, `${FIXED_SID}.stream.${n}.ndjson`)

  /** A done worker A1 whose run left `streamText` in the live stream. */
  async function doneWorker(over: Partial<ServiceDeps> = {}) {
    const deps = makeDeps(dir, {
      spawnDeps: {
        launch: (argv, opts) => {
          deps.launched.push([...argv])
          // As `realSpawnDeps`: the launch opens (creates) the stream file in append mode.
          if (opts.streamPath) writeFileSync(opts.streamPath, "", { flag: "a" })
          return 5000 + deps.launched.length
        },
      },
      ...over,
    })
    const sp = await spawnAgent({ task: "job" }, deps)
    expect(sp.ok).toBe(true)
    const rec = deps.store.get("A1")
    if (!rec) throw new Error("test setup: no A1")
    deps.store.upsert({
      ...rec,
      status: {
        kind: "done",
        endedAt: "2026-05-30T12:01:00.000Z",
        result: { short: "r1", tokens: 1, tools: 1 },
      },
    })
    return deps
  }

  it("R5: moves the old stream to <sid>.stream.1.ndjson and starts a 0-byte stream", async () => {
    const deps = await doneWorker()
    writeFileSync(live(dir), "run 1\n")
    writeFileSync(join(dir, `${FIXED_SID}.log`), "old SIGTERM\n")
    const r = await resumeAgent("A1", "next", deps)
    expect(r.ok).toBe(true)
    expect(readFileSync(archive(dir, 1), "utf-8")).toBe("run 1\n")
    expect(readFileSync(live(dir), "utf-8")).toBe("")
    // E5: the log moves with the same n.
    expect(readFileSync(join(dir, `${FIXED_SID}.log.1`), "utf-8")).toBe("old SIGTERM\n")
    expect(existsSync(join(dir, `${FIXED_SID}.log`))).toBe(false)
  })

  it("R5b: two continues in a row keep both archives (first free n)", async () => {
    const deps = await doneWorker()
    writeFileSync(live(dir), "run 1\n")
    expect((await resumeAgent("A1", "next", deps)).ok).toBe(true)
    writeFileSync(live(dir), "run 2\n")
    const rec = deps.store.get("A1")
    if (!rec) throw new Error("no A1")
    deps.store.upsert({
      ...rec,
      status: {
        kind: "done",
        endedAt: "2026-05-30T12:02:00.000Z",
        result: { short: "r2", tokens: 1, tools: 1 },
      },
    })
    expect((await resumeAgent("A1", "again", deps)).ok).toBe(true)
    expect(readFileSync(archive(dir, 1), "utf-8")).toBe("run 1\n")
    expect(readFileSync(archive(dir, 2), "utf-8")).toBe("run 2\n")
    expect(readFileSync(live(dir), "utf-8")).toBe("")
  })

  it("R5c (a): a failed rename returns an error and launches nothing", async () => {
    const deps = await doneWorker({
      runFileOps: {
        exists: existsSync,
        rename: () => {
          throw new Error("EACCES")
        },
      },
    })
    writeFileSync(live(dir), "run 1\n")
    writeFileSync(sentinel(dir), '{"short":"run 1"}')
    const before = deps.launched.length
    const r = await resumeAgent("A1", "next", deps)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain("EACCES")
    // Review m4: the old sentinel stays when the archive fails.
    expect(readFileSync(sentinel(dir), "utf-8")).toBe('{"short":"run 1"}')
    expect(deps.launched.length).toBe(before)
    expect(deps.store.get("A1")?.status.kind).toBe("done")
    expect(readFileSync(live(dir), "utf-8")).toBe("run 1\n")
  })

  it("R5c (b): a failed launch moves the archive back, and the record stays terminal", async () => {
    const deps = await doneWorker()
    writeFileSync(live(dir), "run 1\n")
    const failing = {
      ...deps,
      spawnDeps: {
        launch: () => {
          throw new Error("ENOENT")
        },
      },
    }
    writeFileSync(sentinel(dir), '{"short":"run 1"}')
    const r = await resumeAgent("A1", "next", failing)
    expect(r.ok).toBe(false)
    // Review m4: the old sentinel stays when the launch fails.
    expect(readFileSync(sentinel(dir), "utf-8")).toBe('{"short":"run 1"}')
    expect(readFileSync(live(dir), "utf-8")).toBe("run 1\n")
    expect(existsSync(archive(dir, 1))).toBe(false)
    expect(deps.store.get("A1")?.status.kind).toBe("done")
  })
})
