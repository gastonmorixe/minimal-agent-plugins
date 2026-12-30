/**
 * Per-session job index: the Repository over `<sid>.bgjobs.jsonl`.
 *
 * Mirrors minimal-agent's sub-agents store: pure {@link parseRecords} /
 * {@link serializeRecords} (no IO) under a thin {@link BgJobStore} imperative
 * shell that reads/writes the file. One writer per session (the harness) is
 * expected, not enforced: see {@link BgJobStore.replaceAll}. A full rewrite per
 * mutation is fine: the file is tiny (one line per job).
 *
 * Collection-like (Repository pattern): `all`, `get`, `upsert`, `replaceAll`.
 * Id minting ({@link nextId}) is pure and monotonic so handles stay stable
 * across eviction.
 *
 * @module lib/store
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

import { indexPath } from "./paths.ts"
import { canonicalJobId, type JobId, type JobRecord, jobId } from "./types.ts"

// ---------------------------------------------------------------------------
// Pure parse / serialize
// ---------------------------------------------------------------------------

/**
 * Parse JSONL into records. Tolerant: blank lines and unparseable/!object lines
 * are skipped (a corrupt tail must not wipe the index). Order preserved.
 */
export function parseRecords(text: string): JobRecord[] {
  const out: JobRecord[] = []
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    let obj: unknown
    try {
      obj = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (obj && typeof obj === "object" && typeof (obj as JobRecord).id === "string") {
      const record = obj as JobRecord
      out.push({ ...record, id: canonicalJobId(record.id) })
    }
  }
  return out
}

/** Serialize records to JSONL (one compact line each, trailing newline). */
export function serializeRecords(records: readonly JobRecord[]): string {
  return records.length === 0 ? "" : `${records.map((r) => JSON.stringify(r)).join("\n")}\n`
}

/**
 * Mint the next job id: prefix + (max existing numeric suffix + 1), so ids are
 * monotonic and never reused even after a record is evicted. Pure. Default
 * prefix `"J"` yields `J1`, `J2`, ... `J100`.
 */
export function nextId(records: readonly JobRecord[], rawPrefix = "J"): JobId {
  const prefix = rawPrefix === "j" ? "J" : rawPrefix
  let max = 0
  for (const r of records) {
    if (!canonicalJobId(r.id).startsWith(prefix)) continue
    const n = Number.parseInt(r.id.slice(prefix.length), 10)
    if (Number.isFinite(n) && n > max) max = n
  }
  return jobId(`${prefix}${max + 1}`)
}

/**
 * Evict oldest TERMINAL records past `maxTotal`. Never evicts an active record.
 * Insertion order is oldest-first, so we scan from the front. Pure: returns a
 * new array. `isActiveFn` decides which records must be kept.
 */
export function evictExcess(
  records: readonly JobRecord[],
  maxTotal: number,
  isActiveFn: (r: JobRecord) => boolean,
): JobRecord[] {
  if (records.length <= maxTotal) return [...records]
  const out = [...records]
  let removable = out.filter((r) => !isActiveFn(r)).length
  let overBy = out.length - maxTotal
  for (let i = 0; i < out.length && overBy > 0 && removable > 0; ) {
    if (!isActiveFn(out[i])) {
      out.splice(i, 1)
      overBy--
      removable--
    } else {
      i++
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Store (imperative shell)
// ---------------------------------------------------------------------------

/** Injectable deps (tests point `dir` at a tmp folder; prod uses the default). */
export interface StoreDeps {
  /** Sessions directory. Defaults to the resolved `~/.minimal-agent/sessions`. */
  readonly sessionsDir: string
}

/**
 * Collection-like access to one session's job index. Construct one per session.
 * Every read hits disk (the file is tiny), every write is a full rewrite.
 */
export class BgJobStore {
  private readonly path: string

  constructor(
    public readonly sid: string,
    deps: StoreDeps,
  ) {
    this.path = indexPath(deps.sessionsDir, sid)
  }

  /** Absolute path to the backing file. */
  filePath(): string {
    return this.path
  }

  /** Load all records (empty when the file is absent). */
  all(): JobRecord[] {
    if (!existsSync(this.path)) return []
    return parseRecords(readFileSync(this.path, "utf-8"))
  }

  /** Fetch one record by id, or `null`. */
  get(id: string): JobRecord | null {
    const key = canonicalJobId(id)
    return this.all().find((r) => r.id === key) ?? null
  }

  /**
   * Replace the entire index (used by the reconcile pass). It writes a temporary
   * file in the same directory and renames it, so a reader in another process gets
   * the old list or the new one, never a part. It is no lock: when two processes
   * write the index of one session, the last write wins and records can be lost.
   */
  replaceAll(records: readonly JobRecord[]): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.${process.pid}.tmp`
    try {
      writeFileSync(tmp, serializeRecords(records))
      renameSync(tmp, this.path)
    } catch (err) {
      rmSync(tmp, { force: true })
      throw err
    }
  }

  /**
   * Insert or replace one record (matched by id), preserving order: an existing
   * id is updated in place, a new id is appended.
   */
  upsert(record: JobRecord): void {
    const records = this.all()
    const id = canonicalJobId(record.id)
    const idx = records.findIndex((r) => r.id === id)
    const updated = { ...record, id }
    if (idx === -1) records.push(updated)
    else records[idx] = updated
    this.replaceAll(records)
  }

  /** Mint the next handle id for this session (pure {@link nextId} over state). */
  nextId(prefix = "J"): JobId {
    return nextId(this.all(), prefix)
  }
}
