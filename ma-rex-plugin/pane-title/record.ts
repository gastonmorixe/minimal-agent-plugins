/**
 * The record file: the name before our first change, the names that we wrote,
 * and the process that owns the pane name.
 *
 * It lets a later process restore the name after a crash, and it stops a
 * second agent in the same pane. Rex never uses a block id again, so a record
 * cannot match a different pane.
 *
 * @module rex/pane-title/record
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { pidAlive, readProcessStartTimeMs } from "@minimal-agent/core/plugin-api/utils/daemon-lease"

/** `ps` gives the start time in full seconds. */
const START_TOLERANCE_MS = 2000

/** The names of one pane. */
export interface PaneNames {
  /** The name before our first change. */
  readonly before: string
  /** The names that we wrote, or that we possibly wrote. */
  readonly written: readonly string[]
}

/** A process. `start` is `null` when the system did not give it. */
export interface RecordOwner {
  readonly pid: number
  readonly start: number | null
}

/** What the record file says now. */
export type DiskRecord =
  | { readonly kind: "none" }
  | { readonly kind: "bad" }
  | { readonly kind: "found"; readonly names: PaneNames; readonly owner: RecordOwner }

/** Process data, replaceable in tests. */
export interface ProcessProbe {
  readonly pid: number
  alive(pid: number): boolean
  startTime(pid: number): number | null
}

const SYSTEM_PROBE: ProcessProbe = {
  pid: process.pid,
  alive: pidAlive,
  startTime: readProcessStartTimeMs,
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function parseRecord(text: string): DiskRecord {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return { kind: "bad" }
  }
  if (!isObject(data) || data.v !== 1 || !isObject(data.owner)) return { kind: "bad" }
  const { before, written } = data
  const { pid, start } = data.owner
  const validOwner =
    typeof pid === "number" && Number.isInteger(pid) && (start === null || Number.isFinite(start))
  const validNames =
    typeof before === "string" &&
    Array.isArray(written) &&
    written.every((name) => typeof name === "string")
  if (!validOwner || !validNames) return { kind: "bad" }
  return {
    kind: "found",
    names: { before, written },
    owner: { pid, start: start as number | null },
  }
}

/** The record file of one block. No method throws. */
export class RecordStore {
  /** The path of the file. */
  readonly path: string

  /** `block` must be a checked block id: its last part becomes the file name. */
  constructor(
    agentHome: string,
    block: string,
    private readonly probe: ProcessProbe = SYSTEM_PROBE,
  ) {
    this.path = join(agentHome, "rex-plugin", `${block.slice("block:".length)}.json`)
  }

  /** Read the file. */
  read(): DiskRecord {
    try {
      return parseRecord(readFileSync(this.path, "utf8"))
    } catch (error) {
      return { kind: (error as NodeJS.ErrnoException).code === "ENOENT" ? "none" : "bad" }
    }
  }

  /** True if this process is the owner. */
  isSelf(owner: RecordOwner): boolean {
    return owner.pid === this.probe.pid && this.sameStart(owner)
  }

  /** True if the owner runs now. A live pid with no readable start time counts as alive. */
  isAlive(owner: RecordOwner): boolean {
    return this.probe.alive(owner.pid) && this.sameStart(owner)
  }

  /** Make the file. It fails with `exists` if another process was faster. */
  create(names: PaneNames): "ok" | "exists" | "failed" {
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
      writeFileSync(this.path, this.encode(names), { flag: "wx", mode: 0o600 })
      return "ok"
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EEXIST" ? "exists" : "failed"
    }
  }

  /** Replace the file in one step, with this process as the owner. */
  replace(names: PaneNames): boolean {
    const temporary = `${this.path}.${this.probe.pid}.tmp`
    try {
      writeFileSync(temporary, this.encode(names), { mode: 0o600 })
      renameSync(temporary, this.path)
      return true
    } catch {
      this.delete(temporary)
      return false
    }
  }

  /** Remove the file. */
  remove(): void {
    this.delete(this.path)
  }

  private delete(path: string): void {
    try {
      rmSync(path, { force: true })
    } catch {
      // A record that stays is not a problem: its owner is then a dead process.
    }
  }

  private encode(names: PaneNames): string {
    const { pid } = this.probe
    const owner: RecordOwner = { pid, start: this.probe.startTime(pid) }
    return `${JSON.stringify({ v: 1, before: names.before, written: names.written, owner })}\n`
  }

  private sameStart(owner: RecordOwner): boolean {
    if (owner.start === null) return true
    const start = this.probe.startTime(owner.pid)
    return start === null || Math.abs(start - owner.start) <= START_TOLERANCE_MS
  }
}
