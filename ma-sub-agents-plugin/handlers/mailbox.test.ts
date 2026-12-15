/**
 * Handler test for `Mailbox`: a `post` must render the sent body in the
 * transcript `display`, not only the "Posted to" acknowledgement.
 *
 * @module sub-agents/handlers/mailbox.test
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { AGENT_BIN_ENV } from "@minimal-agent/core/plugin-api/utils/self-spawn"

import { renderFor } from "../../tests/support/prompt-render.ts"
import type { TUIContext } from "../lib/host-types.ts"
import {
  drainUnreadMessages,
  incomingFor,
  mailboxPathFor,
  postMessage,
  readMailbox,
  resetMailboxCursor,
  visibleTo,
} from "../lib/mailbox.ts"
import { resolveSessionsDir } from "../lib/runtime.ts"
import { ENV_ID, ENV_LEAD } from "../lib/spawn-plan.ts"
import { SubagentStore } from "../lib/store.ts"
import { type SubagentRecord, sessionId, subagentId } from "../lib/types.ts"

import mailbox from "./mailbox.ts"

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mailbox-handler-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function ctx(input: Record<string, unknown>): TUIContext {
  return {
    trigger: { type: "tool", name: "SubAgentsMailbox", input, tool_use_id: "t1" },
    packageDir: "/tmp/fake",
    cwd: "/tmp/fake",
    env: { MINIMAL_AGENT_HOME: dir, [ENV_LEAD]: "lead-sid" },
    abort: new AbortController().signal,
    stdout: process.stdout,
    stdin: process.stdin,
    stderr: process.stderr,
    log: { info() {}, warn() {}, error() {}, debug() {} } as never,
  }
}

describe("Mailbox post", () => {
  it("renders the sent body in the display and the kind in the header", async () => {
    const res = await mailbox(
      ctx({ action: "post", to: "*", kind: "handoff", body: "stop editing foo.ts" }),
    )
    expect(res.is_error).toBeFalsy()
    expect(res.content).toContain("Posted to all sub-agents as lead.")
    expect(res.display).toContain("stop editing foo.ts")
    expect(res.displayHeader).toContain("[handoff]")
  })

  it("keeps a multi-line body visible", async () => {
    const res = await mailbox(ctx({ action: "post", to: "*", body: "line one\nline two" }))
    expect(res.display).toContain("line one")
    expect(res.display).toContain("line two")
  })
})

describe("Mailbox continue: the resumed audit record (S1 F11)", () => {
  const LEAD_SID = "ba0ad20f-1111-4111-8111-111111111111"
  const CHILD_SID = "9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978"

  function leadCtx(input: Record<string, unknown>): TUIContext {
    // A harmless child: the worker binary is a script that exits at once.
    const fake = join(dir, "fake-worker.ts")
    writeFileSync(fake, "process.exit(0)\n")
    return {
      ...ctx(input),
      cwd: dir,
      env: {
        // The started child must not see the real HOME.
        HOME: dir,
        MINIMAL_AGENT_HOME: dir,
        [AGENT_BIN_ENV]: `${process.execPath} ${fake}`,
        MINIMAL_AGENT_SUBAGENT_INHERIT: "0",
      },
      agent: { sessionId: LEAD_SID } as never,
      prompts: { render: renderFor("ma-sub-agents-plugin", `${import.meta.dir}/..`) },
    } as unknown as TUIContext
  }

  function seed(status: SubagentRecord["status"]): { mailPath: string } {
    const sessionsDir = resolveSessionsDir({ MINIMAL_AGENT_HOME: dir })
    new SubagentStore(LEAD_SID, { dir: sessionsDir }).upsert({
      id: subagentId("A1"),
      sid: sessionId(CHILD_SID),
      label: "worker",
      type: "inline",
      model: "claude-sonnet-4-6",
      task: "t",
      isolation: "fresh",
      workspace: "inherit-cwd",
      spawnedAt: "2026-12-15T10:00:00.000Z",
      status,
      depth: 1,
      leadSid: sessionId(LEAD_SID),
    })
    return { mailPath: mailboxPathFor(sessionsDir, LEAD_SID) }
  }

  it("S1-a: a continue to a done worker appends one resumed record that is not pushed", async () => {
    const { mailPath } = seed({
      kind: "done",
      endedAt: "2026-12-15T10:01:00.000Z",
      result: { short: "r", tokens: 1, tools: 1 },
    })
    const res = await mailbox(
      leadCtx({ action: "post", to: "A1", kind: "continue", body: "next step" }),
    )
    expect(res.is_error).toBeFalsy()
    expect(res.content).toContain("Resumed A1")
    const records = readMailbox(mailPath)
    expect(records.length).toBe(1)
    expect(records[0]).toMatchObject({ from: "lead", to: "A1", kind: "resumed", body: "next step" })
    // The push drain and the report gate both use this drain: it must be empty.
    expect(drainUnreadMessages(mailPath, "A1")).toEqual([])
    expect(incomingFor(records, "A1")).toEqual([])
    // An explicit read still shows the audit line (S1 4.4 rule 4).
    expect(visibleTo(records, "A1").length).toBe(1)
  })

  it("S1-a: a tool post with the reserved kind gives an error and writes nothing", async () => {
    const { mailPath } = seed({
      kind: "running",
      // A pid that is not live, so no code can signal a real process (not 1, launchd).
      pid: 999999,
      startedAt: "2026-12-15T10:00:00.000Z",
      progress: { tools: 0, tokens: 0 },
    })
    const res = await mailbox(leadCtx({ action: "post", to: "A1", kind: "resumed", body: "x" }))
    expect(res.is_error).toBe(true)
    expect(res.content).toContain("reserved")
    expect(readMailbox(mailPath)).toEqual([])
  })

  it("S1-a: a continue to an ACTIVE worker is a normal post and is delivered", async () => {
    const { mailPath } = seed({
      kind: "running",
      // A pid that is not live, so no code can signal a real process (not 1, launchd).
      pid: 999999,
      startedAt: "2026-12-15T10:00:00.000Z",
      progress: { tools: 0, tokens: 0 },
    })
    const res = await mailbox(
      leadCtx({ action: "post", to: "A1", kind: "continue", body: "go on" }),
    )
    expect(res.is_error).toBeFalsy()
    expect(res.content).toContain("Posted to A1")
    const pushed = drainUnreadMessages(mailPath, "A1")
    expect(pushed.map((m) => m.kind)).toEqual(["continue"])
  })
})

describe("Mailbox post: recipient check (S3 M9)", () => {
  const LEAD_SID = "lead-sid"

  function seedFleet(records: Array<[string, SubagentRecord["status"]]>): string {
    const sessionsDir = resolveSessionsDir({ MINIMAL_AGENT_HOME: dir })
    const store = new SubagentStore(LEAD_SID, { dir: sessionsDir })
    for (const [id, status] of records) {
      store.upsert({
        id: subagentId(id),
        sid: sessionId(`9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a69${id.slice(1).padStart(2, "0")}`),
        label: "w",
        type: "inline",
        model: "m",
        task: "t",
        isolation: "fresh",
        workspace: "inherit-cwd",
        spawnedAt: "2026-12-15T10:00:00.000Z",
        status,
        depth: 1,
        leadSid: sessionId(LEAD_SID),
      })
    }
    return mailboxPathFor(sessionsDir, LEAD_SID)
  }
  const RUN: SubagentRecord["status"] = {
    kind: "running",
    pid: 999999,
    startedAt: "2026-12-15T10:00:00.000Z",
    progress: { tools: 0, tokens: 0 },
  }
  const DONE: SubagentRecord["status"] = {
    kind: "done",
    endedAt: "2026-12-15T10:01:00.000Z",
    result: { short: "r", tokens: 1, tools: 1 },
  }
  function asWorker(id: string, input: Record<string, unknown>): TUIContext {
    const c = ctx(input)
    return { ...c, env: { ...c.env, [ENV_ID]: id } }
  }
  function count(path: string): number {
    return readMailbox(path).length
  }

  it("T9.1 + T9.2: an unknown to is an error, lists the valid ids, and writes nothing", async () => {
    const path = seedFleet([
      ["A1", RUN],
      ["A2", DONE],
      ["A3", { kind: "queued" }],
    ])
    const res = await mailbox(ctx({ action: "post", to: "Peter", body: "hi" }))
    expect(res.is_error).toBe(true)
    expect(res.content).toBe(
      'Mailbox post: no recipient "Peter". Valid: * (each sub-agent that runs now), A1 (running), A3 (queued). 1 more is done or stopped. Use "lead" for the lead, not its name. Nothing was posted.',
    )
    expect(count(path)).toBe(0)
  })

  it("T9.3: a case fold stores the canonical id", async () => {
    const path = seedFleet([["A3", RUN]])
    const res = await mailbox(ctx({ action: "post", to: "a3", body: "hi" }))
    expect(res.is_error).toBeFalsy()
    expect(res.content).toContain("Posted to A3")
    const w = await mailbox(asWorker("A3", { action: "post", to: "LEAD", body: "up" }))
    expect(w.is_error).toBeFalsy()
    expect(readMailbox(path).map((m) => m.to)).toEqual(["A3", "lead"])
  })

  it("T9.4: a post to my own id is an error", async () => {
    const path = seedFleet([["A3", RUN]])
    const w = await mailbox(asWorker("A3", { action: "post", to: "a3", body: "x" }))
    expect(w.is_error).toBe(true)
    expect(w.content).toContain("cannot post to yourself")
    const l = await mailbox(ctx({ action: "post", to: "lead", body: "x" }))
    expect(l.is_error).toBe(true)
    expect(count(path)).toBe(0)
  })

  it("T9.5: the lead display name is not an alias", async () => {
    const path = seedFleet([["A3", RUN]])
    const c = asWorker("A3", { action: "post", to: "Emma", body: "report" })
    const res = await mailbox({ ...c, env: { ...c.env, MINIMAL_AGENT_AGENT_NAME: "Emma" } })
    expect(res.is_error).toBe(true)
    expect(res.content).toContain('Use "lead" for the lead, not its name.')
    expect(res.content).toContain("Valid: lead, * (each sub-agent that runs now).")
    expect(count(path)).toBe(0)
  })

  it("T9.6: a worker post to a done peer is an error, a lead post to a done worker is kept", async () => {
    const path = seedFleet([
      ["A1", RUN],
      ["A2", DONE],
    ])
    const w = await mailbox(asWorker("A1", { action: "post", to: "A2", body: "thanks" }))
    expect(w.is_error).toBe(true)
    expect(w.content).toBe(
      "Mailbox post: A2 is done and gets no mail. Nothing was posted. To reach the lead, post to lead.",
    )
    expect(count(path)).toBe(0)
    const l = await mailbox(ctx({ action: "post", to: "A2", body: "for later" }))
    expect(l.is_error).toBeFalsy()
    expect(count(path)).toBe(1)
  })

  it("T9.7 (review R1): a post with no to is a broadcast to *", async () => {
    const path = seedFleet([["A1", RUN]])
    const res = await mailbox(asWorker("A1", { action: "post", body: "report" }))
    expect(res.is_error).toBeFalsy()
    expect(res.content).toContain("Posted to all sub-agents as A1.")
    expect(readMailbox(path).map((m) => m.to)).toEqual(["*"])
  })

  it("R4: one ended peer uses is, two use are", async () => {
    seedFleet([
      ["A1", RUN],
      ["A2", DONE],
      ["A3", DONE],
    ])
    const res = await mailbox(ctx({ action: "post", to: "Peter", body: "hi" }))
    expect(res.content).toContain(" 2 more are done or stopped.")
  })

  it("E20: a list or all gives a hint", async () => {
    seedFleet([["A3", RUN]])
    const list = await mailbox(ctx({ action: "post", to: "A3,A4", body: "x" }))
    expect(list.content).toContain(" One recipient per post.")
    const all = await mailbox(ctx({ action: "post", to: "All", body: "x" }))
    expect(all.content).toContain(" Use * for all.")
  })

  it("E12: with no fleet file, only lead and * are valid", async () => {
    const w = await mailbox(asWorker("A1", { action: "post", to: "A2", body: "x" }))
    expect(w.is_error).toBe(true)
    expect(w.content).toContain("Valid: lead, * (each sub-agent that runs now).")
    const ok = await mailbox(asWorker("A1", { action: "post", to: "lead", body: "x" }))
    expect(ok.is_error).toBeFalsy()
  })

  it("T9.8: kind resumed in any case is an error and writes nothing", async () => {
    const path = seedFleet([["A1", RUN]])
    const res = await mailbox(ctx({ action: "post", to: "A1", kind: "Resumed", body: "x" }))
    expect(res.is_error).toBe(true)
    expect(res.content).toBe(
      "Mailbox post: kind resumed is reserved. Use note, claim, blocker, handoff or continue. Nothing was posted.",
    )
    expect(count(path)).toBe(0)
  })
})

describe("Mailbox read: since (S3 M6)", () => {
  it("T6.1: a since with no zone is an error that shows the form", async () => {
    const res = await mailbox(ctx({ action: "read", since: "11:58:45" }))
    expect(res.is_error).toBe(true)
    expect(res.content).toBe(
      'Mailbox read: since must be a full ISO time with a zone, for example 2026-12-15T11:58:45.000Z. Got "11:58:45".',
    )
  })

  it("T6.2: a since with Z and no ms keeps a message later in the same second", async () => {
    await mailbox(ctx({ action: "post", to: "*", body: "now" }))
    const since = `${new Date(Date.now() - 1000).toISOString().slice(0, 19)}Z`
    const res = await mailbox(ctx({ action: "read", since }))
    expect(res.is_error).toBeFalsy()
    expect(res.content).toContain("[note] now")
  })
})

describe("Mailbox read: flags and marks (S3 M5, M1)", () => {
  function worker(input: Record<string, unknown>): TUIContext {
    const c = ctx(input)
    return { ...c, env: { ...c.env, [ENV_ID]: "A1" } }
  }
  function mailPath(): string {
    return mailboxPathFor(resolveSessionsDir({ MINIMAL_AGENT_HOME: dir }), "lead-sid")
  }
  function put(id: string, from: string, to: string, ts: string): void {
    postMessage(mailPath(), { id, ts, from, to, kind: "note", body: `b-${id}` })
  }
  beforeEach(() => resetMailboxCursor())
  afterEach(() => resetMailboxCursor())

  it("T5.1: own line has (sent), a pushed line no flag, an unseen line (new)", async () => {
    put("m-own", "A1", "lead", "2026-12-15T11:00:01.000Z")
    put("m-push", "lead", "A1", "2026-12-15T11:00:02.000Z")
    expect(drainUnreadMessages(mailPath(), "A1").map((m) => m.id)).toEqual(["m-push"])
    put("m-new", "lead", "A1", "2026-12-15T11:00:03.000Z")
    const res = await mailbox(worker({ action: "read" }))
    expect(res.content).toBe(
      [
        "Messages for A1 (3, 1 new, 1 sent by you).",
        "11:00:01  m-own  A1 → lead [note] b-m-own  (sent)",
        "11:00:02  m-push  lead → A1 [note] b-m-push",
        "11:00:03  m-new  lead → A1 [note] b-m-new  (new)",
      ].join("\n"),
    )
    expect(res.displayHeader).toContain("read (3, 1 new)")
  })

  it("T1.1: read marks the mail it shows, so the push drain does not send it again", async () => {
    put("m-x", "lead", "A1", "2026-12-15T11:00:01.000Z")
    await mailbox(worker({ action: "read" }))
    expect(drainUnreadMessages(mailPath(), "A1")).toEqual([])
    const again = await mailbox(worker({ action: "read" }))
    expect(again.content).toContain("(1, 0 new, 0 sent by you)")
  })

  it("E3: since hides old unread mail, and the push still sends it", async () => {
    put("m-old", "lead", "A1", "2026-12-15T11:00:01.000Z")
    put("m-late", "lead", "A1", "2026-12-15T11:00:05.000Z")
    const res = await mailbox(worker({ action: "read", since: "2026-12-15T11:00:03Z" }))
    expect(res.content).toContain("m-late")
    expect(res.content).not.toContain("m-old")
    expect(drainUnreadMessages(mailPath(), "A1").map((m) => m.id)).toEqual(["m-old"])
  })

  it("header counts the newest 30 of a longer list", async () => {
    for (let i = 0; i < 32; i++) {
      put(`m-${i}`, "lead", "A1", `2026-12-15T11:00:${String(i).padStart(2, "0")}.000Z`)
    }
    const res = await mailbox(worker({ action: "read" }))
    expect(res.content.split("\n")[0]).toBe(
      "Messages for A1 (newest 30 of 32, 30 new, 0 sent by you).",
    )
    expect(drainUnreadMessages(mailPath(), "A1").map((m) => m.id)).toEqual(["m-0", "m-1"])
  })

  it("T5.2: empty texts", async () => {
    expect((await mailbox(worker({ action: "read" }))).content).toBe("No messages for A1.")
    const since = await mailbox(worker({ action: "read", since: "2026-12-15T11:58:45.000Z" }))
    expect(since.content).toBe("No messages for A1 after 2026-12-15T11:58:45.000Z.")
  })
})
