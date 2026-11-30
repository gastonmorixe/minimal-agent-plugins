/**
 * The job host: {@link superviseJob} (PROPOSAL 9.1).
 *
 * One function supervises one unit of work and gives a {@link JobHandle}
 * with `done`, `setDeadline(ms)`, `stop(reason)` and `promote()`. Two kinds:
 *
 * - `process`: spawns an argv (for example `bash -c <cmd>`) in its own
 *   process group, with stdout and stderr on separate pipes. It streams each
 *   chunk to the sinks with an incremental UTF-8 decode, so a character split
 *   across two chunks is never broken. It keeps per-stream text for the
 *   result, and a 64 KiB ring of interleaved bytes. A combined byte cap kills
 *   the group: SIGTERM, then SIGKILL after 2 s. The same escalation runs at
 *   the deadline, at an abort and at a stop. With `drainGroupOnLeaderExit`,
 *   the rest of the group is killed when the leader exits, so `cmd &` dies
 *   with the job.
 * - `in-process`: wraps a promise (for example a promoted tool call). The
 *   deadline and a stop abort its signal, then wait at most 2 s for the
 *   promise, so a tool can give its partial output.
 *
 * `promote()` turns the foreground call into a job: it stops the deadline
 * (the job service sets a new one), stops the cap and the text
 * accumulators, makes the abort signal a no-op, and turns on the group drain
 * at leader exit. The process and its output streams go on.
 *
 * The in-process host (a tool handler) and the detached host (`bin/runner.ts`)
 * both call this function, so the two paths cannot drift.
 *
 * @module lib/supervise
 */

import { KILL_GRACE_MS } from "./limits.ts"
import { ByteRing } from "./ring.ts"

/** The size of the interleaved in-memory tail. */
export const TAIL_RING_BYTES = 64 * 1024
/** How long the reader waits for a held pipe after the job ended by request. */
export const PIPE_RELEASE_MS = 200
/** The poll step while the host waits for an empty process group. */
const GROUP_POLL_MS = 25

/** A spawned child, as {@link superviseJob} needs it. Mirrors `Bun.spawn`. */
export interface SpawnedChild {
  readonly pid: number
  readonly stdout: ReadableStream<Uint8Array>
  readonly stderr: ReadableStream<Uint8Array>
  readonly exited: Promise<number>
  readonly exitCode: number | null
  readonly signalCode: string | null
  kill(signal?: NodeJS.Signals | number): void
}

/** The spawn options that {@link superviseJob} passes. */
export interface SpawnOptions {
  readonly cwd: string
  readonly env: Record<string, string>
  readonly stdin: "ignore"
  readonly stdout: "pipe"
  readonly stderr: "pipe"
  readonly detached: true
}

/** A spawn function. It throws an errno error when the OS refuses. */
export type SpawnFn = (argv: string[], opts: SpawnOptions) => SpawnedChild

/** The real spawn: `Bun.spawn`. */
export const bunSpawn: SpawnFn = (argv, opts) => Bun.spawn(argv, opts) as unknown as SpawnedChild

/** The spec of a process job. */
export interface ProcessJobSpec {
  readonly kind: "process"
  /** The argv. Use `["bash", "-c", cmd]` for a shell command. */
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string>
  /** The deadline in ms from the spawn. `null` or absent = none. */
  readonly timeoutMs?: number | null
  /** Combined stdout and stderr bytes before a kill. `null` or absent = no cap. */
  readonly capBytes?: number | null
  /** Kill the rest of the group when the leader exits. Default false. */
  readonly drainGroupOnLeaderExit?: boolean
  /** An abort before promote stops the job with `aborted`. */
  readonly signal?: AbortSignal
  /** Register the group for a kill at host exit. Returns the release function. */
  readonly registerChild?: (pid: number) => () => void
  /** The spawn function. Default {@link bunSpawn}. */
  readonly spawn?: SpawnFn
  /** Size of the interleaved tail ring. */
  readonly tailBytes?: number
}

