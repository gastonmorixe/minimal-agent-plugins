/**
 * Memory plugin user-config reader.
 *
 * Reads `~/.minimal-agent/config.jsonc` (overridable via
 * `MINIMAL_AGENT_CONFIG`) and extracts the `plugins.memory.*` slice into
 * a fully-defaulted {@link MemoryConfig} so callers don't have to deal
 * with `undefined`s.
 *
 * Lives in the memory plugin (not `src/config.ts`) to keep the agent
 * core unaware of plugin-specific keys. Other plugins follow the same
 * pattern (`plugins/quota-status/`, `plugins/web-search/`).
 *
 * ## Inject mode
 *
 * The single most important knob is {@link MemoryConfig.inject}, which
 * controls whether (and how) the plugin injects memory bullets into the
 * system prompt at session start:
 *
 *   - `"none"`: no bullet dump. The `MemoryTool`
 *     schema still loads, so the model knows the tool
 *     exists and is taught to query it on demand. Keeps the system
 *     prompt minimal.
 *   - `"latest"` (default): injects the N most-recent bullets from
 *     global and project scopes, formatted as `MemoryTool.list` output
 *     so the model sees the exact tool result embedded in its context.
 *   - `"verbatim"`: legacy behavior: full `memory.md` injected as a
 *     `## Saved memories` block.
 *   - `"summary"`: LLM-derived condensed view via `summary-refresh.ts`.
 *     Uses {@link MemoryConfig.summary} for thresholds.
 *
 * ## Back-compat
 *
 * Earlier versions used `plugins.memory.summary.enabled: boolean` as the
 * sole gate (default false, which meant verbatim). A user who set it to
 * `true` gets `inject: "summary"` when `inject` itself is unset. A user on
 * the default (false) gets the new default `inject: "latest"`: a small,
 * bounded injection that keeps the context small.
 *
 * Lenient parsing: unknown keys ignored, invalid types fall back to
 * defaults. Never throws.
 *
 * @module memory/lib/memory-config
 */

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { resolveAgentHome } from "@minimal-agent/core/plugin-api/utils/agent-paths"
import { parseJsonc } from "@minimal-agent/core/plugin-api/utils/jsonc"

// ---------------------------------------------------------------------------
// Summary strategy slugs (SPEC 5.5)
// ---------------------------------------------------------------------------

/** Accepted strategy slugs. The default is `off`. */
export type SummaryStrategySlug = "off" | "inline-turn" | "cold-fork" | "side-call"

/** Whitelist of accepted slugs. */
export const SUMMARY_STRATEGY_SLUGS: ReadonlySet<SummaryStrategySlug> = new Set([
  "off",
  "inline-turn",
  "cold-fork",
  "side-call",
])

/** Env var that overrides `plugins.memory.summary.strategy`. */
export const SUMMARY_STRATEGY_ENV = "MINIMAL_AGENT_MEMORY_SUMMARY_STRATEGY"

/** Result of {@link parseStrategyValue}. `chain` is empty when off. */
export interface ParsedStrategy {
  /** Slugs to try, in order. Empty means off. */
  chain: SummaryStrategySlug[]
  /** Unknown item when the value failed closed, else null. */
  unknown: string | null
  /** True when the value is off by an empty value, `off`, or an unknown item. */
  off: boolean
}

/**
 * Parse a strategy value: one slug or a comma list in try order.
 * Unknown item: the whole value is off. Empty value: off.
 */
export function parseStrategyValue(value: string | undefined | null): ParsedStrategy {
  const raw = (value ?? "").trim()
  if (raw === "") return { chain: [], unknown: null, off: true }
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  if (items.length === 0) return { chain: [], unknown: null, off: true }
  for (const item of items) {
    if (!SUMMARY_STRATEGY_SLUGS.has(item as SummaryStrategySlug)) {
      return { chain: [], unknown: item, off: true }
    }
  }
  if (items.includes("off")) return { chain: [], unknown: null, off: true }
  return { chain: items as SummaryStrategySlug[], unknown: null, off: false }
}

/** Text of the warning for `inject: "summary"` with the strategy off. */
export const SUMMARY_STRATEGY_OFF_WARNING =
  "inject is summary but the summary strategy is off: the summary file is read only, no new summary is made"

/**
 * Read the strategy env value. The handler env wins, then `process.env`.
 * The load fragment and the trigger hook both use this helper.
 */
export function readStrategyEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
): string | undefined {
  return env?.[SUMMARY_STRATEGY_ENV] ?? process.env[SUMMARY_STRATEGY_ENV]
}

