/**
 * The job log writer (PROPOSAL 6.5 and 8.1).
 *
 * - Open-append-close. The writer holds no fd between batches, so many
 *   running jobs do not use many fds. Writes go out in batches: when the
 *   batch is large, at each {@link LogWriter.flush}, and on a short timer.
 * - Rotation. At `maxDiskBytes` the writer keeps the first `headBytes` in
 *   `<id>.log` and a rolling tail in two segments, `<id>.log.1` and
 *   `<id>.log.2`. When `.log.2` is full, the old `.log.1` goes, `.log.2`
 *   becomes `.log.1` with a `... N bytes clipped ...` line at its start, and a new
 *   `.log.2` starts. So `cat <id>.log <id>.log.1 <id>.log.2` gives the head,
 *   the marker and the tail. Disk use stays at about `maxDiskBytes` plus one
 *   batch. With `onCap: "kill"` the writer stops at the cap and calls
 *   `onCap` once.
 * - A free disk floor. Under `minFreeDiskBytes` the writer stops writing,
 *   keeps the in-memory tail, gives one notice, and writes again (after a
 *   marker) when space returns.
 * - A failed write (EMFILE, ENFILE, ENOSPC) keeps the bytes in memory, at
 *   most the ring size, and tries again at the next flush.
 *
 * The writer also keeps the last {@link DEFAULT_RING_BYTES} of output in
 * memory ({@link LogWriter.recent}), for a handle or for a log that cannot
 * open.
 *
 * @module lib/log
 */

import { appendFileSync, readFileSync, renameSync, rmSync, statfsSync, statSync } from "node:fs"
import { dirname } from "node:path"

import { DEFAULT_LOG_HEAD_BYTES, DEFAULT_LOG_MAX_DISK_BYTES, type LogLimits } from "./limits.ts"
import { ByteRing } from "./ring.ts"

/** The in-memory tail of a log: 64 KiB. */
export const DEFAULT_RING_BYTES = 64 * 1024
/** A batch at this size goes to disk at once. */
export const BATCH_BYTES = 64 * 1024
/** The longest time that a batch waits in memory. */
export const BATCH_MS = 250
/** How long a free-disk answer stays valid. */
export const DISK_CHECK_MS = 5_000

/** The file operations of the writer. A test can make one of them fail. */
export interface LogFs {
  /** Open, append and close. */
  append(path: string, data: Uint8Array): void
  /** The byte size of a file, or 0 when it is absent. */
  size(path: string): number
  read(path: string): Uint8Array | undefined
  rename(from: string, to: string): void
  remove(path: string): void
  /** Free bytes for this process under `dir`, or `undefined` when unknown. */
  freeBytes(dir: string): number | undefined
}

/** The real {@link LogFs}. */
export const realLogFs: LogFs = {
  append(path, data) {
    appendFileSync(path, data)
  },
  size(path) {
    try {
      return statSync(path).size
    } catch {
      return 0
    }
  },
  read(path) {
    try {
      return readFileSync(path)
    } catch {
      return undefined
    }
  },
  rename(from, to) {
    renameSync(from, to)
  },
  remove(path) {
    rmSync(path, { force: true })
  },
  freeBytes(dir) {
    try {
      const s = statfsSync(dir)
      return s.bavail * s.bsize
    } catch {
      return undefined
    }
  },
}

/** A notice of the writer, for the user or the diagnostics log. */
export type LogNotice =
  | { readonly kind: "disk-low"; readonly freeBytes: number; readonly floorBytes: number }
  | { readonly kind: "disk-ok"; readonly freeBytes: number }
  | { readonly kind: "write-failed"; readonly error: string }
  | { readonly kind: "cap"; readonly maxDiskBytes: number }

/** Options of {@link LogWriter}. */
export interface LogWriterOptions {
  /** The head file, `<id>.log`. The tail segments are `<path>.1` and `<path>.2`. */
  readonly path: string
  readonly limits?: Partial<LogLimits>
  readonly fs?: LogFs
  /** Epoch ms clock. */
  readonly now?: () => number
  /** Called once per state change (disk low, disk ok, write failed, cap). */
  readonly onNotice?: (n: LogNotice) => void
  /** Called once when `onCap` is `kill` and the log reaches the cap. */
  readonly onCap?: () => void
  /** Size of the in-memory tail. */
  readonly ringBytes?: number
  /** Flush on a timer. Default true. Tests turn it off. */
  readonly timer?: boolean
}

const encoder = new TextEncoder()

/**
 * The clip marker line of a log file: `... N bytes clipped ...` with an
 * optional reason. It is a data line of the log, not a model notice. A tool
 * that shows a log to the model (JobOutput) finds it with
 * {@link parseClipMarker} and renders the gap through the sideband codec.
 */
export function clipMarker(bytes: number, why?: string): string {
  return `\n... ${bytes} bytes clipped${why ? ` (${why})` : ""} ...\n`
}

