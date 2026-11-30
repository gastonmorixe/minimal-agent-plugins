/**
 * The pure part of the detached runner (`bin/runner.ts`), PROPOSAL 9.5.
 *
 * Changes from `ma-background-plugin/lib/runner-core.ts`:
 *
 * - The spec comes in ONE env key, {@link RUNNER_SPEC_ENV}, as JSON. It holds
 *   the argv (not a fixed `bash -c`) and the job env that the harness
 *   computed. The runner gives the job only `spec.env`, without any
 *   `MA_BG_*` or `MA_JOBS_*` key, so the runner contract never leaks into
 *   the job.
 * - Stdin carries JSONL ops. `{"op":"timeout","ms":N}` sets the deadline to
 *   N ms from now (`null` or `"infinite"` removes it). `{"op":"stop"}` stops
 *   the job. A partial line waits for its newline, a broken line and an
 *   unknown op are ignored. EOF still stops the job.
 * - The sidecar records the runner protocol version, {@link RUNNER_PROTOCOL}.
 *
 * No IO here.
 *
 * @module lib/runner-core
 */

import type { LogLimits } from "./limits.ts"
import { err, ok, type Result } from "./model.ts"
import type { ProcessOutcome } from "./supervise.ts"

/** The env key that carries the runner spec as JSON. */
export const RUNNER_SPEC_ENV = "MA_JOBS_RUNNER_SPEC"
/** The runner protocol version. Bump it when an op or a sidecar field changes. */
export const RUNNER_PROTOCOL = 1
/** The self-spawn script id of the runner (`<plugin id>/<script name>`). */
export const RUNNER_SCRIPT_ID = "ma-jobs/runner"
/** How long the runner waits for the leader exit after stdin EOF. */
export const EOF_SETTLE_MS = 50

/** The env key prefixes that never reach a job. */
export const RUNNER_ENV_PREFIXES: readonly string[] = ["MA_BG_", "MA_JOBS_"]

/** What the harness gives the runner. */
export interface RunnerSpec {
  readonly id: string
  readonly argv: readonly string[]
  readonly cwd: string
  /** The full job env, computed by the harness. */
  readonly env: Record<string, string>
  readonly logPath: string
  readonly statusPath: string
  /** The deadline from the spawn. `null` = none. */
  readonly timeoutMs: number | null
  readonly log?: Partial<LogLimits>
}

/** Remove every runner contract key from a job env. Pure. */
export function stripRunnerEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (!RUNNER_ENV_PREFIXES.some((p) => k.startsWith(p))) out[k] = v
  }
  return out
}

/** Build the runner env: the base env plus the spec key. Pure. */
export function buildRunnerEnv(
  base: Record<string, string>,
  spec: RunnerSpec,
): Record<string, string> {
  return { ...stripRunnerEnv(base), [RUNNER_SPEC_ENV]: JSON.stringify(spec) }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

function isStringRecord(v: unknown): v is Record<string, string> {
  return isObj(v) && Object.values(v).every((x) => typeof x === "string")
}

/** Parse and check the runner spec from the runner env. Pure. */
export function parseRunnerSpec(env: Record<string, string | undefined>): Result<RunnerSpec> {
  const raw = env[RUNNER_SPEC_ENV]
  if (!raw) return err(`${RUNNER_SPEC_ENV} is required`)
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch {
    return err(`${RUNNER_SPEC_ENV} is not valid JSON`)
  }
  if (!isObj(v)) return err(`${RUNNER_SPEC_ENV} must be an object`)
  const str = (k: string): string | undefined =>
    typeof v[k] === "string" && (v[k] as string).length > 0 ? (v[k] as string) : undefined
  const id = str("id")
  const cwd = str("cwd")
  const logPath = str("logPath")
  const statusPath = str("statusPath")
  if (!id || !cwd || !logPath || !statusPath) {
    return err("runner spec needs id, cwd, logPath and statusPath")
  }
  const argv = v.argv
  if (
    !Array.isArray(argv) ||
    argv.length === 0 ||
    !argv.every((a) => typeof a === "string" && a.length > 0)
  ) {
    return err("runner spec argv must be a non-empty string array")
  }
  if (!isStringRecord(v.env)) return err("runner spec env must be a string map")
  const t = v.timeoutMs
  if (t !== null && !(typeof t === "number" && Number.isFinite(t) && t > 0)) {
    return err("runner spec timeoutMs must be a positive number or null")
  }
  return ok({
    id,
    argv: argv as string[],
    cwd,
    env: stripRunnerEnv(v.env),
    logPath,
    statusPath,
    timeoutMs: t,
    ...(isObj(v.log) ? { log: v.log as Partial<LogLimits> } : {}),
  })
}

/** A stdin op of the runner. */
export type RunnerOp =
  | { readonly op: "timeout"; readonly ms: number | null }
  | { readonly op: "stop"; readonly reason?: string }

/** Encode an op as one JSONL line. Pure. */
export function encodeOp(op: RunnerOp): string {
  return `${JSON.stringify(op)}\n`
}

/** Parse one op line. `undefined` for a broken line or an unknown op. Pure. */
export function parseOpLine(line: string): RunnerOp | undefined {
  let v: unknown
  try {
    v = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isObj(v)) return undefined
  if (v.op === "timeout") {
    if (v.ms === null || v.ms === "infinite") return { op: "timeout", ms: null }
    if (typeof v.ms === "number" && Number.isFinite(v.ms) && v.ms >= 0) {
      return { op: "timeout", ms: Math.round(v.ms) }
    }
    return undefined
  }
  if (v.op === "stop") {
    return typeof v.reason === "string" ? { op: "stop", reason: v.reason } : { op: "stop" }
  }
  return undefined
}

/** Splits a byte stream into op lines. A partial line waits for more input. */
export class OpLineReader {
  private buf = ""
  private readonly decoder = new TextDecoder()

  /** Add input. Returns the ops of the complete lines. */
  push(chunk: Uint8Array | string): RunnerOp[] {
    this.buf += typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true })
    const out: RunnerOp[] = []
    let nl = this.buf.indexOf("\n")
    while (nl >= 0) {
      const line = this.buf.slice(0, nl).trim()
      this.buf = this.buf.slice(nl + 1)
      if (line) {
        const op = parseOpLine(line)
        if (op) out.push(op)
      }
      nl = this.buf.indexOf("\n")
    }
    return out
  }
}

