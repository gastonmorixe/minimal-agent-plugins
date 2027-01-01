/**
 * Signals to the process of a worker, and the wait for its end. A pid can belong
 * to a different process after a lead restart, so each pid that this process did
 * not start is identified by its command line first.
 *
 * @module sub-agents/lib/old-process
 */

import { isTracked, isTrackedExited } from "./spawn.ts"
import { FINISHED_EXIT_WAIT_MS } from "./supervisor-shell.ts"

const POLL_MS = 50
/** How long a process can need to go away after SIGKILL. */
const KILL_WAIT_MS = 2_000
/** The longest time that `ps` can hold a lead that ends. */
const PS_LIMIT_MS = 500

const psArgv = (pid: number): string[] => ["ps", "-ww", "-o", "command=", "-p", String(pid)]
const isWorkerCommand = (command: string, sid: string): boolean =>
  command.includes(`--session-id ${sid}`)

/** Options of {@link waitForOldProcess}. */
export interface OldProcessWait {
  /** The time before the SIGKILL. Default: {@link FINISHED_EXIT_WAIT_MS}. */
  readonly limitMs?: number
  readonly signal?: AbortSignal | undefined
  /** The command line of a process, or `undefined` when it is not known. Default: `ps`. */
  readonly commandOf?: (pid: number) => string | undefined | Promise<string | undefined>
}

async function psCommand(pid: number): Promise<string | undefined> {
  try {
    const ps = Bun.spawn(psArgv(pid), {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    })
    return (await new Response(ps.stdout).text()).trim() || undefined
  } catch {
    return undefined
  }
}

function psCommandSync(pid: number): string | undefined {
  try {
    const ps = Bun.spawnSync(psArgv(pid), { stderr: "ignore", timeout: PS_LIMIT_MS })
    return ps.stdout.toString().trim() || undefined
  } catch {
    return undefined
  }
}

function isAlive(pid: number): boolean {
  if (isTrackedExited(pid)) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Send `signal` to process `pid` of the worker session `sid`. It never signals a
 * different process that got the pid.
 *
 * @returns `sent`, `gone` (no such process, or a different one), or `unknown`
 * when the process lives but could not be identified: then it gets no signal.
 */
export function signalWorker(
  pid: number,
  sid: string,
  signal: "SIGTERM" | "SIGKILL",
): "sent" | "gone" | "unknown" {
  if (!isAlive(pid)) return "gone"
  if (!isTracked(pid)) {
    const command = psCommandSync(pid)
    if (command === undefined) return isAlive(pid) ? "unknown" : "gone"
    if (!isWorkerCommand(command, sid)) return "gone"
  }
  try {
    process.kill(pid, signal)
    return "sent"
  } catch {
    return "gone"
  }
}

/**
 * Wait until process `pid` of the worker session `sid` ended, and kill it at
 * the limit. A different process with that pid is no reason to wait, and it is
 * never killed.
 *
 * @returns `ended`, `aborted` (`signal`), or `alive` when the process did not
 * end or could not be identified at the limit.
 */
export async function waitForOldProcess(
  pid: number,
  sid: string,
  opts: OldProcessWait = {},
): Promise<"ended" | "alive" | "aborted"> {
  const commandOf = opts.commandOf ?? psCommand
  /** `undefined`: not known. */
  const isWorker = async (): Promise<boolean | undefined> => {
    const command = await commandOf(pid)
    return command === undefined ? undefined : isWorkerCommand(command, sid)
  }
  /** Poll until the process is gone. False at the limit or at an abort. */
  const gone = async (limitMs: number): Promise<boolean> => {
    const end = performance.now() + limitMs
    while (isAlive(pid)) {
      if (opts.signal?.aborted || performance.now() >= end) return false
      await Bun.sleep(POLL_MS)
    }
    return true
  }

  if (!isAlive(pid) || (await isWorker()) === false) return "ended"
  if (await gone(opts.limitMs ?? FINISHED_EXIT_WAIT_MS)) return "ended"
  if (opts.signal?.aborted) return "aborted"
  const worker = await isWorker()
  if (worker === false) return "ended"
  if (worker === undefined) return isAlive(pid) ? "alive" : "ended"
  try {
    process.kill(pid, "SIGKILL")
  } catch {
    // It ended just now.
  }
  return (await gone(KILL_WAIT_MS)) ? "ended" : "alive"
}
