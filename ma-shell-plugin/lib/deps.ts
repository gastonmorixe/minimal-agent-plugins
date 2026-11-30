/**
 * The dependencies of the plugin Bash (PROPOSAL 9.2), and the small pure
 * helpers that mirror core: the child env and the result texts.
 *
 * TEMPORARY SEAMS. Each interface in this file is a local stand-in for a core
 * public seam that phase 2 of the design adds (`CwdPort`, the tool env port,
 * the synthetic text resolver, the call sinks and the child registry). When
 * core exports them, replace these types with the core types and delete the
 * copies here. Do not add behavior to them.
 *
 * @module lib/deps
 */

import type {
  SyntheticFacts,
  SyntheticKind,
} from "@minimal-agent/core/plugin-api/types/synthetic-text"
import { childEnv } from "@minimal-agent/core/plugin-api/utils/self-spawn"

/**
 * The sticky Bash cwd. Stand-in for the core `CwdPort` (phase 2).
 * A bare `cd` calls `set`. A spawn reads `get` one time.
 */
export interface CwdPort {
  /** The current sticky cwd, an absolute path. */
  get(): string
  /** Move the sticky cwd. The port fires its own change event. */
  set(path: string): void
}

/**
 * The host values for the child env (core `ToolEnvPort.values().env`).
 * Stand-in for the core tool env port (phase 2).
 */
export interface ShellEnvPort {
  /** The env values that the host adds, read one time at spawn. */
  values(): Readonly<Record<string, string | undefined>>
}

/**
 * The text resolver: the same shape as core `SyntheticTextResolver`. The
 * texts come from `ma-core-tools-plugin` (`tool_text.Bash.*` kinds) and
 * `ma-turn-recovery-plugin` (`tool_result.aborted`). Stand-in for the core
 * resolver seam (phase 2).
 */
export interface ShellText {
  /** The text of one kind, for the facts. `""` when no provider owns the kind. */
  resolve(kind: SyntheticKind, facts: SyntheticFacts): string
}

/** All that {@link runBash} needs from its host. See the module doc. */
export interface ShellDeps {
  /** The sticky cwd. */
  readonly cwd: CwdPort
  /** Host env values. Absent: no added values. */
  readonly env?: ShellEnvPort
  /** The base env. Default `process.env`. */
  readonly processEnv?: Readonly<Record<string, string | undefined>>
  /** The text resolver. Absent: every text is `""` (bare core). */
  readonly text?: ShellText
  /** The abort signal of the call. No effect after a promote. */
  readonly signal?: AbortSignal
  /** Decoded stdout text, chunk by chunk, until a promote. */
  readonly onStdout?: (text: string) => void
  /** Decoded stderr text, chunk by chunk, until a promote. */
  readonly onStderr?: (text: string) => void
  /** Raw bytes of both streams, in arrival order, also after a promote (for a job log). */
  readonly onOutput?: (bytes: Uint8Array, stream: "stdout" | "stderr") => void
  /** Register the process group for a kill at host exit. Gives the release function. */
  readonly registerChild?: (pid: number) => () => void
}

/**
 * The sub-agent identity keys. A copy of core `SUBAGENT_IDENTITY_ENV_KEYS`
 * (`src/tools/tools.ts`), which has no public export yet. Keep the two lists
 * equal until core exports it (phase 2).
 */
export const SUBAGENT_IDENTITY_ENV_KEYS: readonly string[] = [
  "MINIMAL_AGENT_SUBAGENT_LEAD",
  "MINIMAL_AGENT_SUBAGENT_ID",
  "MINIMAL_AGENT_SUBAGENT_ROLE",
  "MINIMAL_AGENT_SUBAGENT_SID",
  "MINIMAL_AGENT_SUBAGENT_DEPTH",
  "MINIMAL_AGENT_SUBAGENT_RESULT_PATH",
  "MINIMAL_AGENT_SUBAGENT_EXPECT_ARTIFACTS",
  "MINIMAL_AGENT_LEAD_PID",
  "MINIMAL_AGENT_SUBAGENT_BUDGET",
  "MINIMAL_AGENT_SUBAGENT_STARTED_AT",
  "MINIMAL_AGENT_WRAP_UP_TOOLS",
]

/**
 * The env of a Bash child, as core `bashChildEnv` plus `TERM=dumb`: drop the
 * undefined values and `BUN_BE_BUN` (`childEnv`), drop the sub-agent
 * identity keys, then set `TERM=dumb`. A host value cannot change `TERM`.
 */
export function shellChildEnv(
  processEnv: Readonly<Record<string, string | undefined>>,
  hostValues: Readonly<Record<string, string | undefined>> = {},
): Record<string, string> {
  const out = childEnv({ ...processEnv, ...hostValues })
  for (const key of SUBAGENT_IDENTITY_ENV_KEYS) delete out[key]
  return { ...out, TERM: "dumb" }
}

/** The result texts of Bash. Each mirrors one function of core `tool-result-text.ts`. */
export const bashText = {
  /** `tool_result.aborted` with `site: "runtime"`. */
  aborted: (t: ShellText | undefined): string => say(t, "tool_result.aborted", { site: "runtime" }),
  /** `tool_text.Bash.aborted`: the marker after partial output. */
  abortMarker: (t: ShellText | undefined): string => say(t, "tool_text.Bash.aborted", {}),
  /** `tool_text.Bash.cd_no_dir`. */
  cdNoDir: (t: ShellText | undefined, path: string): string =>
    say(t, "tool_text.Bash.cd_no_dir", { path }),
  /** `tool_text.Bash.output_cap`. */
  outputCap: (t: ShellText | undefined, maxBytes: number): string =>
    say(t, "tool_text.Bash.output_cap", { maxBytes }),
  /** `tool_text.Bash.timed_out`. `clamped` is a fact only when it is true. */
  timedOut: (t: ShellText | undefined, timeoutMs: number, clamped: boolean): string =>
    say(t, "tool_text.Bash.timed_out", clamped ? { timeoutMs, clamped: true } : { timeoutMs }),
  /** `tool_text.Bash.exit_code`. A null code has no `exitCode` fact. */
  exitCode: (t: ShellText | undefined, exitCode: number | null): string =>
    say(t, "tool_text.Bash.exit_code", exitCode === null ? {} : { exitCode }),
  /** `tool_text.Bash.error`. */
  error: (t: ShellText | undefined, detail: string): string =>
    say(t, "tool_text.Bash.error", { detail }),
}

function say(t: ShellText | undefined, kind: SyntheticKind, facts: SyntheticFacts): string {
  return t ? t.resolve(kind, facts) : ""
}