// ---------------------------------------------------------------------------
// Sidecar
// ---------------------------------------------------------------------------

/** The phase of a runner sidecar. */
export type SidecarPhase = "running" | "exited" | "timedout" | "stopped" | "failed"

/** The runner-owned status file `<id>.status.json`. */
export interface Sidecar {
  readonly v: 2
  /** The runner protocol version. */
  readonly proto: number
  readonly id: string
  readonly phase: SidecarPhase
  readonly runnerPid: number
  readonly jobPid?: number
  /** Epoch ms of the spawn. */
  readonly startedAt: number
  readonly endedAt?: number
  readonly exitCode?: number | null
  readonly signal?: string
  readonly timeoutMs?: number | null
  readonly reason?: string
  readonly error?: string
  readonly errno?: string
  readonly bytesLogged?: number
}

const PHASES: ReadonlySet<string> = new Set(["running", "exited", "timedout", "stopped", "failed"])

/** Check an unknown value as a {@link Sidecar}. `undefined` when it is broken. Pure. */
export function parseSidecar(raw: unknown): Sidecar | undefined {
  if (!isObj(raw) || raw.v !== 2) return undefined
  if (typeof raw.id !== "string" || typeof raw.phase !== "string" || !PHASES.has(raw.phase)) {
    return undefined
  }
  if (typeof raw.startedAt !== "number" || typeof raw.runnerPid !== "number") return undefined
  return raw as unknown as Sidecar
}

/** The base fields of every sidecar. */
export interface SidecarBase {
  readonly id: string
  readonly runnerPid: number
  readonly jobPid?: number
  readonly startedAt: number
}

/** The `running` sidecar. Pure. */
export function runningSidecar(base: SidecarBase): Sidecar {
  return { v: 2, proto: RUNNER_PROTOCOL, ...base, phase: "running" }
}

/** Map a process outcome to the terminal sidecar. Pure. */
export function outcomeSidecar(base: SidecarBase, o: ProcessOutcome): Sidecar {
  const common = {
    v: 2 as const,
    proto: RUNNER_PROTOCOL,
    ...base,
    endedAt: o.endedAt,
    bytesLogged: o.bytes,
  }
  switch (o.end) {
    case "exited":
      return {
        ...common,
        phase: "exited",
        exitCode: o.exitCode,
        ...(o.signal ? { signal: o.signal } : {}),
      }
    case "timedout":
      return { ...common, phase: "timedout", timeoutMs: o.timeoutMs }
    case "stopped":
      return { ...common, phase: "stopped", reason: o.reason ?? STOP_REASON.REQUEST }
    case "aborted":
      return { ...common, phase: "stopped", reason: STOP_REASON.REQUEST }
    case "capped":
      return { ...common, phase: "stopped", reason: STOP_REASON.OUTPUT_CAP }
    case "failed":
      return {
        ...common,
        phase: "failed",
        error: o.error ?? "spawn failed",
        ...(o.errno ? { errno: o.errno } : {}),
      }
    default: {
      const exhaustive: never = o.end
      throw new Error(`unknown end: ${String(exhaustive)}`)
    }
  }
}

/** The reasons that the runner records when it stops a job. */
export const STOP_REASON = {
  /** The harness went away (stdin EOF). */
  HARNESS_EXIT: "harness exited (stdin closed)",
  /** A stop op or a signal to the runner. */
  REQUEST: "stopped by request",
  /** The runner was reparented. */
  ORPHANED: "harness gone (reparented)",
  /** The log reached its cap with `log.onCap: "kill"`. */
  OUTPUT_CAP: "output_cap",
} as const