/** Precedence: env, then config, then `off`. */
export function resolveStrategyChain(
  cfgValue: string | undefined,
  envValue: string | undefined,
): ParsedStrategy {
  if (envValue !== undefined) return parseStrategyValue(envValue)
  return parseStrategyValue(cfgValue)
}

// ---------------------------------------------------------------------------
// Fork tail (strategy B)
// ---------------------------------------------------------------------------

/** Where the fork instruction goes. Mirror of the core `LlmForkTail`. */
export type SummaryForkTail = "with-last-reply" | "prefix" | "merge"

/** Default fork tail. */
export const DEFAULT_SUMMARY_FORK_TAIL: SummaryForkTail = "with-last-reply"

/** Env var that overrides `plugins.memory.summary.fork.tail`. */
export const SUMMARY_FORK_TAIL_ENV = "MINIMAL_AGENT_MEMORY_SUMMARY_FORK_TAIL"

const FORK_TAILS: ReadonlySet<string> = new Set(["with-last-reply", "prefix", "merge"])

/** True when `value` is a known fork tail. */
export function isForkTail(value: string): value is SummaryForkTail {
  return FORK_TAILS.has(value)
}

/** Read the fork tail env value. The handler env wins, then `process.env`. */
export function readForkTailEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
): string | undefined {
  return env?.[SUMMARY_FORK_TAIL_ENV] ?? process.env[SUMMARY_FORK_TAIL_ENV]
}

/**
 * Precedence: env, then config, then the default. An unknown env value
 * gives the default and names the value in `unknown`.
 */
export function resolveForkTail(
  cfgValue: SummaryForkTail | undefined,
  envValue: string | undefined,
): { tail: SummaryForkTail; unknown: string | null } {
  if (envValue !== undefined) {
    const v = envValue.trim().toLowerCase()
    if (isForkTail(v)) return { tail: v, unknown: null }
    return { tail: DEFAULT_SUMMARY_FORK_TAIL, unknown: envValue }
  }
  if (cfgValue !== undefined && isForkTail(cfgValue)) return { tail: cfgValue, unknown: null }
  return { tail: DEFAULT_SUMMARY_FORK_TAIL, unknown: null }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * How (or whether) memories are injected into the system prompt at
 * session start. See module docstring for semantics.
 */
export type MemoryInjectMode = "none" | "verbatim" | "summary" | "latest"

/** Whitelist of accepted string values for {@link MemoryInjectMode}. */
const VALID_INJECT_MODES: ReadonlySet<MemoryInjectMode> = new Set([
  "none",
  "verbatim",
  "summary",
  "latest",
])

/** Trigger knobs of the background summary job. */
export interface MemorySummaryTrigger {
  /** Idle delay after `turn.didEnd` before a regen, in ms. Default 5000. */
  idleMs: number
  /** Saves since the last summary that arm a regen. Default 3. */
  saves: number
}

/** Fork knobs (strategy B, `cold-fork`). */
export interface MemorySummaryFork {
  /**
   * Prefix floor in tokens. Unset by default: then the request has no
   * `minPrefixTokens` and core uses the model minimum, else 1024.
   */
  minPrefixTokens?: number
  /** Where the instruction goes after the replayed request. Env wins. */
  tail: SummaryForkTail
  /** An unknown `fork.tail` config value. The job warns one time and uses `tail`. */
  tailUnknown?: string
  /**
   * Fork requests per session per local day, in this process. A restart
   * resets the count. 0 means no fork. Default 3.
   */
  perDay: number
}

/**
 * Params of the LLM summary pipeline. The background job reads them when
 * the strategy is not off. The load fragment reads the thresholds when
 * {@link MemoryConfig.inject} is "summary".
 */
export interface MemorySummaryParams {
  /** Raw strategy value (slug or comma list). Env wins in resolution. */
  strategy: string
  /** Model id for strategy C only. Empty string means unset. */
  model: string
  trigger: MemorySummaryTrigger
  fork: MemorySummaryFork
  /** Side-call price ceiling, USD per 1M input tokens. Default 1.0. */
  maxUsdPerMTokIn: number
  /** Side-call price ceiling, USD per 1M output tokens. Default 5.0. */
  maxUsdPerMTokOut: number
  /** TUI rows for all strategies. Default true. */
  showRows: boolean
  /**
   * Below this bullet count, skip the summarizer and fall back to
   * verbatim. Small memory files don't need compression. Default: 30.
   */
  minBullets: number
  /**
   * OR: below this byte count, skip the summarizer. Default: 15_000.
   * Either threshold alone triggers the skip.
   */
  minBytes: number
  /**
   * Bullets newer than the last regen before a new regen. Default 3.
   *
   * @deprecated No code reads it since the background job. The loader
   * still parses it, so an old config stays valid.
   */
  dirtyBullets: number
}

/**
 * Parameters for the `"latest"` inject mode. Only consulted when
 * {@link MemoryConfig.inject} === "latest".
 */
export interface MemoryLatestParams {
  /**
   * Number of most-recent bullets to inject per scope (global + project).
   * Default: 10.
   */
  top: number
}

/**
 * Resolved, fully-defaulted memory-plugin config. Returned by
 * {@link loadMemoryConfig}.
 */
export interface MemoryConfig {
  /** How (or whether) to inject memories at session start. */
  inject: MemoryInjectMode
  /** Latest-mode params. Only used when {@link inject} === "latest". */
  latest: MemoryLatestParams
  /** Summary-mode params. Only used when {@link inject} === "summary". */
  summary: MemorySummaryParams
}

/** Built-in defaults, applied per-key when missing or malformed. */
export const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  inject: "latest",
  latest: {
    top: 10,
  },
  summary: {
    strategy: "off",
    model: "",
    trigger: { idleMs: 5000, saves: 3 },
    fork: { tail: "with-last-reply", perDay: 3 },
    maxUsdPerMTokIn: 1.0,
    maxUsdPerMTokOut: 5.0,
    showRows: true,
    minBullets: 30,
    minBytes: 15_000,
    dirtyBullets: 3,
  },
}

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the user-config path. Mirrors `src/config.ts:configPath`
 * exactly so both readers see the same file.
 *
 * Resolution order (highest precedence first):
 *   1. `MINIMAL_AGENT_CONFIG` env var (full path override)
 *   2. `<home>/.minimal-agent/config.jsonc`
 *   3. `<home>/.minimal-agent/config.json` (legacy fallback)
 */