/** The clipped byte count and reason of a marker line, or `undefined`. Pure. */
export function parseClipMarker(line: string): { bytes: number; why?: string } | undefined {
  const m = /^\.\.\. (\d+) bytes clipped(?: \(([^)]*)\))? \.\.\.$/.exec(line.trim())
  if (!m) return undefined
  return m[2] ? { bytes: Number(m[1]), why: m[2] } : { bytes: Number(m[1]) }
}

/** The writer of one job log. */
export class LogWriter {
  /** The head file path. */
  readonly path: string
  private readonly fs: LogFs
  private readonly now: () => number
  private readonly maxDiskBytes: number
  private readonly headBytes: number
  private readonly segBytes: number
  private readonly onCapMode: "rotate" | "kill"
  private readonly floor: number
  private readonly onNotice?: (n: LogNotice) => void
  private readonly onCap?: () => void
  private readonly ring: ByteRing
  private readonly useTimer: boolean
  private pending: Uint8Array[] = []
  private pendingBytes = 0
  private headWritten: number
  private seg2Written: number
  private seg1Exists: boolean
  private clipped = 0
  /** Bytes lost while the disk was low or writes failed, not yet marked. */
  private gapBytes = 0
  private gapWhy = ""
  private diskLow = false
  private diskCheckedAt = Number.NEGATIVE_INFINITY
  private writeFailed = false
  private capped = false
  private closed = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private totalBytes = 0

  /**
   * Make a writer. An existing log (a runner restart) is continued.
   *
   * @param opts - Options.
   */
  constructor(opts: LogWriterOptions) {
    this.path = opts.path
    this.fs = opts.fs ?? realLogFs
    this.now = opts.now ?? Date.now
    const l = opts.limits ?? {}
    this.maxDiskBytes = l.maxDiskBytes ?? DEFAULT_LOG_MAX_DISK_BYTES
    this.headBytes = Math.min(
      l.headBytes ?? DEFAULT_LOG_HEAD_BYTES,
      Math.floor(this.maxDiskBytes / 2),
    )
    this.segBytes = Math.max(1, Math.floor((this.maxDiskBytes - this.headBytes) / 2))
    this.onCapMode = l.onCap ?? "rotate"
    this.floor = l.minFreeDiskBytes ?? 0
    this.onNotice = opts.onNotice
    this.onCap = opts.onCap
    this.ring = new ByteRing(opts.ringBytes ?? DEFAULT_RING_BYTES)
    this.useTimer = opts.timer ?? true
    this.headWritten = this.fs.size(this.path)
    this.seg2Written = this.fs.size(`${this.path}.2`)
    this.seg1Exists = this.fs.size(`${this.path}.1`) > 0
  }

  /** Bytes given to {@link LogWriter.write} in total. */
  get bytesIn(): number {
    return this.totalBytes
  }

  /** Bytes that rotation dropped from the middle of the log. */
  get clippedBytes(): number {
    return this.clipped
  }

  /** True while the free disk is under the floor. */
  get paused(): boolean {
    return this.diskLow
  }

  /** The log files on disk, in read order. */
  files(): string[] {
    return logFilesOf(this.path, this.fs)
  }

  /** The last bytes of output, from memory. `wrapped` is true when older bytes are gone. */
  recent(): { bytes: Uint8Array; wrapped: boolean } {
    return { bytes: this.ring.snapshot(), wrapped: this.ring.wrapped }
  }

  /** Add output. A string is UTF-8. */
  write(data: Uint8Array | string): void {
    if (this.closed) return
    const bytes = typeof data === "string" ? encoder.encode(data) : data
    if (bytes.byteLength === 0) return
    this.totalBytes += bytes.byteLength
    this.ring.push(bytes)
    if (this.capped) return
    this.pending.push(bytes)
    this.pendingBytes += bytes.byteLength
    if (this.pendingBytes >= BATCH_BYTES) this.flush()
    else this.armTimer()
  }

