/**
 * The job store of one session (PROPOSAL 8.1, retention over months).
 *
 * - `active.jsonl` holds running and queued jobs, and terminal jobs whose
 *   completion core has not answered yet. It stays small, so a full rewrite
 *   per change is fine. Reconcile and the heartbeat read only this file.
 * - `archive/<NNNN>.jsonl` is append-only. A job moves there on any `post()`
 *   answer. File `NNNN` is `floor(seq / idsPerFile)`.
 * - `meta.json` holds `nextSeq` and pins `idsPerFile` at creation, so a later
 *   config change does not break the lookup of old ids. Ids come from
 *   `nextSeq`, so an id is never used two times.
 * - `<id>.result.json` is written once at settle, and nothing in this module
 *   deletes the result of an undelivered id.
 *
 * Failure rule: a write that fails (ENOSPC, EMFILE) does not throw. The store
 * keeps the change in memory, sets {@link JobStore.dirty} and writes again at
 * the next {@link JobStore.flush}.
 *
 * @module lib/store
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"

import { DEFAULT_IDS_PER_FILE, IDS_PER_FILE_FLOOR } from "./limits.ts"
import {
  compareJobIds,
  idOfSeq,
  isTerminal,
  type JobId,
  type JobRecord,
  type JobResultFile,
  seqOf,
} from "./model.ts"
import { type JobPaths, jobPaths } from "./paths.ts"

/** The body of `meta.json`. */
export interface JobsMeta {
  readonly v: 1
  /** The sequence of the next job id. Starts at 1. */
  readonly nextSeq: number
  /** Ids per archive file. Pinned when the session dir is made. */
  readonly idsPerFile: number
}

/** The file operations of the store. A test can make one of them fail. */
export interface StoreFs {
  readText(path: string): string | undefined
  /** Write a whole file through a temp file and a rename. */
  writeAtomic(path: string, text: string): void
  append(path: string, text: string): void
  /** Write a new file. Returns false when the file exists. */
  writeNew(path: string, text: string): boolean
  mkdir(path: string): void
  list(dir: string): string[]
  remove(path: string): void
}

/** The real {@link StoreFs}. */
export const realStoreFs: StoreFs = {
  readText(path) {
    try {
      return readFileSync(path, "utf8")
    } catch {
      return undefined
    }
  },
  writeAtomic(path, text) {
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, text)
    renameSync(tmp, path)
  },
  append(path, text) {
    appendFileSync(path, text)
  },
  writeNew(path, text) {
    try {
      writeFileSync(path, text, { flag: "wx" })
      return true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false
      throw e
    }
  },
  mkdir(path) {
    mkdirSync(path, { recursive: true })
  },
  list(dir) {
    try {
      return readdirSync(dir)
    } catch {
      return []
    }
  },
  remove(path) {
    rmSync(path, { force: true, recursive: true })
  },
}

/** Parse JSONL records. A blank or broken line is skipped. */
export function parseRecords(text: string): JobRecord[] {
  const out: JobRecord[] = []
  for (const line of text.split("\n")) {
    const t = line.trim()
    if (t.length === 0) continue
    try {
      const obj = JSON.parse(t) as unknown
      if (obj && typeof obj === "object" && typeof (obj as JobRecord).id === "string") {
        out.push(obj as JobRecord)
      }
    } catch {
      // A torn line: skip it, never lose the rest of the file.
    }
  }
  return out
}

/** Serialize records to JSONL with a final newline. */
export function serializeRecords(records: readonly JobRecord[]): string {
  return records.length === 0 ? "" : `${records.map((r) => JSON.stringify(r)).join("\n")}\n`
}

/** The archive file index of a sequence number. */
export function archiveIndexOf(seq: number, idsPerFile: number): number {
  return Math.floor(seq / idsPerFile)
}

/** Options of {@link JobStore}. */
export interface JobStoreOptions {
  /** Ids per archive file for a NEW session dir. An existing `meta.json` wins. */
  readonly idsPerFile?: number
  readonly fs?: StoreFs
}

/**
 * The store of one session. One writer per session: the harness that owns
 * the session. Call {@link JobStore.open} once before use.
 */
export class JobStore {
  /** The file paths of this session. */
  readonly paths: JobPaths
  private readonly fs: StoreFs
  private readonly wantIdsPerFile: number
  private meta: JobsMeta | undefined
  private readonly active = new Map<string, JobRecord>()
  private metaDirty = false
  private activeDirty = false
  private readonly archiveBacklog: JobRecord[] = []

