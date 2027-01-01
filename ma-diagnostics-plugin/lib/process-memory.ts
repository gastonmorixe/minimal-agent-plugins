/**
 * Resident memory of a server process, from one `ps` call.
 *
 * @module plugins/diagnostics/lib/process-memory
 */
import { execFile } from "node:child_process"

/** Resident memory of `pid` in MB, or null when it is not available. */
export type MemorySampler = (pid: number) => Promise<number | null>

/**
 * A `ps` that takes longer than this gives no value. Only for a `ps` that
 * hangs: a loaded machine makes it slow, and there the guard is necessary.
 */
const PS_TIMEOUT_MS = 5000

/**
 * Sum the resident memory of `pid` and its direct children from the output of
 * `ps -axo pid=,ppid=,rss=` (KB). Null when `pid` is not in the output.
 */
export function residentMb(psOutput: string, pid: number): number | null {
  let kb = 0
  let found = false
  for (const line of psOutput.split("\n")) {
    const [rowPid, parent, rss] = line.trim().split(/\s+/).map(Number)
    if (rowPid === pid) found = true
    if (rowPid === pid || parent === pid) kb += rss || 0
  }
  return found ? Math.round(kb / 1024) : null
}

/**
 * Sample a server and its direct children. The children count because
 * `sourcekit-lsp` runs `clangd` as one, and a `tsc` started by an old Node runs
 * the native compiler as one. Never rejects.
 */
export const sampleMemory: MemorySampler = (pid) =>
  new Promise((resolve) => {
    execFile("ps", ["-axo", "pid=,ppid=,rss="], { timeout: PS_TIMEOUT_MS }, (err, stdout) =>
      resolve(err ? null : residentMb(stdout, pid)),
    )
  })