  /** Write the batch to disk now. Never throws. */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.pendingBytes === 0 && this.gapBytes === 0) return
    if (this.checkDiskLow()) {
      this.dropPending("low disk space")
      return
    }
    const batch = concat(this.pending, this.pendingBytes)
    try {
      if (this.gapBytes > 0) {
        this.writeBytes(encoder.encode(clipMarker(this.gapBytes, this.gapWhy)))
        this.gapBytes = 0
        this.gapWhy = ""
      }
      this.writeBytes(batch)
      this.pending = []
      this.pendingBytes = 0
      this.writeFailed = false
    } catch (e) {
      this.pending = [batch]
      this.keepPendingAfterFailure()
      if (!this.writeFailed) {
        this.writeFailed = true
        this.onNotice?.({ kind: "write-failed", error: errText(e) })
      }
    }
  }

  /** Flush and stop. Later writes go only to the in-memory tail. */
  close(): void {
    this.flush()
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  private armTimer(): void {
    if (!this.useTimer || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.flush()
    }, BATCH_MS)
    this.timer.unref?.()
  }

  /** True when the disk is under the floor. Gives one notice per change. */
  private checkDiskLow(): boolean {
    if (this.floor <= 0) return false
    const t = this.now()
    if (t - this.diskCheckedAt < DISK_CHECK_MS) return this.diskLow
    this.diskCheckedAt = t
    const free = this.fs.freeBytes(dirname(this.path))
    if (free === undefined) return this.diskLow
    const low = free < this.floor
    if (low !== this.diskLow) {
      this.diskLow = low
      this.onNotice?.(
        low
          ? { kind: "disk-low", freeBytes: free, floorBytes: this.floor }
          : { kind: "disk-ok", freeBytes: free },
      )
    }
    return low
  }

  private dropPending(why: string): void {
    this.gapBytes += this.pendingBytes
    this.gapWhy = why
    this.pending = []
    this.pendingBytes = 0
  }

  /** After a failed write keep at most the ring size, count the rest as a gap. */
  private keepPendingAfterFailure(): void {
    const keep = this.ring.capacity
    const batch = this.pending[0]
    if (!batch || batch.byteLength <= keep) return
    const drop = batch.byteLength - keep
    this.pending = [batch.subarray(drop)]
    this.pendingBytes = keep
    this.gapBytes += drop
    this.gapWhy = "log write failed"
  }

  /** Route bytes to the head, then the tail segments. Throws on a write error. */
  private writeBytes(bytes: Uint8Array): void {
    let rest = bytes
    if (this.headWritten < this.headBytes) {
      const n = Math.min(rest.byteLength, this.headBytes - this.headWritten)
      this.fs.append(this.path, rest.subarray(0, n))
      this.headWritten += n
      rest = rest.subarray(n)
    }
    while (rest.byteLength > 0) {
      if (this.capped) return
      const room = this.segBytes - this.seg2Written
      if (room <= 0) {
        if (this.onCapMode === "kill") {
          this.capped = true
          this.onNotice?.({ kind: "cap", maxDiskBytes: this.maxDiskBytes })
          this.onCap?.()
          return
        }
        this.rotate()
        continue
      }
      const n = Math.min(rest.byteLength, room)
      this.fs.append(`${this.path}.2`, rest.subarray(0, n))
      this.seg2Written += n
      rest = rest.subarray(n)
    }
  }

  /** Drop `.log.1`, move `.log.2` to `.log.1` behind a marker, start a new `.log.2`. */
  private rotate(): void {
    const seg1 = `${this.path}.1`
    const seg2 = `${this.path}.2`
    if (this.seg1Exists) {
      const old = this.fs.read(seg1)
      this.clipped += old ? old.byteLength - markerLength(old) : 0
    }
    const marker = encoder.encode(clipMarker(this.clipped).replace(/^\n/, ""))
    const tmp = `${seg1}.tmp`
    this.fs.remove(tmp)
    this.fs.append(tmp, marker)
    const body = this.fs.read(seg2)
    if (body) this.fs.append(tmp, body)
    this.fs.rename(tmp, seg1)
    this.fs.remove(seg2)
    this.seg1Exists = true
    this.seg2Written = 0
  }
}

/** The byte length of a leading clip marker line, or 0. */
function markerLength(b: Uint8Array): number {
  const nl = b.indexOf(0x0a)
  if (nl < 0 || nl > 120) return 0
  return parseClipMarker(new TextDecoder().decode(b.subarray(0, nl))) ? nl + 1 : 0
}

/** The log files of a head path that exist, in read order. */
export function logFilesOf(path: string, fs: LogFs = realLogFs): string[] {
  return [path, `${path}.1`, `${path}.2`].filter((p) => fs.size(p) > 0 || p === path)
}

/**
 * Read a whole job log: the head, the marker and the tail. Returns
 * `undefined` when the head file does not exist.
 */
export function readJobLog(path: string, fs: LogFs = realLogFs): string | undefined {
  const head = fs.read(path)
  if (head === undefined) return undefined
  const parts: Uint8Array[] = [head]
  for (const p of [`${path}.1`, `${path}.2`]) {
    const b = fs.read(p)
    if (b && b.byteLength > 0) parts.push(b)
  }
  const total = parts.reduce((n, p) => n + p.byteLength, 0)
  return new TextDecoder().decode(concat(parts, total))
}

function concat(parts: readonly Uint8Array[], total: number): Uint8Array {
  if (parts.length === 1 && parts[0]) return parts[0]
  const out = new Uint8Array(total)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.byteLength
  }
  return out
}

function errText(e: unknown): string {
  const code = (e as NodeJS.ErrnoException)?.code
  const msg = e instanceof Error ? e.message : String(e)
  return code && !msg.includes(code) ? `${code}: ${msg}` : msg
}
