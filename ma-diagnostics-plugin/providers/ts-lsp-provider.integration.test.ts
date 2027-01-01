/**
 * Integration test for {@link TsLspProvider} against the REAL TypeScript LSP in
 * this repo. Proves the persistent-server path end to end: boot once, then
 * warm per-edit type diagnostics with correct TS codes.
 *
 * As of TypeScript 7 GA the native LSP lives in the `tsc` binary
 * (`tsc --lsp -stdio`); the legacy `@typescript/native-preview` `tsgo` binary
 * spoke the same protocol. This test prefers `tsc` and falls back to `tsgo`,
 * and is skipped when neither LSP-capable binary is present so the suite stays
 * green elsewhere.
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import { alive, waitFor } from "../__fixtures__/lsp-harness.ts"
import { LspClient } from "../lib/lsp-client.ts"
import { LspSession } from "../lib/lsp-session.ts"
import { sampleMemory } from "../lib/process-memory.ts"

import { TsLspProvider } from "./ts-lsp-provider.ts"

// Repo root is two levels up from this providers/ dir (ma-diagnostics-plugin is
// a workspace member of the plugins repo, whose root holds the hoisted
// node_modules/.bin).
const REPO = join(import.meta.dir, "..", "..")

/** Prefer the TS7 `tsc` LSP; fall back to the legacy `tsgo` preview binary. */
function resolveLspBin(): { bin: string; id: string } | null {
  const tsc = join(REPO, "node_modules", ".bin", "tsc")
  if (existsSync(tsc)) return { bin: tsc, id: "tsc" }
  const tsgo = join(REPO, "node_modules", ".bin", "tsgo")
  if (existsSync(tsgo)) return { bin: tsgo, id: "tsgo" }
  return null
}

/**
 * Boot the provider's LSP child and wait for its first pull with no deadline.
 * The first pull loads the whole program. Under CPU load that can take longer
 * than the provider's 1.8 s pull deadline, and then check() returns [] by
 * design. This test checks findings and stale state, not cold-load time.
 */
async function warmUp(provider: TsLspProvider, path: string, text: string): Promise<void> {
  const ensure: unknown = Reflect.get(provider, "ensureClient")
  if (typeof ensure !== "function") throw new Error("TsLspProvider.ensureClient not found")
  const client: unknown = await Reflect.apply(ensure, provider, [])
  if (!(client instanceof LspClient)) throw new Error("TsLspProvider did not boot an LSP client")
  client.sync(path, text)
  await client.pullDiagnostics(path)
}

const lsp = resolveLspBin()
// A real, in-tsconfig-scope TypeScript file in this repo to type-check.
const target = join(REPO, "ma-diagnostics-plugin", "lib", "detect.ts")

describe("TsLspProvider (real TypeScript LSP)", () => {
  it.skipIf(!lsp || !existsSync(target))(
    "detects an injected type error with a real TS code",
    async () => {
      const { readFileSync } = await import("node:fs")
      // biome-ignore lint/style/noNonNullAssertion: guarded by skipIf above.
      const { bin, id } = lsp!
      const provider = new TsLspProvider(bin, REPO, id)
      try {
        const clean = readFileSync(target, "utf8")
        const broken = `${clean}\nconst __probe: number = "not a number"\n`
        await warmUp(provider, target, clean)

        // clean buffer → no NEW errors from our probe line
        const cleanFindings = await provider.check(target, clean)
        expect(Array.isArray(cleanFindings)).toBe(true)

        // broken buffer → a TS2322 assignability error
        const brokenFindings = await provider.check(target, broken)
        expect(brokenFindings.some((f) => f.code === "TS2322")).toBe(true)
        expect(brokenFindings.every((f) => f.source === id)).toBe(true)

        // STALE-DIAGNOSTICS SMOKE TEST (Nancy / claude-code#64239): after
        // fixing the error, the server must NOT keep reporting it. A stale
        // TS2322 here would mean the LSP didn't process our didChange.
        const refixed = await provider.check(target, clean)
        expect(refixed.some((f) => f.code === "TS2322")).toBe(false)

        // Warm path: the next check reuses the same LSP child (no new spawn).
        // Compare the client handle, not wall-clock time. A time ceiling
        // failed under CPU load (316 ms at load 12.8) with no real defect.
        const warmClient: unknown = Reflect.get(provider, "client")
        expect(warmClient).not.toBeNull()
        await provider.check(target, clean)
        expect(Reflect.get(provider, "client")).toBe(warmClient)
        expect(provider.isActive()).toBe(true)
      } finally {
        provider.dispose()
      }
    },
    20_000,
  )

  it.skipIf(!lsp)(
    "stops the real server above a small memory limit",
    async () => {
      // biome-ignore lint/style/noNonNullAssertion: guarded by skipIf above.
      const { bin, id } = lsp!
      const root = mkdtempSync(join(tmpdir(), "diag-tsc-limit-"))
      const file = join(root, "a.ts")
      const text = "export const a: number = 1\n"
      writeFileSync(join(root, "tsconfig.json"), "{}")
      writeFileSync(file, text)
      let pid = 0
      // The real sampler. A one-file project uses more than 10 MB.
      const session = new LspSession(
        { limitMb: 10, limitMbByServer: {}, checkIntervalMs: 100 },
        (server) => {
          pid = server
          return sampleMemory(server)
        },
      )
      const provider = new TsLspProvider(bin, root, id, session)
      try {
        await provider.check(file, text)
        expect(await waitFor(() => session.isOff({ id, root }))).toBe(true)
        expect(pid).toBeGreaterThan(0)
        expect(await waitFor(() => !alive(pid), 1500)).toBe(true)
        expect(await provider.check(file, text)).toEqual([])
        expect(provider.isActive()).toBe(false)
      } finally {
        provider.dispose()
        rmSync(root, { recursive: true, force: true })
      }
    },
    20_000,
  )
})