/** The spec of an in-process job. */
export interface InProcessJobSpec<T> {
  readonly kind: "in-process"
  /** Start the work. The signal aborts when the job is stopped or timed out. */
  readonly run: (signal: AbortSignal) => Promise<T>
  /** The deadline in ms from the start. `null` or absent = none. */
  readonly timeoutMs?: number | null
  /** An abort before promote stops the job with `aborted`. */
  readonly signal?: AbortSignal
}

/** Any job spec. */
export type JobSpec = ProcessJobSpec | InProcessJobSpec<unknown>

/** Where the output of a process job goes while it runs. */
export interface JobSinks {
  /** Decoded stdout text, chunk by chunk. */
  stdout?(text: string): void
  /** Decoded stderr text, chunk by chunk. */
  stderr?(text: string): void
  /** Raw bytes of both streams in arrival order, for a log. */
  output?(bytes: Uint8Array, stream: "stdout" | "stderr"): void
  /** Called once with the leader pid after the spawn. */
  spawned?(pid: number, startedAt: number): void
}

/** How a process job ended. */
export type ProcessEnd = "exited" | "timedout" | "stopped" | "aborted" | "capped" | "failed"

/** The outcome of a process job. */
export interface ProcessOutcome {
  readonly kind: "process"
  readonly end: ProcessEnd
  /** The exit code of the leader. `null` on a signal or a failed spawn. */
  readonly exitCode: number | null
  /** The signal that ended the leader, for example `"SIGTERM"`. */
  readonly signal: string | null
  /** The stdout text before promote. Empty after a promote. */
  readonly stdout: string
  /** The stderr text before promote. Empty after a promote. */
  readonly stderr: string
  /** The last interleaved output, at most the ring size. */
  readonly tail: string
  /** True when the tail lost older bytes. */
  readonly tailWrapped: boolean
  /** All output bytes that the pipes gave. */
  readonly bytes: number
  /** The deadline that was active at the end. */
  readonly timeoutMs: number | null
  /** The stop reason, for `stopped`. */
  readonly reason?: string
  /** The spawn error, for `failed`. */
  readonly error?: string
  /** The errno of the spawn error, for example `"EAGAIN"`. */
  readonly errno?: string
  readonly promoted: boolean
  readonly pid?: number
  readonly startedAt: number
  readonly endedAt: number
}

/** How an in-process job ended. */
export type InProcessEnd = "done" | "failed" | "timedout" | "stopped" | "aborted"

/** The outcome of an in-process job. */
export interface InProcessOutcome<T> {
  readonly kind: "in-process"
  readonly end: InProcessEnd
  /** The value of the promise, also after a stop when it came within 2 s. */
  readonly value?: T
  /** The rejection text, for `failed`. */
  readonly error?: string
  readonly reason?: string
  readonly timeoutMs: number | null
  readonly promoted: boolean
  readonly startedAt: number
  readonly endedAt: number
}

/** The handle of a supervised job. */
export interface JobHandle<O> {
  /** The leader pid of a process job that spawned. */
  readonly pid?: number
  /** Resolves once with the outcome. Never rejects. */
  readonly done: Promise<O>
  /** Resolves when the leader process exits (process kind), or with `done`. */
  readonly leaderExited: Promise<void>
  /** True when the spawn failed at once. */
  readonly spawnFailed: boolean
  /** True after {@link JobHandle.promote}. */
  readonly promoted: boolean
  /** Set the deadline to `ms` from now. `null` removes it. */
  setDeadline(ms: number | null): void
  /** Stop the job: abort, or SIGTERM to the group then SIGKILL after 2 s. */
  stop(reason: string): void
  /** Detach from the foreground. See the module doc. */
  promote(): void
}

/** The errno codes of a spawn that can work later. */
export const RETRYABLE_SPAWN_ERRNOS: ReadonlySet<string> = new Set([
  "EAGAIN",
  "EMFILE",
  "ENFILE",
  "ENOMEM",
])

