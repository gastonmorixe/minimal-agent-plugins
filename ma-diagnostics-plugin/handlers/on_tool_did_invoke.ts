/**
 * `tool.didInvoke` chain handler — the diagnostics plugin's single attach point.
 *
 * After an Edit/Write succeeds, this reads the just-written file and runs the
 * detected diagnostic tools (type/format/lint) for it, then pushes structured
 * `findings` (the agent renders them) and compact `notes` (the agent wraps them
 * in `<ma::agent::diagnostics>`) onto the chain payload. The agent owns all
 * rendering; this handler only supplies data.
 *
 * DECOUPLING: imports nothing from the agent's `src/`. The payload is a
 * structural contract (`findings`/`notes` accumulators). Heavy state (persistent
 * LSPs) lives in a session {@link DiagnosticsServicePool} keyed by workspace
 * root, disposed when the process exits.
 *
 * Defensive throughout: any failure returns the payload unchanged (the HookBus
 * also absorbs throws), so diagnostics can never break a tool result.
 *
 * @module plugins/diagnostics/handlers/on_tool_did_invoke
 */
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"

import type { PluginLogger } from "@minimal-agent/core/plugin-api/types/plugin"
import { resolveAgentHome } from "@minimal-agent/core/plugin-api/utils/agent-paths"

import { loadConfig } from "../lib/config.ts"
import { killRunningServers } from "../lib/lsp-client.ts"
import { LspSession } from "../lib/lsp-session.ts"
import {
  type ActivePersistentProvider,
  DiagnosticsServicePool,
  type ProviderFactories,
} from "../lib/service.ts"
import { BiomeProvider } from "../providers/biome-provider.ts"
import { EslintProvider } from "../providers/eslint-provider.ts"
import { OxlintProvider } from "../providers/oxlint-provider.ts"
import { PhpProvider } from "../providers/php-provider.ts"
import { PintProvider } from "../providers/pint-provider.ts"
import { PrettierProvider } from "../providers/prettier-provider.ts"
import { SourceKitLspProvider } from "../providers/sourcekit-lsp-provider.ts"
import { TsLspProvider } from "../providers/ts-lsp-provider.ts"
import { TscDirectProvider } from "../providers/tsc-direct-provider.ts"
import { TscSpawnProvider } from "../providers/tsc-provider.ts"

/** Minimal payload view (structural mirror of the agent's ToolDidInvokePayload). */
interface ToolDidInvokePayload {
  tool: string
  input: Record<string, unknown>
  cwd: string
  ok: boolean
  filePath?: string
  findings: unknown[]
  notes: string[]
}

interface ChainCtx {
  cwd: string
  env: Record<string, string>
  log?: PluginLogger
  /** Identity of the session that ran the tool. */
  agent?: { readonly sessionId: string }
}

/** Real provider factories (spawn / LSP). Swapped for fakes in tests. */
const realFactories = (session: LspSession): ProviderFactories => ({
  makeTsLsp: (bin, root, id) => new TsLspProvider(bin, root, id, session),
  makeTsc: (bin, root) => new TscSpawnProvider(bin, root),
  makeTscDirect: (bin, root) => new TscDirectProvider(bin, root),
  makePhp: (bin, root) => new PhpProvider(bin, root),
  makeBiome: (bin, root) => new BiomeProvider(bin, root),
  makePrettier: (bin, root) => new PrettierProvider(bin, root),
  makePint: (bin, root) => new PintProvider(bin, root),
  makeOxlint: (bin, root) => new OxlintProvider(bin, root),
  makeEslint: (bin, root) => new EslintProvider(bin, root),
  makeSourceKit: (bin, root) => new SourceKitLspProvider(bin, root, session),
})

/** Session pool: multi-root services + LRU (Phase 3). */
let pool: DiagnosticsServicePool | null = null
/** Outlives the pool: a server above the memory limit stays off until the process ends. */
let session: LspSession | null = null
let exitHookInstalled = false

/**
 * Shared marker on every plugin signal fan-out listener. `Symbol.for` gives
 * the same symbol in every module. Keep the name identical to
 * `ma-background-plugin/lib/registry.ts`.
 */
const FANOUT: unique symbol = Symbol.for("minimal-agent.signal-fanout")

/** A signal listener that may carry the {@link FANOUT} tag. */
type FanOutListener = ((...args: unknown[]) => void) & { [FANOUT]?: true }

