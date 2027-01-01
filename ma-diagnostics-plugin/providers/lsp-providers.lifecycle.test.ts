/**
 * Connection tests: each persistent provider gets the lifecycle and the guard
 * of the shared class. `lib/persistent-lsp-provider.test.ts` tests the
 * behavior itself.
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
import { DEFAULT_CONFIG } from "../lib/config.ts"
import { LspSession } from "../lib/lsp-session.ts"
import type { DiagnosticProvider } from "../lib/provider.ts"
import { DiagnosticsServicePool, type ProviderFactories } from "../lib/service.ts"

import { SourceKitLspProvider } from "./sourcekit-lsp-provider.ts"
import { TsLspProvider } from "./ts-lsp-provider.ts"

const projects: FakeProject[] = []
function project(options?: FakeServerOptions): FakeProject {
  const p = fakeProject(options)
  projects.push(p)
  return p
}
afterEach(() => {
  for (const p of projects.splice(0)) p.cleanup()
})

const PROVIDERS: [
  id: string,
  file: string,
  make: (p: FakeProject, session?: LspSession) => DiagnosticProvider,
][] = [
  ["tsc", "a.ts", (p, session) => new TsLspProvider(p.bin, p.root, "tsc", session)],
  ["sourcekit-lsp", "a.swift", (p, session) => new SourceKitLspProvider(p.bin, p.root, session)],
]

for (const [id, name, make] of PROVIDERS) {
  describe(`${id} provider`, () => {
    it("leaves no server alive after a dispose during boot", async () => {
      const p = project({ ignoreSigterm: true })
      const provider = make(p)
      const check = provider.check(join(p.root, name), "")
      expect(await waitFor(() => p.pids().length === 1)).toBe(true)
      provider.dispose()
      expect(await check).toEqual([])
      expect(await waitFor(() => !alive(p.pids()[0]), 1500)).toBe(true)
      expect(provider.isActive?.()).toBe(false)
    })

    it("has the memory guard", async () => {
      const p = project()
      const session = new LspSession(
        { limitMb: 9999, limitMbByServer: { [id]: 100 }, checkIntervalMs: 20 },
        // Too large only after the server wrote its pid.
        async () => (p.pids().length > 0 ? 150 : 5),
      )
      const provider = make(p, session)
      await provider.check(join(p.root, name), "")
      expect(await waitFor(() => p.pids().every((pid) => !alive(pid)))).toBe(true)
      expect(session.isOff({ id, root: p.root })).toBe(true)
      await provider.check(join(p.root, name), "")
      expect(p.pids()).toHaveLength(1)
    })
  })
}

describe("service pool", () => {
  it("keeps a server off after its service was evicted, and checks another root", async () => {
    const large = project()
    const small = project()
    const session = new LspSession(
      { limitMb: 100, limitMbByServer: {}, checkIntervalMs: 20 },
      async (pid) => (large.pids().includes(pid) ? 150 : 5),
    )
    const factories = {
      makeTsLsp: (bin, root, id) => new TsLspProvider(bin, root, id, session),
    } as Partial<ProviderFactories> as ProviderFactories
    const pool = new DiagnosticsServicePool({ ...DEFAULT_CONFIG, apple: false }, factories, 1)
    try {
      await pool.checkFile(large.file, "", large.root)
      expect(await waitFor(() => large.pids().every((pid) => !alive(pid)))).toBe(true)
      // A pool of one service: this evicts the service of the large root.
      await pool.checkFile(small.file, "", small.root)
      expect(pool.getActivePersistentProvidersDetailed()).toEqual([{ id: "tsc", root: small.root }])
      await pool.checkFile(large.file, "", large.root)
      expect(large.pids()).toHaveLength(1)
      expect(pool.getActivePersistentProvidersDetailed()).toEqual([])
    } finally {
      pool.dispose()
    }
  })
})
