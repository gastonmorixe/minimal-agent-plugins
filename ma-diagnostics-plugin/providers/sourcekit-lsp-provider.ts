/**
 * SourceKit-LSP provider (Swift, Obj-C, C, C++ diagnostics) over a PERSISTENT
 * LSP server.
 *
 * Uses `sourcekit-lsp` from PATH (Xcode toolchain) as a long-lived LSP server
 * that speaks the standard LSP protocol over stdio. Covers Swift, Obj-C (.h,
 * .m, .mm), and C/C++ files via clangd which sourcekit-lsp wraps internally.
 *
 * {@link PersistentLspProvider} owns the lifecycle and the resilience.
 *
 * @module plugins/diagnostics/providers/sourcekit-lsp-provider
 */
import type { LspSession } from "../lib/lsp-session.ts"
import { PersistentLspProvider } from "../lib/persistent-lsp-provider.ts"

/** Swift, Obj-C, and C/C++ provider backed by a `sourcekit-lsp` server. */
export class SourceKitLspProvider extends PersistentLspProvider {
  constructor(bin: string, root: string, session?: LspSession) {
    super(
      {
        id: "sourcekit-lsp",
        kind: "apple",
        files: /\.(swift|h|m|mm|c|cpp|cc|cxx|hpp|hxx)$/,
        checks: "Swift and C-family",
        memoryHint: "Look for a package or project that covers too many files.",
        // sourcekit-lsp on Xcode 27+ doesn't use --stdio; it defaults to LSP
        // over stdio when no subcommand is given.
        command: [bin],
        initTimeoutMs: 10_000,
        // SourceKit cold analysis on a fresh workspace can sit well above a
        // few seconds; warm pulls are near-instant. Keep this above the
        // observed cold path so a first check records success instead of
        // tripping the breaker and restarting the child.
        pullTimeoutMs: 20_000,
        breaker: { maxFailures: 2, cooldownMs: 15_000, maxTrips: 5 },
      },
      root,
      session,
    )
  }
}
