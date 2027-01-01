/**
 * Shared lifecycle and guard of {@link PersistentLspProvider}. The server here
 * is a THIRD one that the plugin does not have: a new LSP gets all of this from
 * its definition only. Each server is a real child process.
 */
import { ChildProcess } from "node:child_process"
import { join } from "node:path"

import { afterEach, describe, expect, it, spyOn } from "bun:test"

import type { PluginLogger } from "@minimal-agent/core/plugin-api/types/plugin"

import {
  alive,
  type FakeProject,
  type FakeServerOptions,
  fakeProject,
  waitFor,
} from "../__fixtures__/lsp-harness.ts"

import type { LspMemoryConfig } from "./config.ts"
import { LspSession } from "./lsp-session.ts"
import { type LspServerDefinition, PersistentLspProvider } from "./persistent-lsp-provider.ts"
import { type MemorySampler, sampleMemory } from "./process-memory.ts"

const projects: FakeProject[] = []
const providers: PersistentLspProvider[] = []
function project(options?: FakeServerOptions): FakeProject {
  const p = fakeProject(options)
  projects.push(p)
  return p
}
afterEach(() => {
  for (const p of providers.splice(0)) p.dispose()
  for (const p of projects.splice(0)) p.cleanup()
})

type Definition = Partial<LspServerDefinition>

/** A provider for the made-up `gopher` server. */
function gopher(
  p: FakeProject,
  session?: LspSession,
  over: Definition = {},
): PersistentLspProvider {
  const provider = new PersistentLspProvider(
    {
      id: "gopher",
      kind: "type",
      files: /\.ts$/,
      checks: "Gopher",
      command: [p.bin],
      pullTimeoutMs: 300,
      breaker: { maxFailures: 100 },
      ...over,
    },
    p.root,
    session,
  )
  providers.push(provider)
  return provider
}

const MEMORY: LspMemoryConfig = { limitMb: 100, limitMbByServer: {}, checkIntervalMs: 20 }

/** A session with an injected sampler. The default sampler reports 5 MB. */
function sessionWith(sample: MemorySampler = async () => 5, memory: Partial<LspMemoryConfig> = {}) {
  return new LspSession({ ...MEMORY, ...memory }, sample)
}

type Line = [level: string, source: string, message: string, data: unknown]

/** A logger that records each call. */
function recorder(): { log: PluginLogger; lines: Line[] } {
  const lines: Line[] = []
  const log = new Proxy({} as PluginLogger, {
    get: (_t, level: string) => (source: string, message: string, data: unknown) =>
      lines.push([level, source, message, data]),
  })
  return { log, lines }
}

const text = "export const a = 1\n"
const gone = (p: FakeProject) => waitFor(() => p.pids().every((pid) => !alive(pid)), 1500)

/** Run `fn` and give each signal that a client sent to its server. */
async function signalsOf(fn: () => Promise<unknown>): Promise<unknown[]> {
  const kill = spyOn(ChildProcess.prototype, "kill")
  try {
    await fn()
    return kill.mock.calls.map(([signal]) => signal ?? "SIGTERM")
  } finally {
    kill.mockRestore()
  }
}

