/**
 * Read finished jobs from the archive (PROPOSAL 8.1). The store gives one
 * record by id. `JobStatus` also lists the last finished jobs, so this module
 * reads the newest archive files.
 *
 * @module lib/archive
 */

import { readdirSync, readFileSync } from "node:fs"

import { compareJobIds, isTerminal, type JobRecord, seqOf } from "./model.ts"
import type { JobPaths } from "./paths.ts"
import { parseRecords } from "./store.ts"

/** The index of each archive file, newest first. */
function archiveIndexes(paths: JobPaths): number[] {
  let names: string[]
  try {
    names = readdirSync(paths.archiveDir)
  } catch {
    return []
  }
  return names
    .filter((f) => /^\d+\.jsonl$/.test(f))
    .map((f) => Number.parseInt(f, 10))
    .sort((a, b) => b - a)
}

/**
 * The newest finished jobs of the archive, in numeric id order. The last
 * line of an id wins. It reads whole files from the newest one until it has
 * `limit` jobs, so it never reads the whole archive.
 *
 * @param paths - The paths of the session.
 * @param limit - The most jobs to give.
 */
export function readRecentArchived(paths: JobPaths, limit: number): JobRecord[] {
  if (limit <= 0) return []
  const found = new Map<string, JobRecord>()
  for (const index of archiveIndexes(paths)) {
    let text: string
    try {
      text = readFileSync(paths.archiveFile(index), "utf8")
    } catch {
      continue
    }
    for (const r of parseRecords(text)) {
      if (seqOf(r.id) !== undefined && isTerminal(r.state)) found.set(r.id, r)
    }
    if (found.size >= limit) break
  }
  return [...found.values()].sort((a, b) => compareJobIds(a.id, b.id)).slice(-limit)
}
