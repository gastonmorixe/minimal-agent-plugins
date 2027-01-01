/**
 * Tests with real agent processes: the exit, a crash, and two agents in one pane.
 * Each process gets only the variables of `FakeRex.env`.
 */

import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { assertFakeOnly, FakeRex, until } from "../__fixtures__/fake-rex.ts"

const CHILD = join(import.meta.dir, "..", "__fixtures__", "agent-child.ts")

class Agent {
  private readonly child
  private readonly lines: AsyncIterator<string>

  constructor(rex: FakeRex, sid: string, title: string, env: Record<string, string>) {
    assertFakeOnly(env, rex.program, rex.project)
    this.child = Bun.spawn([process.execPath, CHILD, rex.program, sid, title], {
      cwd: rex.project,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })
    this.lines = readLines(this.child.stdout)
  }

  /** Wait for the next answer. */
  async expectLine(expected: string): Promise<void> {
    const { value } = await this.lines.next()
    if (value !== expected) {
      throw new Error(`got ${value}: ${await new Response(this.child.stderr).text()}`)
    }
  }

  send(command: string, value?: string): void {
    void this.child.stdin.write(`${JSON.stringify([command, value])}\n`)
    void this.child.stdin.flush()
  }

  /** Close stdin, so the process ends when no work is left. */
  async endInput(): Promise<number> {
    const before = performance.now()
    await this.child.stdin.end()
    await this.child.exited
    return performance.now() - before
  }

  async settle(): Promise<void> {
    this.send("idle")
    await this.expectLine("idle")
  }

  async title(title: string): Promise<void> {
    this.send("title", title)
    await this.expectLine("title")
    await this.settle()
  }

  /** End the process, and give its exit code, stderr and time. */
  async end(how: "exit" | "crash" | "SIGINT" | "SIGKILL") {
    const before = performance.now()
    if (how === "exit" || how === "crash") this.send(how)
    else this.child.kill(how)
    const code = await this.child.exited
    const ms = performance.now() - before
    return { code, ms, stderr: await new Response(this.child.stderr).text() }
  }

  kill(): void {
    this.child.kill("SIGKILL")
  }
}

async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let rest = ""
  for await (const chunk of stream) {
    rest += decoder.decode(chunk, { stream: true })
    const parts = rest.split("\n")
    rest = parts.pop() ?? ""
    yield* parts
  }
}

let rex: FakeRex
let agents: Agent[]
beforeEach(() => {
  rex = new FakeRex()
  agents = []
})
afterEach(() => {
  for (const agent of agents) agent.kill()
  rex.dispose()
})

async function start(sid: string, title = "", extra: Record<string, string> = {}): Promise<Agent> {
  const agent = new Agent(rex, sid, title, rex.env(extra))
  agents.push(agent)
  await agent.expectLine("started")
  await agent.settle()
  return agent
}

describe("exit", () => {
  test("a normal exit restores the name", async () => {
    const agent = await start("a", "Title A")
    expect(rex.label()).toBe("Title A")
    expect(await agent.end("exit")).toMatchObject({ code: 0, stderr: "" })
    expect(rex.label()).toBe("shell")
    expect(rex.record()).toBeNull()
  })

  test("SIGINT restores the name", async () => {
    const agent = await start("a")
    await agent.title("Title A")
    expect(rex.label()).toBe("Title A")
    expect(await agent.end("SIGINT")).toMatchObject({ code: 130, stderr: "" })
    expect(rex.label()).toBe("shell")
  })

  test("a crash restores the name and keeps the error", async () => {
    const agent = await start("a", "Title A")
    const { code, stderr } = await agent.end("crash")
    expect(code).not.toBe(0)
    expect(stderr).toContain("test crash")
    expect(rex.label()).toBe("shell")
  })

  test("SIGKILL leaves the name, and the next start repairs it", async () => {
    const agent = await start("a", "Title A")
    await agent.end("SIGKILL")
    expect(rex.label()).toBe("Title A")
    const next = await start("b")
    expect(rex.label()).toBe("shell")
    expect(rex.record()).toBeNull()
    await next.end("exit")
  })

  test.each(["inspect", "rename"] as const)(
    "%s ignores SIGTERM: the exit takes less than 1 s",
    async (command) => {
      const agent = await start("a", "Title A")
      rex.setMode(command, "hang")
      const { code, ms } = await agent.end("exit")
      expect(code).toBe(0)
      expect(ms).toBeLessThan(1000)
      expect(rex.record()).toMatchObject({ before: "shell", written: ["Title A"] })
    },
  )
})

