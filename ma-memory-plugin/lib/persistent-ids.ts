import { mkdirSync } from "node:fs"
import { dirname } from "node:path"

import { Database } from "bun:sqlite"

import { type Bullet, maxPersistentId } from "./parse.ts"

/** Return the next ID for each new entry in this locked file. */
export type AllocateId = (bullets: readonly Bullet[]) => string

/**
 * SQLite releases the write lock even if the process exits inside change().
 * Keep only the high mark here. The Markdown file remains the source of truth
 * if a writer exits after saving a row but before committing the counter.
 */
export function withMemoryLock<T>(path: string, change: (allocate: AllocateId) => T): T {
  mkdirSync(dirname(path), { recursive: true })
  const db = new Database(`${path}.seq.sqlite`)
  try {
    db.run("PRAGMA busy_timeout = 1000")
    return db
      .transaction(() => {
        let last: number | undefined
        const result = change((bullets) => {
          if (last === undefined) {
            db.run("CREATE TABLE IF NOT EXISTS sequence (id INTEGER NOT NULL)")
            const row = db.query<{ id: number }, []>("SELECT id FROM sequence").get()
            last = Math.max(row?.id ?? 0, maxPersistentId(bullets))
          }
          last++
          if (!Number.isSafeInteger(last)) throw new Error("Memory ID limit reached")
          return `M${last}`
        })
        if (last !== undefined) {
          db.run("INSERT OR REPLACE INTO sequence (rowid, id) VALUES (1, ?)", [last])
        }
        return result
      })
      .immediate()
  } finally {
    db.close()
  }
}