/** The errno code of an error, if it has one. */
export function errnoOf(e: unknown): string | undefined {
  const code = (e as NodeJS.ErrnoException | undefined)?.code
  return typeof code === "string" ? code : undefined
}

/** Supervise a process job. */
export function superviseJob(spec: ProcessJobSpec, sinks?: JobSinks): JobHandle<ProcessOutcome>
/** Supervise an in-process job. */
export function superviseJob<T>(
  spec: InProcessJobSpec<T>,
  sinks?: JobSinks,
): JobHandle<InProcessOutcome<T>>
/** Supervise one job. See the module doc. */
export function superviseJob<T>(
  spec: ProcessJobSpec | InProcessJobSpec<T>,
  sinks: JobSinks = {},
): JobHandle<ProcessOutcome> | JobHandle<InProcessOutcome<T>> {
  return spec.kind === "process" ? superviseProcess(spec, sinks) : superviseInProcess(spec)
}

// ---------------------------------------------------------------------------
// Process kind
// ---------------------------------------------------------------------------

type EndCause =
  | { kind: "timedout" }
  | { kind: "stopped"; reason: string }
  | { kind: "aborted" }
  | { kind: "capped" }

/** Signal a whole process group, then the leader alone as a fallback. */
export function killGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig)
    return
  } catch {
    // The group is gone or not ours: try the leader alone.
  }
  try {
    process.kill(pid, sig)
  } catch {
    // Already gone.
  }
}

/** True while any process of the group `pid` lives. */
export function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (e) {
    return errnoOf(e) === "EPERM"
  }
}