  /**
   * Make a store for `<sessionsDir>/<sid>.jobs/`.
   *
   * @param sessionsDir - The sessions directory.
   * @param sid - The session id.
   * @param opts - Options.
   */
  constructor(sessionsDir: string, sid: string, opts: JobStoreOptions = {}) {
    this.paths = jobPaths(sessionsDir, sid)
    this.fs = opts.fs ?? realStoreFs
    this.wantIdsPerFile = Math.max(IDS_PER_FILE_FLOOR, opts.idsPerFile ?? DEFAULT_IDS_PER_FILE)
  }

  /** True when a change is only in memory, because a write failed. */
  get dirty(): boolean {
    return this.metaDirty || this.activeDirty || this.archiveBacklog.length > 0
  }

  /** The pinned ids per archive file. */
  get idsPerFile(): number {
    return this.requireMeta().idsPerFile
  }

  /** The sequence of the next id. */
  get nextSeq(): number {
    return this.requireMeta().nextSeq
  }

  /**
   * Read `meta.json` and `active.jsonl`. Make the session dir and pin
   * `idsPerFile` when the session has no meta yet. When `meta.json` is
   * missing or broken but records exist, `nextSeq` goes past the largest
   * id on disk, so an id is never used again.
   */
  open(): this {
    const meta = this.readMeta()
    const records = parseRecords(this.fs.readText(this.paths.active) ?? "")
    for (const r of records) this.active.set(r.id, r)
    if (meta) {
      this.meta = meta
    } else {
      const maxSeq = this.maxSeqOnDisk()
      this.meta = { v: 1, nextSeq: maxSeq + 1, idsPerFile: this.wantIdsPerFile }
      this.metaDirty = true
    }
    this.flush()
    return this
  }

  /** Mint a new job id. It is never reused, also after archive or a failed write. */
  mint(): JobId {
    const meta = this.requireMeta()
    const id = idOfSeq(meta.nextSeq)
    this.meta = { ...meta, nextSeq: meta.nextSeq + 1 }
    this.metaDirty = true
    this.flush()
    return id
  }

  /** Insert or replace a record in the active set. Returns true when it is on disk. */
  put(record: JobRecord): boolean {
    this.active.set(record.id, record)
    this.activeDirty = true
    this.flush()
    return !this.activeDirty
  }

  /** The active records in numeric id order (`j9` before `j10`). */
  listActive(): JobRecord[] {
    return [...this.active.values()].sort((a, b) => compareJobIds(a.id, b.id))
  }

  /**
   * Find a record: the active set first, then the one archive file of the
   * id. The last line of the id wins in the archive.
   */
  get(id: string): JobRecord | undefined {
    const hot = this.active.get(id)
    if (hot) return hot
    const seq = seqOf(id)
    if (seq === undefined) return undefined
    const file = this.paths.archiveFile(archiveIndexOf(seq, this.idsPerFile))
    let found: JobRecord | undefined
    for (const r of parseRecords(this.fs.readText(file) ?? "")) if (r.id === id) found = r
    return found
  }

  /**
   * Move a terminal job from the active set to the archive. Call it on any
   * `post()` answer (`accepted`, `duplicate` or `orphan`). The archive line
   * is written before the active line goes, so a crash between the two
   * keeps the record in both places, never in none.
   *
   * @returns false when the record is not active or not terminal.
   */
  archive(id: string): boolean {
    const r = this.active.get(id)
    if (!r || !isTerminal(r.state)) return false
    if (!this.archiveBacklog.includes(r)) this.archiveBacklog.push(r)
    this.flush()
    return true
  }

  /**
   * Write `<id>.result.json` once. A second call for the same id does not
   * change the file. Returns the path, or `undefined` when the write failed.
   */
  writeResult(result: JobResultFile): string | undefined {
    const path = this.paths.result(result.id)
    try {
      this.fs.mkdir(this.paths.dir)
      this.fs.writeNew(path, `${JSON.stringify(result)}\n`)
      return path
    } catch {
      return undefined
    }
  }

  /** Read `<id>.result.json`, or `undefined` when it is absent or broken. */
  readResult(id: string): JobResultFile | undefined {
    const text = this.fs.readText(this.paths.result(id))
    if (text === undefined) return undefined
    try {
      return JSON.parse(text) as JobResultFile
    } catch {
      return undefined
    }
  }

