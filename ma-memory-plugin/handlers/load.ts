/**
 * Prompt-fragment handler for the `memory` plugin.
 *
 * Runs once at session start (via the loader's `promptFragments`
 * mechanism). Returns a chunk of markdown that gets appended to the
 * system prompt.
 *
 * Four inject modes are supported:
 *
 *   - `"latest"`   (default): injects the N most-recent bullets per scope
 *                    formatted as `MemoryTool.list` output.
 *   - `"none"`: return empty string.
 *   - `"verbatim"`: full memory.md text, formatted as a
 *                    `## Saved memories` block.
 *   - `"summary"` : reads `memory.summary.md` from disk only and renders
 *                    its body when fresh. Never calls an LLM (SPEC 5.1
 *                    item 1). Falls back to the `latest` strategy when
 *                    the summary is missing or stale-edited (SPEC 5.5
 *                    rule 4).
 *
 * Storage layout (per-user, never inside the agent install):
 *   - Global:  ~/.minimal-agent/memory.md
 *   - Project: ~/.minimal-agent/projects/<absolute-cwd>/memory.md
 *
 * If both memory files are absent or empty, the fragment returns an
 * empty string (the loader will simply not include this fragment).
 *
 * Path resolution is delegated to `lib/store.ts` so the namespace env
 * var (`MINIMAL_AGENT_MEMORY_NAMESPACE`) stays in one place.
 */

import { existsSync, readFileSync } from "node:fs"

import { formatList } from "../lib/format.ts"
import type { PromptFragmentContext } from "../lib/host-types.ts"
import {
  loadMemoryConfig,
  type MemoryConfig,
  type MemoryInjectMode,
  readStrategyEnv,
  resolveStrategyChain,
  SUMMARY_STRATEGY_OFF_WARNING,
} from "../lib/memory-config.ts"
import {
  MemoryStore,
  type StoreKind,
  globalMemoryPath as storeGlobalMemoryPath,
  projectMemoryPath as storeProjectMemoryPath,
} from "../lib/store.ts"
import { setSummaryRenderer } from "../lib/summary-job.ts"
import {
  markDirty,
  renderSummaryFromDisk as realRenderSummaryFromDisk,
  summaryPathFor,
} from "../lib/summary-refresh.ts"
// Text imports of the fixed framing lines: Bun inlines them, so the same code
// works in a compiled binary, and the STE gate reads them in `prompts/*.md`.
import injectLatestMd from "../prompts/inject.latest.md" with { type: "text" }
import injectSummaryMd from "../prompts/inject.summary.md" with { type: "text" }
import injectVerbatimMd from "../prompts/inject.verbatim.md" with { type: "text" }

// ---------------------------------------------------------------------------
// Path re-exports (kept for back-compat with existing callers / tests)
// ---------------------------------------------------------------------------

/**
 * Resolve the global memory file. Optional `h` is a `$HOME` override
 * (legacy string form, kept for back-compat with existing tests and
 * any external caller); when omitted, the store reads `$HOME` from the
 * process env. Namespace handling is fully delegated to `lib/store.ts`
 * (driven by `MINIMAL_AGENT_MEMORY_NAMESPACE`).
 */
export function globalMemoryPath(h?: string): string {
  return storeGlobalMemoryPath(h !== undefined ? { home: h } : undefined)
}

/**
 * Resolve the project memory file for a given cwd. See
 * {@link globalMemoryPath} for the `h` parameter semantics.
 */
export function projectMemoryPath(cwd: string, h?: string): string {
  return storeProjectMemoryPath(cwd, h !== undefined ? { home: h } : undefined)
}

// ---------------------------------------------------------------------------
// I/O helpers
// ---------------------------------------------------------------------------

function readIfPresent(path: string): string {
  if (!existsSync(path)) return ""
  try {
    return readFileSync(path, "utf-8").replace(/^\s+|\s+$/g, "")
  } catch {
    return ""
  }
}

// ---------------------------------------------------------------------------
// One-time warning (SPEC 5.5 rule 5)
// ---------------------------------------------------------------------------

const WARNED = new Set<string>()

/** Warning source id for `inject: "summary"` with strategy `off`. */
export const SUMMARY_STRATEGY_OFF_ID = "memory.summary_strategy_off"

/** Reset the one-time warning state. For tests. */
export function resetLoadWarnings(): void {
  WARNED.clear()
}

// ---------------------------------------------------------------------------
// Strategy pattern: one function per inject mode
// ---------------------------------------------------------------------------

/**
 * Per-scope renderer. Returns the markdown LINES that should appear
 * under the section header for this scope, or `[]` to omit the scope
 * entirely.
 */
type InjectStrategy = (args: {
  label: string
  memoryPath: string
  cwd: string
  sid?: string
  scope: "global" | "project"
  cfg: MemoryConfig
  renderDisk: typeof realRenderSummaryFromDisk
}) => Promise<string[]>

/** Strategy: emit nothing. The model relies on `MemoryTool` to query. */
const noneStrategy: InjectStrategy = async () => []

/** Strategy: emit the raw `memory.md` text verbatim. Legacy behavior. */
const verbatimStrategy: InjectStrategy = async ({ label, memoryPath }) => {
  const verbatim = readIfPresent(memoryPath)
  if (!verbatim) return []
  return [`### ${label} (\`${memoryPath}\`)`, "", verbatim, ""]
}

/**
 * Strategy: inject the N most-recent bullets per scope, formatted as
 * `MemoryTool.list` output so the model sees the exact tool-result shape
 * embedded in its system prompt. Default N = 10.
 */