function superviseProcess(spec: ProcessJobSpec, sinks: JobSinks): JobHandle<ProcessOutcome> {
  const startedAt = Date.now()
  const spawn = spec.spawn ?? bunSpawn
  let child: SpawnedChild
  try {
    child = spawn([...spec.argv], {
      cwd: spec.cwd,
      env: spec.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    })
  } catch (e) {
    return failedSpawnHandle(e, startedAt, spec.timeoutMs ?? null)
  }
  const pid = child.pid
  const release = spec.registerChild?.(pid)
  sinks.spawned?.(pid, startedAt)

  const ring = new ByteRing(spec.tailBytes ?? TAIL_RING_BYTES)
  let promoted = false
  let drainGroup = spec.drainGroupOnLeaderExit ?? false
  let cause: EndCause | undefined
  let leaderDone = false
  let capped = false
  let capCount = 0
  let totalBytes = 0
  let timeoutMs: number | null = spec.timeoutMs ?? null
  let deadline: ReturnType<typeof setTimeout> | undefined
  let escalation: ReturnType<typeof setTimeout> | undefined
  let pipeRelease: ReturnType<typeof setTimeout> | undefined
  const acc = { stdout: "", stderr: "" }
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = []

  const cancelReaders = (): void => {
    for (const r of readers) r.cancel().catch(() => undefined)
  }
  const armPipeRelease = (): void => {
    if (pipeRelease) return
    pipeRelease = setTimeout(cancelReaders, PIPE_RELEASE_MS)
    pipeRelease.unref?.()
  }
  const escalate = (): void => {
    killGroup(pid, "SIGTERM")
    if (escalation) return
    escalation = setTimeout(() => {
      if (groupAlive(pid)) killGroup(pid, "SIGKILL")
      armPipeRelease()
    }, KILL_GRACE_MS)
    escalation.unref?.()
  }
  const terminate = (c: EndCause): void => {
    // After the leader exit a cause counts only while a held pipe keeps the
    // call open (no group drain). With the drain the exit code is the result.
    if (!cause && (!leaderDone || !drainGroup)) cause = c
    escalate()
    if (leaderDone) armPipeRelease()
  }
  const setDeadline = (ms: number | null): void => {
    if (deadline) clearTimeout(deadline)
    deadline = undefined
    timeoutMs = ms
    if (ms === null) return
    deadline = setTimeout(() => terminate({ kind: "timedout" }), Math.max(0, ms))
    deadline.unref?.()
  }
  setDeadline(timeoutMs)

  const onAbort = (): void => {
    if (!promoted) terminate({ kind: "aborted" })
  }
  if (spec.signal) {
    if (spec.signal.aborted) onAbort()
    else spec.signal.addEventListener("abort", onAbort, { once: true })
  }

  const drain = async (
    stream: ReadableStream<Uint8Array>,
    name: "stdout" | "stderr",
  ): Promise<void> => {
    const decoder = new TextDecoder()
    const reader = stream.getReader()
    readers.push(reader)
    const emit = name === "stdout" ? sinks.stdout : sinks.stderr
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (capped) continue
        totalBytes += value.byteLength
        if (!promoted && spec.capBytes != null) {
          capCount += value.byteLength
          if (capCount > spec.capBytes) {
            capped = true
            terminate({ kind: "capped" })
            continue
          }
        }
        ring.push(value)
        sinks.output?.(value, name)
        const text = decoder.decode(value, { stream: true })
        if (text) {
          if (!promoted) acc[name] += text
          emit?.(text)
        }
      }
    } catch {
      // A cancelled reader ends the drain.
    } finally {
      reader.releaseLock()
    }
    const rest = capped ? "" : decoder.decode()
    if (rest) {
      if (!promoted) acc[name] += rest
      emit?.(rest)
    }
  }

  let resolveLeader: () => void = () => undefined
  const leaderExited = new Promise<void>((r) => {
    resolveLeader = r
  })

  const waitGroupEmpty = async (untilMs: number): Promise<void> => {
    while (groupAlive(pid) && Date.now() < untilMs) await Bun.sleep(GROUP_POLL_MS)
  }

  const leader = child.exited.then(async () => {
    leaderDone = true
    resolveLeader()
    if (cause) armPipeRelease()
    if (!drainGroup || !groupAlive(pid)) return
    killGroup(pid, "SIGTERM")
    await waitGroupEmpty(Date.now() + KILL_GRACE_MS)
    if (groupAlive(pid)) {
      killGroup(pid, "SIGKILL")
      await waitGroupEmpty(Date.now() + KILL_GRACE_MS)
    }
    armPipeRelease()
  })

  const done = Promise.all([drain(child.stdout, "stdout"), drain(child.stderr, "stderr"), leader])
    .then(() => child.exited)
    .then((): ProcessOutcome => {
      if (deadline) clearTimeout(deadline)
      if (escalation) clearTimeout(escalation)
      if (pipeRelease) clearTimeout(pipeRelease)
      spec.signal?.removeEventListener("abort", onAbort)
      if (!groupAlive(pid)) release?.()
      const tailBytes = ring.snapshot()
      const c = cause
      return {
        kind: "process",
        end: c ? c.kind : "exited",
        exitCode: child.exitCode,
        signal: child.signalCode ?? null,
        stdout: acc.stdout,
        stderr: acc.stderr,
        tail: new TextDecoder().decode(tailBytes),
        tailWrapped: ring.wrapped,
        bytes: totalBytes,
        timeoutMs,
        ...(c?.kind === "stopped" ? { reason: c.reason } : {}),
        promoted,
        pid,
        startedAt,
        endedAt: Date.now(),
      }
    })

  return {
    pid,
    done,
    leaderExited,
    spawnFailed: false,
    get promoted() {
      return promoted
    },
    setDeadline,
    stop(reason) {
      terminate({ kind: "stopped", reason })
    },
    promote() {
      if (promoted) return
      promoted = true
      drainGroup = true
      acc.stdout = ""
      acc.stderr = ""
      setDeadline(null)
      spec.signal?.removeEventListener("abort", onAbort)
      if (leaderDone && groupAlive(pid)) {
        killGroup(pid, "SIGTERM")
        armPipeRelease()
      }
    },
  }
}

