/**
 * Process lifecycle of {@link LspClient} against a real child process (the
 * fake server): SIGTERM, then SIGKILL, and no server after the host exits.
 */
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import {
  alive,
  type FakeProject,
  type FakeServerOptions,
  fakeProject,
  waitFor,
} from "../__fixtures__/lsp-harness.ts"

import { LspClient } from "./lsp-client.ts"

const HOST = join(import.meta.dir, "..", "__fixtures__", "lsp-host.ts")

const projects: FakeProject[] = []
function project(options?: FakeServerOptions): FakeProject {
  const p = fakeProject(options)
  projects.push(p)
  return p
}
afterEach(() => {
  for (const p of projects.splice(0)) p.cleanup()
})

/** Record each signal that the client sends to its child. */
function recordSignals(client: LspClient): unknown[] {
  const proc = Reflect.get(client, "proc") as { kill: (signal?: string) => boolean }
  const kill = proc.kill.bind(proc)
  const sent: unknown[] = []
  proc.kill = (signal) => {
    sent.push(signal ?? "SIGTERM")
    return kill(signal)
  }
  return sent
}

describe("LspClient dispose", () => {
  it("stops a server that ignores SIGTERM", async () => {
    const p = project({ ignoreSigterm: true })
    const client = new LspClient([p.bin], p.root)
    await client.whenReady()
    const [pid] = p.pids()
    const sent = recordSignals(client)
    client.dispose()
    expect(await waitFor(() => !alive(pid), 1500)).toBe(true)
    expect(sent).toEqual(["SIGTERM", "SIGKILL"])
  })

  it("sends no SIGKILL to a server that exits on SIGTERM", async () => {
    const p = project()
    const client = new LspClient([p.bin], p.root)
    await client.whenReady()
    const [pid] = p.pids()
    const sent = recordSignals(client)
    client.dispose()
    expect(await waitFor(() => !alive(pid), 1500)).toBe(true)
    // Wait past the grace time: a late SIGKILL would show here.
    await Bun.sleep(700)
    client.dispose()
    expect(sent).toEqual(["SIGTERM"])
  })

  it("stops the server when a write to it fails", async () => {
    const p = project()
    const client = new LspClient([p.bin], p.root)
    await client.whenReady()
    const [pid] = p.pids()
    // The client is dead from here, and nobody calls dispose.
    const proc = Reflect.get(client, "proc") as { stdin: { emit: (e: string, x: Error) => void } }
    proc.stdin.emit("error", new Error("write EPIPE"))
    expect(client.dead).toBe(true)
    expect(await waitFor(() => !alive(pid), 1500)).toBe(true)
  })

  it("fails a request on a dead client at once", async () => {
    const p = project()
    const client = new LspClient([p.bin], p.root)
    await client.whenReady()
    client.dispose()
    await waitFor(() => !alive(p.pids()[0]))
    const result = await Promise.race([
      client.pullDiagnostics(p.file).catch((e: Error) => e.message),
      Bun.sleep(500).then(() => "no answer"),
    ])
    expect(result).toBe("lsp client died")
  })
})

describe("host signal", () => {
  it("stops the servers and leaves the signal to a host that owns it", async () => {
    const p = project({ ignoreSigterm: true })
    const host = Bun.spawn([process.execPath, HOST, "owner", p.root], {
      env: { ...process.env, MINIMAL_AGENT_CONFIG_PATH: join(p.root, "none.jsonc") },
      stdout: "ignore",
      stderr: "pipe",
    })
    try {
      expect(await new Response(host.stderr).text()).toBe("")
      expect(await host.exited).toBe(0)
    } finally {
      host.kill("SIGKILL")
    }
  }, 20_000)
})

describe("host exit", () => {
  const cases: [mode: string, options: FakeServerOptions][] = [
    ["exit", {}],
    ["SIGTERM", {}],
    ["SIGINT", {}],
    ["boot", { hangInit: true }],
    ["disposed", {}],
  ]
  for (const [mode, options] of cases) {
    it(`leaves no server alive (${mode})`, async () => {
      const p = project({ ...options, ignoreSigterm: true })
      const host = Bun.spawn([process.execPath, HOST, mode, p.root], {
        env: { ...process.env, MINIMAL_AGENT_CONFIG_PATH: join(p.root, "none.jsonc") },
        stdout: "ignore",
        stderr: "inherit",
      })
      try {
        await host.exited
      } finally {
        host.kill("SIGKILL")
      }
      // With a signal mode, the signal must end the host, not its `process.exit`.
      expect(String(host.signalCode)).toBe(mode.startsWith("SIG") ? mode : "null")
      expect(p.pids()).toHaveLength(1)
      expect(await waitFor(() => !alive(p.pids()[0]), 1500)).toBe(true)
    }, 15_000)
  }
})
