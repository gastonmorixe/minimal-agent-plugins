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
  readMailbox,
  visibleTo,
} from "../lib/mailbox.ts"
import { resolveSessionsDir } from "../lib/runtime.ts"
import { ENV_LEAD } from "../lib/spawn-plan.ts"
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
      ctx({ action: "post", to: "A3", kind: "handoff", body: "stop editing foo.ts" }),
    )
    expect(res.is_error).toBeFalsy()
    expect(res.content).toContain("Posted to A3 as lead.")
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
