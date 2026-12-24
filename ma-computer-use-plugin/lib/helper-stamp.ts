/**
 * The stamp of a helper binary: `<binary>.stamp.json`, written by `cud build`.
 *
 * It tells which code the binary has, and the client can read it with no start
 * of the binary. An older binary starts the daemon for each argument that it
 * does not know, so it cannot be asked for its version. The client stops a
 * helper that answers only when the stamp proves that the binary on the disk is
 * good. A stamp that is missing, bad, or of other bytes proves nothing.
 *
 * @module lib/helper-stamp
 */

import { createHash } from "node:crypto"
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** The two versions that the helper gives in its ping. */
export interface HelperVersions {
  protocol: number
  helperVersion: number
}

/** The content of a stamp file. */
export interface HelperStamp extends HelperVersions {
  format: 1
  /** The hash of the binary that passed the self-test. */
  binarySha256: string
  /** {@link hashSources} of the sources that made the binary. */
  sourcesSha256: string
}

/** The stamp file of the helper binary `bin`. */
export function stampPath(bin: string): string {
  return `${bin}.stamp.json`
}

/** The SHA-256 of the file at `path`, in hex. */
export function hashFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

/** The names of the `.swift` files in `dir`, sorted. */
export function swiftFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".swift"))
    .sort()
}

/**
 * The hash of the helper sources: the compiler flags, and the name, the length
 * and the bytes of each `.swift` file. A checkout changes the file times, but
 * not this hash.
 *
 * @param dir - The `native/Sources` folder.
 * @param flags - The `swiftc` flags, with no paths.
 */
export function hashSources(dir: string, flags: readonly string[]): string {
  const hash = createHash("sha256").update(`${JSON.stringify(flags)}\n`)
  for (const name of swiftFiles(dir)) {
    const bytes = readFileSync(join(dir, name))
    hash.update(`${JSON.stringify([name, bytes.length])}\n`).update(bytes)
  }
  return hash.digest("hex")
}

/**
 * The versions in `Router.swift`, or undefined when one is missing.
 *
 * @param dir - The `native/Sources` folder.
 */
export function sourceVersions(dir: string): HelperVersions | undefined {
  const router = readFileSync(join(dir, "Router.swift"), "utf8")
  const read = (name: string): number =>
    Number(new RegExp(`static let ${name} = (\\d+)`).exec(router)?.[1])
  const protocol = read("protocolVersion")
  const helperVersion = read("helperVersion")
  return Number.isInteger(protocol) && Number.isInteger(helperVersion)
    ? { protocol, helperVersion }
    : undefined
}

/** Read the stamp of `bin`. Undefined when it is missing or a field is bad. */
export function readStamp(bin: string): HelperStamp | undefined {
  let v: Partial<Record<keyof HelperStamp, unknown>> | null
  try {
    v = JSON.parse(readFileSync(stampPath(bin), "utf8")) as typeof v
  } catch {
    return undefined
  }
  if (v === null || typeof v !== "object" || v.format !== 1) return undefined
  const { binarySha256, sourcesSha256, protocol, helperVersion } = v
  if (typeof binarySha256 !== "string" || typeof sourcesSha256 !== "string") return undefined
  if (!Number.isInteger(protocol) || !Number.isInteger(helperVersion)) return undefined
  return {
    format: 1,
    binarySha256,
    sourcesSha256,
    protocol: protocol as number,
    helperVersion: helperVersion as number,
  }
}

/** Write the stamp of `bin` with a rename, so a reader never sees a part of it. */
export function writeStamp(bin: string, stamp: HelperStamp): void {
  const tmp = `${stampPath(bin)}.tmp.${process.pid}`
  try {
    writeFileSync(tmp, `${JSON.stringify(stamp)}\n`)
    renameSync(tmp, stampPath(bin))
  } finally {
    rmSync(tmp, { force: true })
  }
}

/**
 * The stamp of `bin` when it proves that the file is good: the hash is the hash
 * of the bytes on the disk now, and no version is lower than `need`. Else
 * undefined. It never throws and never starts the binary.
 */
export function goodStamp(bin: string, need: HelperVersions): HelperStamp | undefined {
  const stamp = readStamp(bin)
  if (stamp === undefined) return undefined
  if (stamp.protocol < need.protocol || stamp.helperVersion < need.helperVersion) return undefined
  try {
    return hashFile(bin) === stamp.binarySha256 ? stamp : undefined
  } catch {
    return undefined
  }
}