function failedSpawnHandle(
  e: unknown,
  startedAt: number,
  timeoutMs: number | null,
): JobHandle<ProcessOutcome> {
  const errno = errnoOf(e)
  const outcome: ProcessOutcome = {
    kind: "process",
    end: "failed",
    exitCode: null,
    signal: null,
    stdout: "",
    stderr: "",
    tail: "",
    tailWrapped: false,
    bytes: 0,
    timeoutMs,
    error: e instanceof Error ? e.message : String(e),
    ...(errno ? { errno } : {}),
    promoted: false,
    startedAt,
    endedAt: Date.now(),
  }
  return {
    done: Promise.resolve(outcome),
    leaderExited: Promise.resolve(),
    spawnFailed: true,
    promoted: false,
    setDeadline: () => undefined,
    stop: () => undefined,
    promote: () => undefined,
  }
}

// ---------------------------------------------------------------------------
// In-process kind
// ---------------------------------------------------------------------------

type InProcessCause =
  | { kind: "timedout" }
  | { kind: "stopped"; reason: string }
  | { kind: "aborted" }

function superviseInProcess<T>(spec: InProcessJobSpec<T>): JobHandle<InProcessOutcome<T>> {
  const startedAt = Date.now()
  const ac = new AbortController()
  let promoted = false
  let cause: InProcessCause | undefined
  let settled = false
  let timeoutMs: number | null = spec.timeoutMs ?? null
  let deadline: ReturnType<typeof setTimeout> | undefined
  let grace: ReturnType<typeof setTimeout> | undefined
  let resolveDone: (o: InProcessOutcome<T>) => void = () => undefined
  const done = new Promise<InProcessOutcome<T>>((r) => {
    resolveDone = r
  })

  const finish = (end: InProcessEnd, extra: { value?: T; error?: string }): void => {
    if (settled) return
    settled = true
    if (deadline) clearTimeout(deadline)
    if (grace) clearTimeout(grace)
    spec.signal?.removeEventListener("abort", onAbort)
    resolveDone({
      kind: "in-process",
      end,
      ...("value" in extra ? { value: extra.value } : {}),
      ...(extra.error !== undefined ? { error: extra.error } : {}),
      ...(cause?.kind === "stopped" ? { reason: cause.reason } : {}),
      timeoutMs,
      promoted,
      startedAt,
      endedAt: Date.now(),
    })
  }

  const terminate = (c: InProcessCause): void => {
    if (settled || cause) return
    cause = c
    if (deadline) clearTimeout(deadline)
    ac.abort(c.kind === "stopped" ? c.reason : c.kind === "timedout" ? "timeout" : "aborted")
    grace = setTimeout(() => finish(c.kind, {}), KILL_GRACE_MS)
    grace.unref?.()
  }

  const setDeadline = (ms: number | null): void => {
    if (deadline) clearTimeout(deadline)
    deadline = undefined
    timeoutMs = ms
    if (ms === null || settled || cause) return
    deadline = setTimeout(() => terminate({ kind: "timedout" }), Math.max(0, ms))
    deadline.unref?.()
  }

  function onAbort(): void {
    if (!promoted) terminate({ kind: "aborted" })
  }

  let work: Promise<T>
  try {
    work = Promise.resolve(spec.run(ac.signal))
  } catch (e) {
    work = Promise.reject(e)
  }
  work.then(
    (value) => finish(cause ? cause.kind : "done", { value }),
    (e: unknown) =>
      finish(cause ? cause.kind : "failed", { error: e instanceof Error ? e.message : String(e) }),
  )
  setDeadline(timeoutMs)
  if (spec.signal) {
    if (spec.signal.aborted) onAbort()
    else spec.signal.addEventListener("abort", onAbort, { once: true })
  }

  return {
    done,
    leaderExited: done.then(() => undefined),
    spawnFailed: false,
    get promoted() {
      return promoted
    },
    setDeadline,
    stop(reason) {
      terminate({ kind: "stopped", reason })
    },
    promote() {
      if (promoted) return
      promoted = true
      setDeadline(null)
      spec.signal?.removeEventListener("abort", onAbort)
    },
  }
}
