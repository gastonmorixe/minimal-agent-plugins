/**
 * File paths of the job service, next to the session history (PROPOSAL 8.1).
 *
 * ```
 * <sessions>/<sid>.jobs/meta.json            nextSeq and the pinned idsPerFile
 * <sessions>/<sid>.jobs/active.jsonl         running, queued and unposted jobs
 * <sessions>/<sid>.jobs/archive/<NNNN>.jsonl append-only, idsPerFile ids per file
 * <sessions>/<sid>.jobs/<id>.log             the log head (and all of a small log)
 * <sessions>/<sid>.jobs/<id>.log.1|.log.2    the rolling tail segments
 * <sessions>/<sid>.jobs/<id>.status.json     the runner sidecar (detached jobs)
 * <sessions>/<sid>.jobs/<id>.result.json     the durable result, written once
 * ```
 *
 * Pure path math. No IO.
 *
 * @module lib/paths
 */

import { homedir } from "node:os"
import { join } from "node:path"

/** The sessions directory. `MINIMAL_AGENT_HOME` moves it. */
export function defaultSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.MINIMAL_AGENT_HOME?.trim() || join(homedir(), ".minimal-agent")
  return join(base, "sessions")
}

/** All file paths of one session. */
export interface JobPaths {
  /** `<sid>.jobs/`. */
  readonly dir: string
  /** `<sid>.jobs/meta.json`. */
  readonly meta: string
  /** `<sid>.jobs/active.jsonl`. */
  readonly active: string
  /** `<sid>.jobs/archive/`. */
  readonly archiveDir: string
  /** `<sid>.jobs/archive/<NNNN>.jsonl` of an archive file index. */
  archiveFile(index: number): string
  /** `<sid>.jobs/<id>.log`. */
  log(id: string): string
  /** `<sid>.jobs/<id>.status.json`. */
  status(id: string): string
  /** `<sid>.jobs/<id>.result.json`. */
  result(id: string): string
}

/** Build the {@link JobPaths} of a session. */
export function jobPaths(sessionsDir: string, sid: string): JobPaths {
  const dir = join(sessionsDir, `${sid}.jobs`)
  const archiveDir = join(dir, "archive")
  return {
    dir,
    meta: join(dir, "meta.json"),
    active: join(dir, "active.jsonl"),
    archiveDir,
    archiveFile: (index) => join(archiveDir, `${String(index).padStart(4, "0")}.jsonl`),
    log: (id) => join(dir, `${id}.log`),
    status: (id) => join(dir, `${id}.status.json`),
    result: (id) => join(dir, `${id}.result.json`),
  }
}