const latestStrategy: InjectStrategy = async ({ label, memoryPath, scope, cfg }) => {
  const top = cfg.latest.top
  const kind: StoreKind = scope
  const store = new MemoryStore(memoryPath, kind, null)
  const all = store.list()
  if (all.length === 0) return []
  const take = Math.min(top, all.length)
  const latest = all.slice(-take)
  const formatted = formatList(latest, {
    scope,
    ansi: false,
    total: all.length,
  })
  // Drop the `list` header line (`global (3 entries)`): the `###` heading
  // above already gives the same counts. The tool `list` result keeps it.
  const rows = formatted.trimEnd().split("\n").slice(1).join("\n")
  return [`### ${label} (latest ${take} of ${all.length}, \`${memoryPath}\`)`, "", rows]
}

/**
 * Strategy: disk-only summary view. Never calls an LLM. When the
 * renderer has no usable text (no summary, legacy header, or a covered
 * entry was edited or removed), mark the scope dirty and render with
 * the `latest` strategy (SPEC 5.5 rule 4).
 */
const summaryStrategy: InjectStrategy = async (args) => {
  const { label, memoryPath, scope, cwd, sid, cfg, renderDisk } = args
  const result = renderDisk({
    memoryPath,
    summaryPath: summaryPathFor(memoryPath),
    cfg: cfg.summary,
  })
  if (result.dirty) markDirty({ scope, cwd, ...(sid ? { sid } : {}) })
  if (result.text) return [`### ${label} (\`${memoryPath}\`)`, "", result.text, ""]
  if (result.dirty) return latestStrategy(args)
  return []
}

const STRATEGIES: Readonly<Record<MemoryInjectMode, InjectStrategy>> = {
  none: noneStrategy,
  verbatim: verbatimStrategy,
  summary: summaryStrategy,
  latest: latestStrategy,
}

// ---------------------------------------------------------------------------
// Public handler
// ---------------------------------------------------------------------------

/**
 * Injectable dependencies for {@link loadMemories}, primarily so tests
 * can override the config loader and the disk renderer. Production
 * callers pass nothing.
 */
export interface LoadMemoriesDeps {
  /** Override config loader. Defaults to {@link loadMemoryConfig}. */
  loadConfig?: () => MemoryConfig
  /** Override the disk summary renderer. Defaults to the real one. */
  renderSummaryFromDisk?: typeof realRenderSummaryFromDisk
  /** Override `ctx.env` for the strategy env read. `process.env` is the fallback. */
  env?: Readonly<Record<string, string | undefined>>
}

/**
 * Render the system-prompt fragment for the memory plugin.
 *
 * Dispatches through {@link STRATEGIES} based on the resolved
 * {@link MemoryConfig.inject} value. Returns `""` when nothing should
 * be injected, which causes the loader to drop the fragment entirely.
 */
export default async function loadMemories(
  ctx: PromptFragmentContext,
  deps: LoadMemoriesDeps = {},
): Promise<string> {
  // Hook contexts have no `ctx.prompts`: give the renderer to the summary job.
  const prompts = ctx.prompts
  if (prompts) setSummaryRenderer((name, vars) => prompts.render(name, vars))
  const cfg = (deps.loadConfig ?? loadMemoryConfig)()
  const renderDisk = deps.renderSummaryFromDisk ?? realRenderSummaryFromDisk
  const strategy = STRATEGIES[cfg.inject]

  // Fast path: "none" emits nothing. Skip both file reads.
  if (cfg.inject === "none") return ""

  // One-time warning when inject is "summary" and the strategy chain is off.
  if (cfg.inject === "summary") {
    const envValue = readStrategyEnv(deps.env ?? ctx.env)
    const parsed = resolveStrategyChain(cfg.summary.strategy, envValue)
    // Mark the id only when the warning is sent, so a run with a live
    // strategy does not hide the warning of a later run with strategy off.
    if (parsed.off && !WARNED.has(SUMMARY_STRATEGY_OFF_ID)) {
      WARNED.add(SUMMARY_STRATEGY_OFF_ID)
      ctx.log.warn(SUMMARY_STRATEGY_OFF_ID, SUMMARY_STRATEGY_OFF_WARNING)
    }
  }

  const gPath = globalMemoryPath()
  const pPath = projectMemoryPath(ctx.cwd)
  const shared = {
    cwd: ctx.cwd,
    ...(ctx.sessionId ? { sid: ctx.sessionId } : {}),
    cfg,
    renderDisk,
  }

  const globalSection = await strategy({
    ...shared,
    label: "Global",
    memoryPath: gPath,
    scope: "global",
  })
  const projectSection = await strategy({
    ...shared,
    label: "Project",
    memoryPath: pPath,
    scope: "project",
  })

  if (globalSection.length === 0 && projectSection.length === 0) return ""

  return composeFragment(cfg.inject, globalSection, projectSection)
}

/**
 * Glue the per-scope sections together under the `## Saved memories`
 * header with the appropriate framing for the inject mode.
 */
function composeFragment(
  mode: MemoryInjectMode,
  globalSection: string[],
  projectSection: string[],
): string {
  const out: string[] = ["## Saved memories", ""]
  const framing =
    mode === "summary" ? injectSummaryMd : mode === "latest" ? injectLatestMd : injectVerbatimMd
  out.push(framing.trim(), "")
  out.push(...globalSection)
  out.push(...projectSection)
  return out.join("\n")
}
