import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

import { type Bullet, maxPersistentId } from "./parse.ts"

/** Serialize the read and write so concurrent sessions cannot issue the same ID. */
export function withMemoryLock<T>(path: string, change: () => T): T {
  mkdirSync(dirname(path), { recursive: true })
  const lock = `${path}.lock`
  const deadline = Date.now() + 1000
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx" })
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      if (Date.now() >= deadline) {
        throw new Error(`Memory file busy. Check ${lock} and retry.`, { cause: error })
      }
      Bun.sleepSync(10)
    }
  }
  try {
    return change()
  } finally {
    unlinkSync(lock)
  }
}

/** Reserve IDs under the memory lock. Keep the high mark even after removal. */
export function reserveIds(path: string, bullets: readonly Bullet[], count: number): number {
  const counter = `${path}.seq`
  const saved = existsSync(counter) ? readFileSync(counter, "utf8").trim() : "0"
  if (!/^\d+$/.test(saved)) throw new Error(`Invalid memory counter: ${counter}`)
  const last = Math.max(Number(saved), maxPersistentId(bullets))
  if (!Number.isSafeInteger(last + count)) throw new Error("Memory ID limit reached")
  writeFileSync(`${counter}.new`, String(last + count))
  renameSync(`${counter}.new`, counter)
  return last + 1
}
