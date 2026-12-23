/**
 * Runtime resolvers shared by the handlers + heartbeat: how to re-invoke the
 * agent, this process's nesting depth, the sessions dir, and a default model.
 * These read the environment the host/loader provides; kept tiny and pure-ish
 * (env in, value out) so handlers stay thin.
 *
 * @module sub-agents/lib/runtime
 */

import { selfSpawn } from "@minimal-agent/core/plugin-api/utils/self-spawn"

import { DEFAULT_POLICY, type GuardPolicy } from "./guard.ts"
import { ENV_DEPTH } from "./spawn-plan.ts"
import { defaultSessionsDir } from "./store.ts"

/** Read a positive-integer env override, or a fallback. */
function intEnv(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key]
  if (!raw) return fallback
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** Test seam for {@link resolveAgentBin}: the run mode and runtime binary. */
export interface AgentBinOptions {
  /** Default `process.execPath` (bun from source, the agent binary compiled). */
  readonly execPath?: string
  /** Default `isStandaloneExecutable()` (true in a `bun build --compile` binary). */
  readonly standalone?: boolean
}

/**
 * How to launch a child `minimal-agent`. Delegates to core's
 * `selfSpawn().agent()`, which is the single place that knows both run modes:
 *   1. `MINIMAL_AGENT_BIN` (space-separated argv) wins when set. The helper
 *      reads it from `env`, so it is applied exactly once, here. An override
 *      that starts `bun` must carry the core `BUN_ISOLATION_FLAGS` itself.
 *   2. Source run: `[execPath, ...BUN_ISOLATION_FLAGS, entry]`, this runtime
 *      (bun), the flags that ignore the project's `tsconfig.json`,
 *      `bunfig.toml` and `.env`, and the CLI entry from `argv[1]` (`/…/src/index.ts`).
 *   3. Compiled binary: `[execPath]`, the binary itself. `argv` there is
 *      `["bun", "/$bunfs/root/…"]`, which names no runnable file, so it is
 *      never used.
 */
export function resolveAgentBin(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
  opts: AgentBinOptions = {},
): string[] {
  return selfSpawn({ env, argv, ...opts }).agent()
}

/**
 * This process's nesting depth. The lead (a normal interactive/one-shot run)
 * is depth 0; a spawned worker carries {@link ENV_DEPTH} so it knows it is
 * deeper and can self-enforce the nesting ban.
 */
export function resolveDepth(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[ENV_DEPTH]
  if (!raw) return 0
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

/** The sessions directory (honors `MINIMAL_AGENT_HOME`). */
export function resolveSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return defaultSessionsDir(env)
}

/**
 * Explicit env-level model override for workers, or `""` when unset.
 *
 * The sub-agents plugin is provider/model-AGNOSTIC: it never names a vendor
 * SKU. There is intentionally NO hardcoded fallback here. The real default is
 * resolved one layer up (`handler-deps`) from the LEAD's own live model via
 * `ctx.queryModelInfo()`, so a worker inherits whatever model+provider the user
 * is actually running. When nothing is knowable, the empty string flows through
 * and the spawn plan OMITS `--model` entirely, letting the spawned child
 * self-resolve through its own `userConfig.model ?? DEFAULT_MODEL` path (the
 * same resolution the lead used). Guessing "cheapest" would be wrong: a worker
 * may be free, or smarter than or equal to the parent.
 *
 * Precedence (highest first): per-spawn `model` → `MINIMAL_AGENT_SUBAGENT_MODEL`
 * (this fn) → lead's live model → omit the flag.
 */
export function resolveModelOverride(env: NodeJS.ProcessEnv = process.env): string {
  return env.MINIMAL_AGENT_SUBAGENT_MODEL?.trim() || ""
}

/** Read a `--flag value` or `--flag=value` CLI argument from `argv`. */
function readLongFlag(argv: readonly string[], flag: string): string {
  const prefix = `${flag}=`
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === flag) {
      const v = argv[i + 1]?.trim()
      if (v && !v.startsWith("-")) return v
    } else if (arg?.startsWith(prefix)) {
      const v = arg.slice(prefix.length).trim()
      if (v) return v
    }
  }
  return ""
}

/**
 * Lead's named auth credential (`--credential-name`), or `""` when unset.
 *
 * Multi-account providers (two ChatGPT OAuth entries, multiple Grok OAuth
 * logins) select by display name. The lead process was started with
 * `--credential-name <name>`; that flag is NOT published into process.env by
 * core today, so we recover it from the lead's own argv (and an optional env
 * override for tests / future publish). Without this, workers fall back to the
 * provider's default displayName and can authenticate as a different account
 * than the lead (Brittany/Nathan Codex 400 on the wrong ChatGPT account).
 *
 * Precedence: `MINIMAL_AGENT_CREDENTIAL_NAME` env → `--credential-name` on
 * `argv` (typically `process.argv` of the lead).
 */