export function memoryConfigPath(opts: { home?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const env = opts.env ?? process.env
  const override = env.MINIMAL_AGENT_CONFIG
  if (override) return override
  // Route the data-root computation through the shared resolver so a
  // relocated `MINIMAL_AGENT_HOME` is honored. When a test pins
  // `opts.home`, hand the resolver `{ HOME: opts.home }` so the result is
  // exactly `join(opts.home, ".minimal-agent")`, the same as the prior
  // behavior. With no injected home, pass the resolved `env` so the
  // override env var (and `$HOME`) win.
  const dir =
    opts.home !== undefined ? resolveAgentHome({ HOME: opts.home }) : resolveAgentHome(env)
  const jsoncPath = join(dir, "config.jsonc")
  if (existsSync(jsoncPath)) return jsoncPath
  return join(dir, "config.json")
}

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

interface RawMemorySlice {
  inject?: unknown
  summary?: Record<string, unknown>
  latest?: Record<string, unknown>
}

/**
 * Read and validate the memory slice of the user config.
 *
 * Returns a {@link MemoryConfig} cloned from {@link DEFAULT_MEMORY_CONFIG}
 * for any failure mode (missing file, parse error, wrong types). Never
 * throws.
 *
 * The optional `opts.path` argument is for tests. In production callers
 * pass nothing and {@link memoryConfigPath} is consulted.
 */
export function loadMemoryConfig(
  opts: { path?: string; home?: string; env?: NodeJS.ProcessEnv } = {},
): MemoryConfig {
  const path = opts.path ?? memoryConfigPath({ home: opts.home, env: opts.env })
  const raw = readRawMemorySlice(path)
  return resolveMemoryConfig(raw)
}

/**
 * Pure resolver: takes a raw (untrusted) `plugins.memory` slice and
 * returns a fully-defaulted {@link MemoryConfig}. Exported for tests.
 *
 * Back-compat: legacy `summary.enabled === true` with no top-level
 * `inject` field resolves to `inject: "summary"`.
 */
export function resolveMemoryConfig(raw: RawMemorySlice | null): MemoryConfig {
  const cfg: MemoryConfig = {
    inject: DEFAULT_MEMORY_CONFIG.inject,
    latest: { ...DEFAULT_MEMORY_CONFIG.latest },
    summary: {
      ...DEFAULT_MEMORY_CONFIG.summary,
      trigger: { ...DEFAULT_MEMORY_CONFIG.summary.trigger },
      fork: { ...DEFAULT_MEMORY_CONFIG.summary.fork },
    },
  }
  if (!raw) return cfg

  // 1. Explicit inject mode (takes precedence over legacy summary.enabled).
  let injectSet = false
  if (typeof raw.inject === "string" && VALID_INJECT_MODES.has(raw.inject as MemoryInjectMode)) {
    cfg.inject = raw.inject as MemoryInjectMode
    injectSet = true
  }

  // 2. Summary sub-slice.
  const s = raw.summary
  if (s && typeof s === "object" && !Array.isArray(s)) {
    // 2a. Back-compat: legacy `summary.enabled: true` implies summary
    //     mode when the explicit knob is unset.
    if (!injectSet && s.enabled === true) {
      cfg.inject = "summary"
    }

    // 2b. Summary params (per-key validation, lenient).
    if (typeof s.strategy === "string") {
      cfg.summary.strategy = s.strategy
    }
    if (typeof s.model === "string" && s.model.length > 0) {
      cfg.summary.model = s.model
    }
    if (
      typeof s.maxUsdPerMTokIn === "number" &&
      Number.isFinite(s.maxUsdPerMTokIn) &&
      s.maxUsdPerMTokIn >= 0
    ) {
      cfg.summary.maxUsdPerMTokIn = s.maxUsdPerMTokIn
    }
    if (
      typeof s.maxUsdPerMTokOut === "number" &&
      Number.isFinite(s.maxUsdPerMTokOut) &&
      s.maxUsdPerMTokOut >= 0
    ) {
      cfg.summary.maxUsdPerMTokOut = s.maxUsdPerMTokOut
    }
    if (typeof s.showRows === "boolean") {
      cfg.summary.showRows = s.showRows
    }
    const t = s.trigger
    if (t && typeof t === "object" && !Array.isArray(t)) {
      const trig = t as Record<string, unknown>
      if (typeof trig.idleMs === "number" && Number.isFinite(trig.idleMs) && trig.idleMs >= 0) {
        cfg.summary.trigger.idleMs = Math.floor(trig.idleMs)
      }
      if (typeof trig.saves === "number" && Number.isFinite(trig.saves) && trig.saves >= 1) {
        cfg.summary.trigger.saves = Math.floor(trig.saves)
      }
    }
    const f = s.fork
    if (f && typeof f === "object" && !Array.isArray(f)) {
      const fk = f as Record<string, unknown>
      // Only a positive int sets it. 0 or an invalid value means unset.
      if (
        typeof fk.minPrefixTokens === "number" &&
        Number.isFinite(fk.minPrefixTokens) &&
        fk.minPrefixTokens >= 1
      ) {
        cfg.summary.fork.minPrefixTokens = Math.floor(fk.minPrefixTokens)
      }
      if (typeof fk.tail === "string" && isForkTail(fk.tail)) {
        cfg.summary.fork.tail = fk.tail
      } else if (fk.tail !== undefined) {
        // Keep the default. runColdFork warns one time about this value.
        cfg.summary.fork.tailUnknown = String(fk.tail)
      }
      if (typeof fk.perDay === "number" && Number.isFinite(fk.perDay) && fk.perDay >= 0) {
        cfg.summary.fork.perDay = Math.floor(fk.perDay)
      }
    }
    if (typeof s.minBullets === "number" && Number.isFinite(s.minBullets) && s.minBullets >= 0) {
      cfg.summary.minBullets = Math.floor(s.minBullets)
    }
    if (typeof s.minBytes === "number" && Number.isFinite(s.minBytes) && s.minBytes >= 0) {
      cfg.summary.minBytes = Math.floor(s.minBytes)
    }
    if (
      typeof s.dirtyBullets === "number" &&
      Number.isFinite(s.dirtyBullets) &&
      s.dirtyBullets >= 0
    ) {
      cfg.summary.dirtyBullets = Math.floor(s.dirtyBullets)
    }
  }

  // 3. Latest sub-slice.
  const l = raw.latest
  if (l && typeof l === "object" && !Array.isArray(l)) {
    if (typeof l.top === "number" && Number.isFinite(l.top) && l.top >= 1) {
      cfg.latest.top = Math.floor(l.top)
    }
  }

  return cfg
}

/**
 * Read the raw `plugins.memory` slice from disk. Returns `null` for any
 * failure (no file, bad JSON, missing slice). Pure I/O wrapper around
 * the JSONC parser.
 */
function readRawMemorySlice(path: string): RawMemorySlice | null {
  if (!existsSync(path)) return null
  let raw: string
  try {
    raw = readFileSync(path, "utf-8")
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = parseJsonc(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const plugins = (parsed as Record<string, unknown>).plugins
  if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) return null
  const memSlice = (plugins as Record<string, unknown>).memory
  if (!memSlice || typeof memSlice !== "object" || Array.isArray(memSlice)) return null
  return memSlice as RawMemorySlice
}
