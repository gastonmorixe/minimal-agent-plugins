#!/usr/bin/env bun
/**
 * The detached job runner: the detached host of {@link superviseJob}
 * (PROPOSAL 9.1 and 9.5).
 *
 * The harness starts it detached with `stdin: "pipe"` and keeps the write end
 * open. The runner:
 *
 * 1. reads its spec from `MA_JOBS_RUNNER_SPEC` (JSON),
 * 2. runs `superviseJob` with the group drain on, so the job and every
 *    child it left die with it, and writes the combined output to the log
 *    with rotation,
 * 3. writes `<id>.status.json` at start and once at the end,
 * 4. reads JSONL ops from stdin (`timeout`, `stop`),
 * 5. stops the job at stdin EOF, at SIGTERM, SIGINT or SIGHUP, and when its
 *    parent changes (the ppid poll, because Bun has no PDEATHSIG).
 *
 * Settle race fix: at EOF the runner waits up to 50 ms for the leader exit.
 * When the exit comes first, the job settles `exited`, not `stopped`.
 *
 * It exports only {@link main}, so a compiled binary can dispatch it as
 * `<binary> __run ma-jobs/runner`. Run directly, the `import.meta.main`
 * guard calls `main` and exits with its code.
 *
 * @module bin/runner
 */

import { mkdirSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

import { LogWriter } from "../lib/log.ts"
import {
  EOF_SETTLE_MS,
  OpLineReader,
  outcomeSidecar,
  parseRunnerSpec,
  runningSidecar,
  type Sidecar,
  type SidecarBase,
  STOP_REASON,
} from "../lib/runner-core.ts"
import { superviseJob } from "../lib/supervise.ts"

const PPID_POLL_MS = 1000

function writeSidecar(path: string, s: Sidecar): void {
  try {
    const tmp = `${path}.tmp`
    writeFileSync(tmp, JSON.stringify(s))
    renameSync(tmp, path)
  } catch {
    // The harness reconciles a missing sidecar as lost.
  }
}

/**
 * Run one supervised job.
 *
 * @param _argv - Arguments after the script (unused, the spec is in the env).
 * @returns The exit code: 2 on a bad spec, else 0.
 */
export async function main(_argv: string[] = []): Promise<number> {
  const parsed = parseRunnerSpec(process.env as Record<string, string | undefined>)
  if (!parsed.ok) {
    process.stderr.write(`[ma-jobs/runner] ${parsed.error}\n`)
    return 2
  }
  const spec = parsed.value
  mkdirSync(dirname(spec.logPath), { recursive: true })

  let handleRef: { stop(reason: string): void } | undefined
  const log = new LogWriter({
    path: spec.logPath,
    ...(spec.log ? { limits: spec.log } : {}),
    onCap: () => handleRef?.stop(STOP_REASON.OUTPUT_CAP),
  })

  let base: SidecarBase = { id: spec.id, runnerPid: process.pid, startedAt: Date.now() }
  const handle = superviseJob(
    {
      kind: "process",
      argv: spec.argv,
      cwd: spec.cwd,
      env: spec.env,
      timeoutMs: spec.timeoutMs,
      drainGroupOnLeaderExit: true,
    },
    {
      output: (bytes) => log.write(bytes),
      spawned: (jobPid, startedAt) => {
        base = { ...base, jobPid, startedAt }
      },
    },
  )
  handleRef = handle

  let leaderDone = handle.spawnFailed
  void handle.leaderExited.then(() => {
    leaderDone = true
  })

  const stopWith = (reason: string): void => handle.stop(reason)

  let eofSeen = false
  const onEof = (): void => {
    if (eofSeen) return
    eofSeen = true
    if (leaderDone) return
    const t = setTimeout(() => {
      if (!leaderDone) stopWith(STOP_REASON.HARNESS_EXIT)
    }, EOF_SETTLE_MS)
    void handle.leaderExited.then(() => clearTimeout(t))
  }
  const ops = new OpLineReader()
  process.stdin.on("data", (chunk: Uint8Array | string) => {
    for (const op of ops.push(chunk)) {
      if (op.op === "timeout") handle.setDeadline(op.ms)
      else stopWith(op.reason ?? STOP_REASON.REQUEST)
    }
  })
  process.stdin.on("end", onEof)
  process.stdin.on("close", onEof)
  process.stdin.on("error", onEof)
  process.stdin.resume()

  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(sig, () => stopWith(STOP_REASON.REQUEST))
  }
  const originalPpid = process.ppid
  const ppidTimer = setInterval(() => {
    if (process.ppid !== originalPpid || process.ppid === 1) stopWith(STOP_REASON.ORPHANED)
  }, PPID_POLL_MS)
  ppidTimer.unref?.()

  if (!handle.spawnFailed) writeSidecar(spec.statusPath, runningSidecar(base))

  const outcome = await handle.done
  clearInterval(ppidTimer)
  log.close()
  writeSidecar(spec.statusPath, outcomeSidecar(base, outcome))
  return 0
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)))
}
