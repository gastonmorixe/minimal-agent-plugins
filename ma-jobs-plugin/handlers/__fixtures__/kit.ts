/**
 * Test kit of the job tools: a temp sessions dir, a runtime with a fake
 * clock, and a call context. Tests only.
 *
 * @module handlers/__fixtures__/kit
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { ToolContext, ToolOutput, ToolSideband } from "../../lib/host-types.ts"
import { JobRegistry, type LiveJob } from "../../lib/job-registry.ts"
import type { JobRecord, TerminalState } from "../../lib/model.ts"
import { createJobsRuntime, type JobsRuntime, setJobsRuntime } from "../../lib/runtime.ts"
import type { CreateJobInput } from "../../lib/service.ts"
import { SpawnQueue } from "../../lib/spawn-queue.ts"

/** The session id of the kit. */
export const SID = "kit-session"

/** A temp session with a runtime. */
export interface Kit {
  readonly dir: string
  readonly rt: JobsRuntime
  readonly registry: JobRegistry
  readonly queue: SpawnQueue<unknown>
  /** The fake clock in epoch ms. Set `clock.t` to move it. */
  readonly clock: { t: number }
  readonly completions: unknown[]
  /** Make a call context for one tool call. */
  ctx(input: unknown, opts?: { abort?: AbortSignal; sideband?: ToolSideband }): ToolContext
  /** Make a job. A job with no `state` runs. */
  job(over?: Partial<CreateJobInput>): JobRecord
  /** Write log files of a job. */
  log(id: string, head: string, tail1?: string, tail2?: string): void
  /** Settle a job and move it to the archive. */
  settle(id: string, state: TerminalState, content?: string, isError?: boolean): void
  /** Remove the temp dir. */
  done(): void
}

/** The text of a result, for a short assertion. */
export function textOf(o: ToolOutput): string {
  return o.content
}

/** A live job whose stop only counts the calls. */
export function fakeLive(): LiveJob & { readonly calls: string[] } {
  const calls: string[] = []
  return { calls, stop: (reason) => void calls.push(reason) }
}

/**
 * Make a kit. The runtime polls every 5 ms and waits 150 ms for a stop, so a
 * test stays fast.
 */
export function makeKit(opts: { maxReadBytes?: number } = {}): Kit {
  const dir = mkdtempSync(join(tmpdir(), "ma-jobs-tools-"))
  // The handlers read the sessions dir from `MINIMAL_AGENT_HOME`.
  const sessionsDir = join(dir, "sessions")
  const clock = { t: 1_000_000 }
  const registry = new JobRegistry()
  const queue = new SpawnQueue<unknown>({ timer: false })
  const completions: unknown[] = []
  const rt = createJobsRuntime({
    sessionsDir,
    sessionId: SID,
    registry,
    queue,
    now: () => clock.t,
    pollMs: 5,
    stopWaitMs: 150,
    ...(opts.maxReadBytes !== undefined ? { maxReadBytes: opts.maxReadBytes } : {}),
    onCompletion: (c) => void completions.push(c),
  })
  setJobsRuntime(sessionsDir, SID, rt)
  const job = (over: Partial<CreateJobInput> = {}): JobRecord =>
    rt.service.create({
      tool: "Bash",
      title: "npm test",
      inputSummary: "npm test",
      cwd: dir,
      timeoutMs: null,
      spec: { kind: "process", argv: ["bash", "-c", "npm test"], host: "in-process" },
      ...over,
    })
  return {
    dir,
    rt,
    registry,
    queue,
    clock,
    completions,
    ctx: (input, o = {}) => ({
      trigger: { type: "tool", input },
      cwd: dir,
      env: { MINIMAL_AGENT_HOME: dir },
      abort: o.abort ?? new AbortController().signal,
      agent: { sessionId: SID },
      ...(o.sideband ? { sideband: o.sideband } : {}),
    }),
    job,
    log: (id, head, tail1, tail2) => {
      const base = rt.service.store.paths.log(id)
      writeFileSync(base, head)
      if (tail1 !== undefined) writeFileSync(`${base}.1`, tail1)
      if (tail2 !== undefined) writeFileSync(`${base}.2`, tail2)
    },
    settle: (id, state, content = "ok", isError = false) => {
      rt.service.settle(id, state, { content, isError })
      rt.service.store.archive(id)
    },
    done: () => rmSync(dir, { recursive: true, force: true }),
  }
}
