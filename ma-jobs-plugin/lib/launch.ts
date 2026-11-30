/**
 * The harness side of the detached runner: start it and talk to it.
 *
 * The harness starts `bin/runner.ts` detached, with `stdin: "pipe"`, and
 * keeps the write end open. The open pipe is the liveness link: when the
 * harness dies by any means, the runner sees EOF and stops the job. The
 * handle sends JSONL ops ({@link RunnerHandle.setDeadline},
 * {@link RunnerHandle.stop}) on the same pipe.
 *
 * @module lib/launch
 */

import { join } from "node:path"

import { selfSpawn } from "@minimal-agent/core/plugin-api/utils/self-spawn"

import { buildRunnerEnv, encodeOp, RUNNER_SCRIPT_ID, type RunnerSpec } from "./runner-core.ts"

/** A started runner. */
export interface RunnerHandle {
  readonly pid: number
  /** Resolves with the runner exit code. */
  readonly exited: Promise<number>
  /** Send `{"op":"timeout","ms":N}`. `null` removes the deadline. */
  setDeadline(ms: number | null): void
  /** Send `{"op":"stop"}`. */
  stop(reason?: string): void
  /** Close the pipe: the runner stops the job. Idempotent. */
  closeStdin(): void
}

/** What `Bun.spawn` gives for a runner, reduced to what the handle needs. */
interface RunnerProc {
  readonly pid: number
  readonly exited: Promise<number>
  readonly stdin: { write(s: string): unknown; flush?(): unknown; end(): unknown }
}

/** The spawn of a runner. Throws an errno error when the OS refuses. */
export type RunnerSpawnFn = (argv: string[], env: Record<string, string>, cwd: string) => RunnerProc

/** The real runner spawn: detached, stdin piped, output ignored. */
export const realRunnerSpawn: RunnerSpawnFn = (argv, env, cwd) =>
  Bun.spawn(argv, {
    cwd,
    env,
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  }) as unknown as RunnerProc

/**
 * The absolute path of `bin/runner.ts` in the package. `packageDir` is the
 * handler `ctx.packageDir`, never `import.meta.dir` (a compiled binary has
 * no plugin files on disk).
 */
export function runnerPath(packageDir: string): string {
  return join(packageDir, "bin", "runner.ts")
}

/**
 * The argv that starts the runner: `[bun, <pkg>/bin/runner.ts]` from source,
 * `[<binary>, "__run", "ma-jobs/runner"]` from a compiled binary.
 */
export function runnerArgv(packageDir: string): string[] {
  return selfSpawn().script(RUNNER_SCRIPT_ID, runnerPath(packageDir))
}

/** Options of {@link launchRunner}. */
export interface LaunchOptions {
  /** The argv that starts the runner, from {@link runnerArgv}. */
  readonly argv: readonly string[]
  /** The env of the runner process itself (PATH and so on). */
  readonly baseEnv?: Record<string, string>
  readonly spawn?: RunnerSpawnFn
}

/**
 * Start a detached runner for `spec`. Throws the spawn error (the caller
 * puts the job in the spawn queue on `EAGAIN` and similar).
 */
export function launchRunner(spec: RunnerSpec, opts: LaunchOptions): RunnerHandle {
  const argv = [...opts.argv]
  const env = buildRunnerEnv(opts.baseEnv ?? spec.env, spec)
  const proc = (opts.spawn ?? realRunnerSpawn)(argv, env, spec.cwd)
  let closed = false
  const send = (line: string): void => {
    if (closed) return
    try {
      proc.stdin.write(line)
      proc.stdin.flush?.()
    } catch {
      // The runner is gone. Reconcile reads its sidecar.
    }
  }
  return {
    pid: proc.pid,
    exited: proc.exited,
    setDeadline: (ms) => send(encodeOp({ op: "timeout", ms })),
    stop: (reason) => send(encodeOp(reason ? { op: "stop", reason } : { op: "stop" })),
    closeStdin() {
      if (closed) return
      closed = true
      try {
        proc.stdin.end()
      } catch {
        // Already closed.
      }
    },
  }
}
