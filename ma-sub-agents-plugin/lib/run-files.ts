/**
 * Move the per-run files of a worker aside before a continue (S1 4.3 Part 1, E5).
 *
 * A resumed run must not inherit the end-of-run mark of the old run. The old
 * `<sid>.stream.ndjson` moves to `<sid>.stream.<n>.ndjson`, and `<sid>.log`
 * moves to `<sid>.log.<n>` with the same n. n is the first integer from 1 for
 * which neither archive exists. The launch then creates new files.
 *
 * @module sub-agents/lib/run-files
 */

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"

import { err, ok, type Result } from "./types.ts"

/** The file operations of {@link archiveRunFiles}. Tests inject a fake. */
export interface RunFileOps {
  readonly exists: (path: string) => boolean
  readonly rename: (from: string, to: string) => void
}

/** Real file operations. */
export const realRunFileOps: RunFileOps = {
  exists: existsSync,
  rename: renameSync,
}

/** One file that moved: put it back with {@link restoreRunFiles}. */
export interface MovedFile {
  readonly from: string
  readonly to: string
}

/** The archive name of a stream file for run n: `<sid>.stream.<n>.ndjson`. */
export function streamArchivePath(streamPath: string, n: number): string {
  return streamPath.replace(/\.ndjson$/, `.${n}.ndjson`)
}

/** The first free n from 1 for the stream archive and the log archive. */
function firstFreeN(streamPath: string, logPath: string, ops: RunFileOps): number {
  let n = 1
  while (ops.exists(streamArchivePath(streamPath, n)) || ops.exists(`${logPath}.${n}`)) n++
  return n
}

/**
 * Move the stream (required) and the log (best effort) aside. Returns the
 * moved files, or an error when the stream rename fails. Then the caller must
 * not launch: the old stream would end the new run at once.
 */
export function archiveRunFiles(
  streamPath: string,
  logPath: string,
  ops: RunFileOps = realRunFileOps,
): Result<MovedFile[]> {
  const hasStream = ops.exists(streamPath)
  const hasLog = ops.exists(logPath)
  if (!hasStream && !hasLog) return ok([])
  const n = firstFreeN(streamPath, logPath, ops)
  const moved: MovedFile[] = []
  if (hasStream) {
    const to = streamArchivePath(streamPath, n)
    try {
      ops.rename(streamPath, to)
    } catch (e) {
      return err(
        `Cannot move the old stream file aside: ${e instanceof Error ? e.message : String(e)}. The worker did not start.`,
      )
    }
    moved.push({ from: streamPath, to })
  }
  if (hasLog) {
    const to = `${logPath}.${n}`
    try {
      ops.rename(logPath, to)
      moved.push({ from: logPath, to })
    } catch {
      // Best effort: an old log line can only mislead the crash miner.
    }
  }
  return ok(moved)
}

/** Put moved files back (best effort), for a launch that failed. */
export function restoreRunFiles(
  moved: readonly MovedFile[],
  ops: RunFileOps = realRunFileOps,
): void {
  for (const m of moved) {
    try {
      ops.rename(m.to, m.from)
    } catch {
      // Best effort: the record stays terminal either way.
    }
  }
}

/**
 * Delete the result sentinel of the old run and give its bytes, or
 * `undefined` when there was none. Call it only after the archive succeeds,
 * so an archive error keeps the old sentinel (review m4).
 */
export function takeSentinel(resultPath: string): Buffer | undefined {
  let bytes: Buffer | undefined
  try {
    bytes = readFileSync(resultPath)
  } catch {
    return undefined
  }
  try {
    rmSync(resultPath, { force: true })
  } catch {
    // A sentinel that cannot be deleted stays. The launch still goes on.
  }
  return bytes
}

/** Write back a sentinel from {@link takeSentinel} after a launch error. Best effort. */
export function restoreSentinel(resultPath: string, bytes: Buffer | undefined): void {
  if (bytes === undefined) return
  try {
    writeFileSync(resultPath, bytes)
  } catch {
    // Best effort: the record stays terminal either way.
  }
}