export function resolveCredentialName(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): string {
  const fromEnv = env.MINIMAL_AGENT_CREDENTIAL_NAME?.trim()
  if (fromEnv) return fromEnv
  return readLongFlag(argv, "--credential-name")
}

/**
 * Lead's resolved reasoning effort, or `""` when unset.
 *
 * Core publishes `MINIMAL_AGENT_EFFORT` after boot via
 * `publishResolvedRequestEnv` (the wire value the lead is actually using). We
 * also accept an explicit `--effort` on argv as a fallback when env was cleared.
 * Used so workers can inherit the lead's effort when the worker model supports
 * it — and so the spawn plan can scrub the env when it does not.
 */
export function resolveLeadEffort(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): string {
  const fromEnv = env.MINIMAL_AGENT_EFFORT?.trim()
  if (fromEnv) return fromEnv
  const fromLong = readLongFlag(argv, "--effort")
  if (fromLong) return fromLong
  // short form `-e` used by some launchers
  const short = argv.indexOf("-e")
  if (short >= 0) {
    const v = argv[short + 1]?.trim()
    if (v && !v.startsWith("-")) return v
  }
  return ""
}

/**
 * Lead's thinking-history mode (`--thinking-history` CLI flag or
 * `MINIMAL_AGENT_THINKING_HISTORY` env var), or `undefined` when unset. Used as
 * a fallback when the lead's startup profile is absent or omits
 * `thinkingHistory`.
 */
export function resolveLeadThinkingHistory(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): "strip" | "keep" | undefined {
  const fromCli = readLongFlag(argv, "--thinking-history").toLowerCase()
  if (fromCli === "keep" || fromCli === "strip") return fromCli
  const fromEnv = env.MINIMAL_AGENT_THINKING_HISTORY?.trim().toLowerCase()
  if (fromEnv === "keep" || fromEnv === "strip") return fromEnv
  return undefined
}

/**
 * Whether to let the active provider auto-pick a per-role model for built-in
 * specialists (scout/balanced/deep tiers), instead of inheriting the lead's
 * model. OFF by default, and that default is deliberate.
 *
 * The old behavior silently downgraded: spawn `explorer` while running Opus and
 * the worker launched on Haiku, spawn `worker` and it launched on Sonnet,
 * because the role recommendation sat AHEAD of the lead's model in precedence.
 * Nobody asked for that. The user is paying for the model they chose; a
 * delegated unit of work runs on that same model unless the user says
 * otherwise. Cost is the user's call to make, not ours to guess.
 *
 * Set `MINIMAL_AGENT_SUBAGENT_AUTO_TIER=1` to opt back into provider role
 * recommendations (cheap scouts, flagship for deep work). Even then, an
 * explicit per-spawn `model` and `MINIMAL_AGENT_SUBAGENT_MODEL` still win.
 */
export function resolveAutoTier(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MINIMAL_AGENT_SUBAGENT_AUTO_TIER === "1"
}

/**
 * The guard policy, with env overrides over {@link DEFAULT_POLICY}. Lets a user
 * who wants to run fleets in the extreme (tens-to-hundreds of workers) raise
 * the caps, or a cautious user lower them:
 *   - `MINIMAL_AGENT_SUBAGENT_MAX_CONCURRENT` (default unlimited)
 *   - `MINIMAL_AGENT_SUBAGENT_MAX_TOTAL`      (default unlimited)
 *   - `MINIMAL_AGENT_SUBAGENT_MAX_DEPTH`      (default 1 — the nesting ban)
 */
export function resolvePolicy(env: NodeJS.ProcessEnv = process.env): GuardPolicy {
  return {
    maxDepth: intEnv(env, "MINIMAL_AGENT_SUBAGENT_MAX_DEPTH", DEFAULT_POLICY.maxDepth),
    maxConcurrent: intEnv(
      env,
      "MINIMAL_AGENT_SUBAGENT_MAX_CONCURRENT",
      DEFAULT_POLICY.maxConcurrent,
    ),
    maxTotal: intEnv(env, "MINIMAL_AGENT_SUBAGENT_MAX_TOTAL", DEFAULT_POLICY.maxTotal),
  }
}

/**
 * Token total above which the fleet widget paints its cost GOLD. Default
 * 200k; override with `MINIMAL_AGENT_SUBAGENT_TOKEN_BUDGET`. Multi-agent burns
 * ~15x chat tokens, so this keeps the cost glanceable.
 */
export function resolveTokenBudget(env: NodeJS.ProcessEnv = process.env): number {
  return intEnv(env, "MINIMAL_AGENT_SUBAGENT_TOKEN_BUDGET", 200_000)
}