  /**
   * Delete the log files of jobs that core reports as delivered, for
   * `/jobs prune`. Never deletes a `result.json`, never touches an undelivered id,
   * and never touches an active job.
   *
   * @returns The ids whose logs were deleted.
   */
  pruneLogs(ids: readonly string[], isDelivered: (id: string) => boolean): string[] {
    const done: string[] = []
    for (const id of ids) {
      if (this.active.has(id) || !isDelivered(id)) continue
      const log = this.paths.log(id)
      for (const p of [log, `${log}.1`, `${log}.2`, this.paths.status(id)]) {
        try {
          this.fs.remove(p)
        } catch {
          // A file that cannot go stays. Prune is best effort.
        }
      }
      done.push(id)
    }
    return done
  }

  /** Delete the whole `<sid>.jobs/` dir. Only for a deleted session. */
  removeSessionDir(): void {
    this.fs.remove(this.paths.dir)
    this.active.clear()
  }

  /**
   * Write every change that is only in memory. Call it at each heartbeat.
   * Never throws. Returns true when nothing is left in memory only.
   */
  flush(): boolean {
    try {
      this.fs.mkdir(this.paths.archiveDir)
    } catch {
      return false
    }
    if (this.metaDirty && this.meta) {
      try {
        this.fs.writeAtomic(this.paths.meta, `${JSON.stringify(this.meta)}\n`)
        this.metaDirty = false
      } catch {
        // Kept in memory. The next flush writes it.
      }
    }
    while (this.archiveBacklog.length > 0) {
      const r = this.archiveBacklog[0]
      if (!r) break
      const seq = seqOf(r.id) ?? 0
      try {
        this.fs.append(
          this.paths.archiveFile(archiveIndexOf(seq, this.idsPerFile)),
          `${JSON.stringify(r)}\n`,
        )
        this.archiveBacklog.shift()
        // The record leaves active.jsonl only after its archive line exists.
        if (this.active.get(r.id) === r) this.active.delete(r.id)
        this.activeDirty = true
      } catch {
        break
      }
    }
    if (this.activeDirty) {
      try {
        this.fs.writeAtomic(this.paths.active, serializeRecords(this.listActive()))
        this.activeDirty = false
      } catch {
        // Kept in memory. The next flush writes it.
      }
    }
    return !this.dirty
  }

  private requireMeta(): JobsMeta {
    if (!this.meta) throw new Error("JobStore.open() was not called")
    return this.meta
  }

  private readMeta(): JobsMeta | undefined {
    const text = this.fs.readText(this.paths.meta)
    if (text === undefined) return undefined
    try {
      const m = JSON.parse(text) as Partial<JobsMeta>
      if (
        typeof m.nextSeq === "number" &&
        Number.isSafeInteger(m.nextSeq) &&
        m.nextSeq >= 1 &&
        typeof m.idsPerFile === "number" &&
        Number.isSafeInteger(m.idsPerFile) &&
        m.idsPerFile >= 1
      ) {
        const maxSeq = this.maxSeqOnDisk()
        return { v: 1, nextSeq: Math.max(m.nextSeq, maxSeq + 1), idsPerFile: m.idsPerFile }
      }
    } catch {
      // A broken meta.json: rebuild it from the records.
    }
    return undefined
  }

  /** The largest sequence in active.jsonl, the archive and the result files. */
  private maxSeqOnDisk(): number {
    let max = 0
    const see = (id: string): void => {
      const s = seqOf(id)
      if (s !== undefined && s > max) max = s
    }
    for (const id of this.active.keys()) see(id)
    for (const r of parseRecords(this.fs.readText(this.paths.active) ?? "")) see(r.id)
    const files = this.fs.list(this.paths.archiveDir).filter((f) => /^\d+\.jsonl$/.test(f))
    files.sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))
    const last = files.at(-1)
    if (last) {
      for (const r of parseRecords(this.fs.readText(`${this.paths.archiveDir}/${last}`) ?? "")) {
        see(r.id)
      }
    }
    for (const f of this.fs.list(this.paths.dir)) {
      const m = /^(j\d+)\./.exec(f)
      if (m?.[1]) see(m[1])
    }
    return max
  }
}

/** True when `<sid>.jobs/` exists. */
export function sessionJobsDirExists(paths: JobPaths): boolean {
  return existsSync(paths.dir)
}