describe("stop", () => {
  const timeouts: [name: string, options: FakeServerOptions, over: Definition][] = [
    ["pull", { hangPull: true }, {}],
    ["boot", { hangInit: true }, { initTimeoutMs: 400 }],
  ]
  for (const [name, options, over] of timeouts) {
    it(`sends SIGKILL at once after a ${name} timeout`, async () => {
      const p = project({ ...options, ignoreSigterm: true })
      const provider = gopher(p, sessionWith(), over)
      const signals = await signalsOf(async () => {
        expect(await provider.check(p.file, text)).toEqual([])
        expect(await gone(p)).toBe(true)
      })
      expect(p.pids()).toHaveLength(1)
      expect(signals).toEqual(["SIGKILL"])
    })
  }

  it("does not wait for a slow memory sample after a timeout, and still uses it", async () => {
    const p = project({ ignoreSigterm: true, hangPull: true })
    const { log, lines } = recorder()
    let answer = (_mb: number): void => {}
    const session = sessionWith(() => new Promise((resolve) => (answer = resolve)), {
      checkIntervalMs: 60_000,
    })
    const provider = gopher(p, session)
    // The sample has no value yet, and the server is gone.
    await session.run({ log }, () => provider.check(p.file, text))
    expect(await gone(p)).toBe(true)
    expect(lines.map((l) => l[1])).toEqual(["lsp-timeout"])
    answer(150)
    expect(await waitFor(() => lines.length === 2)).toBe(true)
    expect(lines[1]?.[1]).toBe("lsp-memory")
    await provider.check(p.file, text)
    expect(p.pids()).toHaveLength(1)
  })

  const newer: [state: string, sources: string[]][] = [
    // It did not answer yet, so no "checks are on" can come after the block.
    ["boots", ["warn lsp-timeout", "warn lsp-memory"]],
    ["answered", ["warn lsp-timeout", "notice lsp-timeout", "warn lsp-memory"]],
  ]
  for (const [state, sources] of newer) {
    it(`stops a newer server that ${state} when a late sample is above the limit`, async () => {
      const p = project({ hangPull: true })
      const { log, lines } = recorder()
      let late: ((mb: number) => void) | undefined
      // Only the sample of the first server is slow.
      const session = sessionWith(
        () => (late ? Promise.resolve(5) : new Promise((resolve) => (late = resolve))),
        { checkIntervalMs: 60_000 },
      )
      const provider = gopher(p, session)
      const check = () => session.run({ log }, () => provider.check(p.file, text))
      await check()
      p.configure({})
      const second = check()
      if (state === "answered") await second
      expect(await waitFor(() => p.pids().length === 2)).toBe(true)
      late?.(150)
      await second
      await check()
      expect(lines.map((l) => `${l[0]} ${l[1]}`)).toEqual(sources)
      expect(await gone(p)).toBe(true)
      expect(p.pids()).toHaveLength(2)
    })
  }

  it("sends SIGTERM first when the provider is disposed", async () => {
    const p = project()
    const provider = gopher(p, sessionWith())
    await provider.check(p.file, text)
    const signals = await signalsOf(async () => {
      provider.dispose()
      expect(await gone(p)).toBe(true)
    })
    expect(signals).toEqual(["SIGTERM"])
  })

  it("stops a server that is still booting", async () => {
    const p = project({ ignoreSigterm: true, hangInit: true })
    const provider = gopher(p, sessionWith())
    const check = provider.check(p.file, text)
    expect(await waitFor(() => p.pids().length === 1)).toBe(true)
    provider.dispose()
    expect(await gone(p)).toBe(true)
    expect(await check).toEqual([])
  })

  it("starts no server after dispose", async () => {
    const p = project()
    const provider = gopher(p, sessionWith())
    provider.dispose()
    expect(await provider.check(p.file, text)).toEqual([])
    expect(p.pids()).toEqual([])
  })
})

