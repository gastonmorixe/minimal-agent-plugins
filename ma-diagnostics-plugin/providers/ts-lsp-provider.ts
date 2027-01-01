/**
 * TypeScript type-diagnostics provider over a PERSISTENT LSP server.
 *
 * This is the highest-value signal : type errors grep and lint can't see. A
 * persistent `<bin> --lsp -stdio` answers per-edit pulls in 2-3ms (vs ~316ms to
 * spawn `tsc --noEmit` cold), so the server is booted ONCE (lazily, on the
 * first TS check) and reused.
 *
 * The same invocation serves two binaries, keyed by `id`:
 *  - `"tsgo"` : the `@typescript/native-preview` Go compiler (TS7 preview).
 *  - `"tsc"`  : the stable `tsc` binary at TypeScript 7+ GA, which IS the
 *    native compiler and speaks the same `--lsp -stdio` protocol.
 * Detection ({@link detectTools}) decides which binary + id to construct here.
 *
 * {@link PersistentLspProvider} owns the lifecycle and the resilience.
 *
 * @module plugins/diagnostics/providers/ts-lsp-provider
 */
import type { LspSession } from "../lib/lsp-session.ts"
import { PersistentLspProvider } from "../lib/persistent-lsp-provider.ts"
import { isPathInTsconfigScope } from "../lib/tsconfig-scope.ts"

/** Type-checking provider backed by a TypeScript LSP server (`tsgo` or TS7+ `tsc`). */
export class TsLspProvider extends PersistentLspProvider {
  /**
   * Construct a persistent TypeScript LSP provider over the given binary.
   *
   * @param bin - absolute path to the LSP-capable binary (`tsgo` or `tsc`).
   * @param root - project root (LSP workspace + cwd).
   * @param id - finding/source id + status label. Defaults to `"tsgo"` for
   *   back-compat; the service passes `"tsc"` for the TS7 stable compiler.
   * @param session - state that outlives this provider. Default: a new one.
   */
  constructor(bin: string, root: string, id = "tsgo", session?: LspSession) {
    super(
      {
        id,
        kind: "type",
        files: /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/,
        checks: "TypeScript",
        memoryHint: "Look for a tsconfig that covers too many files.",
        command: [bin, "--lsp", "-stdio"],
        // Slightly under the runner's 2s budget so a wedged server surfaces in
        // the provider (recording a breaker failure + disposing the client)
        // rather than timing out invisibly in the runner where the breaker
        // can't see it.
        pullTimeoutMs: 1800,
        breaker: { maxFailures: 2, cooldownMs: 10_000, maxTrips: 5 },
      },
      root,
      session,
    )
  }

  /**
   * True when `path` is listed in the project's tsconfig program. Prevents the
   * service from treating clean in-project edits as out-of-scope and running
   * `tsc --ignoreConfig` (which cannot resolve `@/` path aliases).
   */
  inScope(path: string): boolean {
    return isPathInTsconfigScope(this.root, path)
  }
}