/**
 * Collect active persistent LSP providers across all pooled roots.
 * Used by the live-area slot to render the LSP indicator in the TUI.
 */
export function getActivePersistentProviders(): string[] {
  const seen = new Set<string>()
  for (const p of getActivePersistentProvidersDetailed()) seen.add(p.id)
  return [...seen].sort()
}

/**
 * Active persistent providers with workspace roots (Phase 3 footer).
 */
export function getActivePersistentProvidersDetailed(): ActivePersistentProvider[] {
  return pool?.getActivePersistentProvidersDetailed() ?? []
}

/** Tolerant JSONC-ish parse (strip // and /* *\/ comments) without a dependency. */
function parseJsoncish(raw: string): unknown {
  const noComments = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1")
  try {
    return JSON.parse(noComments)
  } catch {
    return {}
  }
}

function configPath(): string {
  const override = process.env.MINIMAL_AGENT_CONFIG_PATH
  if (override) return override
  return join(resolveAgentHome(), "config.jsonc")
}

function ensurePool(): { pool: DiagnosticsServicePool; session: LspSession } {
  if (!pool || !session) {
    const cfg = loadConfig(configPath(), parseJsoncish)
    session ??= new LspSession(cfg.lspMemory)
    pool = new DiagnosticsServicePool(cfg, realFactories(session))
  }
  if (!exitHookInstalled) {
    exitHookInstalled = true
    const dispose = () => {
      pool?.dispose()
      pool = null
    }
    process.once("exit", dispose)
    // A signal listener turns off the default action (the process ends). A
    // listener with no fan-out tag is an owner: it already has this signal, so
    // the signal must not go out again. With no owner, remove this listener and
    // raise the signal again. The default action runs when the last fan-out is
    // gone. This is the rule of the other fan-outs (registry, ma-speak, hooks).
    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      const listener: FanOutListener = () => {
        const owned = process.listeners(sig).some((l) => (l as FanOutListener)[FANOUT] !== true)
        dispose()
        // The signal can end the process before the SIGKILL timer of a server.
        killRunningServers()
        if (owned) return
        process.off(sig, listener)
        process.kill(process.pid, sig)
      }
      listener[FANOUT] = true
      process.on(sig, listener)
    }
  }
  return { pool, session }
}

/** Tools whose results carry a file we should diagnose. */
const FILE_MUTATING_TOOLS = new Set(["Edit", "Write"])

/**
 * Post-tool hook that lints a file right after a successful Edit/Write:
 * resolves the touched path, runs the diagnostics service on it, and appends
 * the findings to the tool result as model-facing notes. Best-effort
 * throughout; any internal failure leaves the payload unmodified rather than
 * breaking the tool call.
 */
export default async function onToolDidInvoke(
  payload: ToolDidInvokePayload,
  ctx: ChainCtx,
): Promise<{ payload: ToolDidInvokePayload } | void> {
  try {
    if (!payload || !payload.ok) return
    if (!FILE_MUTATING_TOOLS.has(payload.tool)) return
    const givenPath =
      payload.filePath ??
      (typeof payload.input?.file_path === "string"
        ? (payload.input.file_path as string)
        : undefined)
    if (!givenPath) return
    // Edit and Write also accept a path relative to the process cwd. The tools
    // start in the project root, where a relative root or binary is not found.
    const filePath = resolve(givenPath)
    if (!existsSync(filePath)) return

    const fallbackRoot = ctx.cwd || payload.cwd || process.cwd()

    // The Edit/Write already wrote the file: disk == proposed text.
    let text: string
    try {
      text = readFileSync(filePath, "utf8")
    } catch {
      return
    }

    const { pool: services, session: lsp } = ensurePool()
    // Phase 2+3: per-tool config roots via detectToolsForFile, multi-root pool.
    const result = await lsp.run({ log: ctx.log, sessionId: ctx.agent?.sessionId }, () =>
      services.checkFile(filePath, text, fallbackRoot),
    )
    if (result.findings.length === 0 && result.notes.length === 0) return

    // Push onto the accumulators the agent reads back. The agent renders
    // `findings` into its own chrome and wraps `notes` in the annotation.
    for (const finding of result.findings) payload.findings.push(finding)
    for (const note of result.notes) payload.notes.push(note)
    return { payload }
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e)
    ctx.log?.warn("handler-error", `The diagnostics handler failed: ${reason}`)
    return
  }
}