describe("memory guard", () => {
  it("stops an idle server above the limit, warns once, and does not start it again", async () => {
    const p = project({ ignoreSigterm: true })
    let rss = 5
    const { log, lines } = recorder()
    const session = sessionWith(async () => rss)
    const provider = gopher(p, session, { memoryHint: "Look at the burrow." })
    await session.run({ log }, () => provider.check(p.file, text))
    expect(provider.isActive()).toBe(true)
    // No check is in progress here: the timer finds it.
    const signals = await signalsOf(async () => {
      rss = 150
      expect(await gone(p)).toBe(true)
    })
    expect(signals).toEqual(["SIGKILL"])
    for (let i = 0; i < 3; i++) {
      expect(await session.run({ log }, () => provider.check(p.file, text))).toEqual([])
    }
    expect(p.pids()).toHaveLength(1)
    expect(lines).toEqual([
      [
        "warn",
        "lsp-memory",
        `gopher used 150 MB (limit 100 MB) for ${p.root} and was stopped. Gopher checks are off for this root until Minimal Agent restarts. Look at the burrow. To change the limit, set plugins.diagnostics.lspMemory.limitMb.`,
        { server: "gopher", root: p.root, reason: "memory-limit", rssMb: 150, limitMb: 100 },
      ],
    ])
  })

  it("names the setting of the server when it has its own limit", async () => {
    const p = project({ hangPull: true })
    const { log, lines } = recorder()
    const session = sessionWith(async () => 150, { limitMbByServer: { gopher: 90 } })
    await session.run({ log }, () => gopher(p, session).check(p.file, text))
    expect(lines).toHaveLength(1)
    expect(lines[0]?.[2]).toContain("(limit 90 MB)")
    expect(lines[0]?.[2]).toEndWith("set plugins.diagnostics.lspMemory.limitMbByServer.")
  })

  it("checks the memory while the server boots", async () => {
    const p = project({ hangInit: true })
    const provider = gopher(
      p,
      sessionWith(async () => (p.pids().length > 0 ? 150 : 5)),
    )
    const started = performance.now()
    expect(await provider.check(p.file, text)).toEqual([])
    // Without the guard, the boot ends at the 8000 ms limit.
    expect(performance.now() - started).toBeLessThan(4000)
    expect(p.pids()).toHaveLength(1)
    expect(await gone(p)).toBe(true)
  })

  it("checks the memory while a pull is in progress", async () => {
    const p = project({ hangPull: true })
    let pulls = false
    const provider = gopher(
      p,
      sessionWith(async () => (pulls ? 150 : 5)),
      { pullTimeoutMs: 20_000 },
    )
    const check = provider.check(p.file, text)
    await waitFor(() => provider.isActive())
    pulls = true
    expect(await check).toEqual([])
    expect(await gone(p)).toBe(true)
  })

  it("checks the memory one time when a pull times out, before the stop", async () => {
    const p = project({ hangPull: true })
    const { log, lines } = recorder()
    const seen: boolean[] = []
    const session = sessionWith(
      async (pid) => {
        seen.push(alive(pid))
        return 150
      },
      { checkIntervalMs: 60_000 },
    )
    await session.run({ log }, () => gopher(p, session).check(p.file, text))
    expect(seen).toEqual([true])
    expect(lines.map((l) => l[1])).toEqual(["lsp-memory"])
  })

  it("measures a real server", async () => {
    const p = project({ allocMb: 200 })
    const { log, lines } = recorder()
    // The server answers after it holds all its memory. No real sample before that.
    let answered = false
    const session = sessionWith(async (pid) => (answered ? sampleMemory(pid) : 5))
    const provider = gopher(p, session, { pullTimeoutMs: 10_000 })
    await session.run({ log }, () => provider.check(p.file, text))
    expect(lines).toEqual([])
    answered = true
    expect(await waitFor(() => lines.length > 0, 10_000)).toBe(true)
    expect(await gone(p)).toBe(true)
    const [warning] = lines
    expect(warning[3]).toMatchObject({ server: "gopher", reason: "memory-limit" })
    expect((warning[3] as { rssMb: number }).rssMb).toBeGreaterThan(200)
  }, 30_000)

  it("keeps the server when the sampler gives no value or fails", async () => {
    let calls = 0
    for (const sample of [async () => null, () => Promise.reject(new Error("no ps"))]) {
      const p = project()
      const provider = gopher(
        p,
        sessionWith(() => {
          calls++
          return sample()
        }),
      )
      await provider.check(p.file, text)
      calls = 0
      expect(await waitFor(() => calls >= 3)).toBe(true)
      expect(provider.isActive()).toBe(true)
    }
  })

  it("takes one sample at a time, and none when no server is alive", async () => {
    const p = project()
    let running = 0
    let most = 0
    let calls = 0
    const session = sessionWith(async () => {
      calls++
      most = Math.max(most, ++running)
      await Bun.sleep(70)
      running--
      return 5
    })
    const provider = gopher(p, session)
    await provider.check(p.file, text)
    expect(await waitFor(() => calls >= 3)).toBe(true)
    provider.dispose()
    const after = calls
    await Bun.sleep(200)
    expect(calls).toBe(after)
    expect(most).toBe(1)
  })

  it("takes no sample when the limit is 0", async () => {
    const p = project({ hangPull: true })
    let calls = 0
    const session = sessionWith(
      async () => {
        calls++
        return 9999
      },
      { limitMbByServer: { gopher: 0 } },
    )
    await gopher(p, session).check(p.file, text)
    expect(calls).toBe(0)
  })

  it("does not turn off another server at the same root, or the same server at another root", async () => {
    const p = project()
    const other = project()
    // Only the first server is too large.
    const session = sessionWith(async (pid) => (pid === p.pids()[0] ? 150 : 5))
    const large = gopher(p, session)
    await large.check(p.file, text)
    expect(await waitFor(() => !large.isActive())).toBe(true)
    const sameRoot = gopher(p, session, { id: "badger", checks: "Badger" })
    const otherRoot = gopher(other, session)
    await sameRoot.check(p.file, text)
    await otherRoot.check(other.file, text)
    await large.check(p.file, text)
    expect([large, sameRoot, otherRoot].map((x) => x.isActive())).toEqual([false, true, true])
    expect(p.pids()).toHaveLength(2)
  })
})