test("a rex that hangs does not keep the process alive", async () => {
  rex.setMode("inspect", "hang")
  const agent = new Agent(rex, "a", "Title A", rex.env())
  agents.push(agent)
  await agent.expectLine("started")
  await until(() => rex.calls().length === 1)
  // The limit of the call is 3 s.
  expect(await agent.endInput()).toBeLessThan(2000)
})

describe("two agents in one pane", () => {
  test("the second agent changes nothing while the first one lives, then takes the record", async () => {
    const a = await start("a", "Title A")
    const record = rex.record()
    const calls = rex.calls().length

    // 1. B starts with no title.
    const b = await start("b")
    // 2. B gets a title, then a different agent C exits.
    await b.title("Title B")
    const c = await start("c", "Title C")
    await c.end("exit")
    expect(rex.label()).toBe("Title A")
    expect(rex.record()).toEqual(record)
    expect(rex.calls()).toHaveLength(calls)

    // 3. A dies with no cleanup. B takes the record.
    await a.end("SIGKILL")
    await b.title("Title B2")
    expect(rex.label()).toBe("Title B2")
    await b.end("exit")
    expect(rex.label()).toBe("shell")
    expect(rex.record()).toBeNull()
  })

  test("the exit of an agent that does not own the record changes nothing", async () => {
    const a = await start("a", "Title A")
    const b = await start("b")
    await b.title("Title B")
    await b.end("exit")
    expect(rex.label()).toBe("Title A")
    await a.end("exit")
    expect(rex.label()).toBe("shell")
  })

  test("a different agent home sees a user name", async () => {
    const a = await start("a", "Title A")
    const b = await start("b", "Title B", { MINIMAL_AGENT_HOME: join(rex.root, "other-home") })
    await b.end("exit")
    expect(rex.label()).toBe("Title A")
    await a.end("exit")
    expect(rex.label()).toBe("shell")
  })
})

describe("with the real loader of core and the manifest", () => {
  /** A plugin root with only this plugin. */
  function loaderEnv(): Record<string, string> {
    const root = join(rex.root, "plugins")
    mkdirSync(root)
    symlinkSync(join(import.meta.dir, ".."), join(root, "ma-rex-plugin"))
    return { MA_REX_TEST_LOADER: root }
  }

  test("title.saved renames the pane, and the exit restores it", async () => {
    const agent = await start("a", "", loaderEnv())
    expect(rex.calls()).toEqual([])
    await agent.title("Title A")
    expect(rex.label()).toBe("Title A")
    expect(await agent.end("exit")).toMatchObject({ code: 0, stderr: "" })
    expect(rex.label()).toBe("shell")
  })

  test("a resume reads the saved title through the host", async () => {
    const line = { kind: "title", v: 1, sid: "a", title: "Saved", source: "ai", at: "2026-01-01" }
    const sessions = join(rex.agentHome, "sessions")
    mkdirSync(sessions)
    // The host gives a title only for a session that has a file.
    writeFileSync(join(sessions, "a.jsonl"), "")
    writeFileSync(join(sessions, "index-meta.jsonl"), `${JSON.stringify(line)}\n`)
    const agent = await start("a", "", loaderEnv())
    expect(rex.label()).toBe("Saved")
    await agent.end("exit")
    expect(rex.label()).toBe("shell")
  })
})
