import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import type {
  EventHandlerContext,
  HookHandlerContext,
} from "@minimal-agent/core/plugin-api/types/plugin"

import { assertFakeOnly, FakeRex } from "../__fixtures__/fake-rex.ts"

import { PaneTitleRuntime } from "./runtime.ts"

let rex: FakeRex
beforeEach(() => {
  rex = new FakeRex()
})
afterEach(() => rex.dispose())

const START = { source: "startup", sid: "s1", cwd: "/", model: "m" }

/** A context with a fake environment, checked before each use. */
function context(extra: Record<string, unknown> = {}): HookHandlerContext & EventHandlerContext {
  const env = rex.env()
  assertFakeOnly(env, rex.program, rex.project)
  return {
    env,
    cwd: rex.project,
    run: { mode: "repl", interactive: true },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    agent: { sessionId: "s1", pid: 1, model: "m", version: "0" },
    ...extra,
  } as unknown as HookHandlerContext & EventHandlerContext
}

const withTitle = (title: string | null) => context({ host: { sessions: { title: () => title } } })

const saved = (payload: unknown) => context({ payload })

describe("session.willStart", () => {
  test("a resume with a saved title renames with no title.saved", async () => {
    const runtime = new PaneTitleRuntime()
    runtime.sessionStarted({ ...START, source: "resume" }, withTitle("Saved title"))
    await runtime.idle()
    expect(rex.label()).toBe("Saved title")
  })

  test("returns before a slow rex ends", async () => {
    rex.setMode("inspect", "slow")
    const runtime = new PaneTitleRuntime()
    const before = performance.now()
    expect(runtime.sessionStarted(START, withTitle("A"))).toBeUndefined()
    expect(performance.now() - before).toBeLessThan(200)
    await runtime.idle()
    expect(rex.label()).toBe("A")
  })

  test("compact, bad payloads, no title and no host do nothing", async () => {
    const runtime = new PaneTitleRuntime()
    runtime.sessionStarted({ ...START, source: "compact" }, withTitle("A"))
    runtime.sessionStarted(null, withTitle("A"))
    runtime.sessionStarted({ source: "startup" }, withTitle("A"))
    runtime.sessionStarted(START, withTitle(null))
    runtime.sessionStarted(START, withTitle("\u202e"))
    runtime.sessionStarted(START, context())
    await runtime.idle()
    expect(rex.calls()).toEqual([])
  })
})

describe("title.saved", () => {
  test("a title of this session gives one clean rename", async () => {
    const runtime = new PaneTitleRuntime()
    runtime.sessionStarted(START, withTitle(null))
    runtime.titleSaved(saved({ sid: "s1", title: "-x\u001b[31m $(id)\n\u202ey", source: "ai" }))
    await runtime.idle()
    expect(rex.renames()).toEqual(["-x [31m $(id) y"])
  })

  test("with no session start, the agent session id counts", async () => {
    const runtime = new PaneTitleRuntime()
    runtime.titleSaved(saved({ sid: "s2", title: "Other" }))
    runtime.titleSaved(saved({ sid: "s1", title: "Ours" }))
    await runtime.idle()
    expect(rex.renames()).toEqual(["Ours"])
  })

  test("another session, bad types and an empty title do nothing", async () => {
    const runtime = new PaneTitleRuntime()
    runtime.sessionStarted({ ...START, sid: "s9" }, withTitle(null))
    for (const payload of [
      { sid: "s1", title: "A" },
      { sid: "s9", title: 5 },
      { sid: 9, title: "A" },
      { sid: "s9", title: " \0 " },
      { sid: "s9" },
      null,
      "text",
    ]) {
      runtime.titleSaved(saved(payload))
    }
    await runtime.idle()
    expect(rex.calls()).toEqual([])
  })

  test("a closed gate starts no process and gives one debug line", async () => {
    const lines: string[] = []
    const log = { debug: (_source: string, line: string) => lines.push(line) }
    const runtime = new PaneTitleRuntime()
    const payload = { sid: "s1", title: "A" }
    for (let i = 0; i < 2; i++) {
      runtime.titleSaved(context({ payload, log, run: { mode: "one-shot", interactive: false } }))
    }
    await runtime.idle()
    expect(rex.calls()).toEqual([])
    expect(lines).toEqual(["off: not the interactive REPL"])
  })
})