describe("warnings", () => {
  it("warns once for a pull timeout until the server recovers", async () => {
    const p = project({ hangPull: true })
    const { log, lines } = recorder()
    const session = sessionWith()
    const provider = gopher(p, session)
    const check = () => session.run({ log }, () => provider.check(p.file, text))
    await check()
    await check()
    const warning: Line = [
      "warn",
      "lsp-timeout",
      `gopher did not answer in 300 ms for ${p.root} and was stopped at 5 MB (limit 100 MB). It starts again after a later edit. Until it answers, Gopher checks are missing.`,
      {
        server: "gopher",
        root: p.root,
        reason: "pull-timeout",
        timeoutMs: 300,
        rssMb: 5,
        limitMb: 100,
      },
    ]
    expect(lines).toEqual([warning])

    p.configure({})
    await check()
    await check()
    expect(lines).toEqual([
      warning,
      [
        "notice",
        "lsp-timeout",
        `gopher answers again for ${p.root}. Gopher checks are on.`,
        { server: "gopher", root: p.root, recovery: true },
      ],
    ])

    p.configure({ hangPull: true })
    provider.dispose()
    await session.run({ log }, () => gopher(p, session).check(p.file, text))
    expect(lines).toHaveLength(3)
    expect(p.pids()).toHaveLength(4)
  })

  it("warns for a boot timeout", async () => {
    const p = project({ hangInit: true })
    const { log, lines } = recorder()
    const session = sessionWith()
    const provider = gopher(p, session, { initTimeoutMs: 400 })
    await session.run({ log }, () => provider.check(p.file, text))
    expect(lines.map((l) => [l[0], l[1], (l[3] as { reason: string }).reason])).toEqual([
      ["warn", "lsp-timeout", "init-timeout"],
    ])
    expect(await gone(p)).toBe(true)
  })

  it("keeps the warning of another root when one root recovers", async () => {
    const a = project({ hangPull: true })
    const b = project({ hangPull: true })
    const { log, lines } = recorder()
    const session = sessionWith()
    const [atA, atB] = [gopher(a, session), gopher(b, session)]
    const check = (p: FakeProject, provider: PersistentLspProvider) =>
      session.run({ log }, () => provider.check(p.file, text))
    const seen = () => lines.splice(0).map((l) => [l[0], (l[3] as { root: string }).root])
    await check(a, atA)
    await check(b, atB)
    // A host shows the last warning of a source: root b.
    expect(seen()).toEqual([
      ["warn", a.root],
      ["warn", b.root],
    ])
    a.configure({})
    await check(a, atA)
    expect(seen()).toEqual([])
    b.configure({})
    await check(b, atB)
    expect(seen()).toEqual([["notice", b.root]])
  })

  it("warns again for an open timeout after the recovery of the last one", async () => {
    const a = project({ hangPull: true })
    const b = project({ hangPull: true })
    const { log, lines } = recorder()
    const session = sessionWith()
    const [atA, atB] = [gopher(a, session), gopher(b, session)]
    const check = (p: FakeProject, provider: PersistentLspProvider) =>
      session.run({ log }, () => provider.check(p.file, text))
    await check(a, atA)
    await check(b, atB)
    b.configure({})
    await check(b, atB)
    await check(a, atA)
    expect(lines.map((l) => [l[0], (l[3] as { root: string }).root])).toEqual([
      ["warn", a.root],
      ["warn", b.root],
      ["notice", b.root],
      ["warn", a.root],
    ])
  })

  it("warns once when the breaker gives up, and an eviction starts the server again", async () => {
    const p = project({ crashOnPull: true })
    const { log, lines } = recorder()
    const session = sessionWith()
    const over: Definition = { breaker: { maxFailures: 1, cooldownMs: 0, maxTrips: 1 } }
    const provider = gopher(p, session, over)
    for (let i = 0; i < 4; i++) await session.run({ log }, () => provider.check(p.file, text))
    expect(p.pids()).toHaveLength(2)
    provider.dispose()
    const next = gopher(p, session, over)
    await session.run({ log }, () => next.check(p.file, text))
    expect(p.pids()).toHaveLength(3)
    const warning: Line = [
      "warn",
      "lsp-off",
      `gopher failed too many times for ${p.root}. Gopher checks are off for this root. A restart of Minimal Agent starts them again.`,
      { server: "gopher", root: p.root, reason: "too-many-failures" },
    ]
    expect(lines).toEqual([warning])

    p.configure({})
    await session.run({ log }, () => next.check(p.file, text))
    expect(lines).toEqual([
      warning,
      [
        "notice",
        "lsp-off",
        `gopher answers again for ${p.root}. Gopher checks are on.`,
        { server: "gopher", root: p.root, recovery: true },
      ],
    ])
  })

  it("warns each session that uses a server that is off, one time", async () => {
    const p = project()
    const a = recorder()
    const b = recorder()
    const session = sessionWith(async () => 150)
    const provider = gopher(p, session)
    const check = (sessionId: string, log: PluginLogger) =>
      session.run({ sessionId, log }, () => provider.check(p.file, text))
    await check("a", a.log)
    // Session `a` started the server, so its timer warns `a` only.
    expect(await waitFor(() => a.lines.length > 0)).toBe(true)
    expect(b.lines).toEqual([])
    for (let i = 0; i < 2; i++) {
      await check("a", a.log)
      await check("b", b.log)
    }
    expect(a.lines.map((l) => l[1])).toEqual(["lsp-memory"])
    expect(b.lines).toEqual(a.lines)
  })

  it("is silent without a logger", async () => {
    const p = project({ hangPull: true })
    expect(await gopher(p, sessionWith()).check(join(p.root, "b.ts"), text)).toEqual([])
  })
})
