/**
 * The resource limits that `ma-jobs` enforces (PROPOSAL 6.3 and 6.4).
 *
 * Every value here is a byte budget or a resource guard. No limit counts
 * jobs, and no limit caps the life of a job (E1, E2). `jobTimeoutMs` has a
 * default to reap a wedged call, but no ceiling, and `"infinite"` is always
 * accepted.
 *
 * Pure. The config loader (later phase) reads `plugins["ma-jobs"]` and calls
 * {@link resolveLimits}.
 *
 * @module lib/limits
 */

/** The default job timeout after a promote: 10 minutes. */
export const DEFAULT_JOB_TIMEOUT_MS = 600_000
/** The floor of a finite job timeout. */
export const JOB_TIMEOUT_FLOOR_MS = 1_000

/** The default count of ids per archive file. */
export const DEFAULT_IDS_PER_FILE = 1_000
/** The floor of ids per archive file. */
export const IDS_PER_FILE_FLOOR = 100

/** The default size of a job log on disk before rotation: 64 MiB. */
export const DEFAULT_LOG_MAX_DISK_BYTES = 64 * 1024 * 1024
/** The floor of `log.maxDiskBytes`: 1 MiB. */
export const LOG_MAX_DISK_BYTES_FLOOR = 1024 * 1024
/** The default log head that rotation keeps: 1 MiB. */
export const DEFAULT_LOG_HEAD_BYTES = 1024 * 1024
/** The floor of `log.headBytes`: 64 KiB. */
export const LOG_HEAD_BYTES_FLOOR = 64 * 1024
/** The default free disk floor: 2 GiB. `0` turns the check off. */
export const DEFAULT_MIN_FREE_DISK_BYTES = 2 * 1024 * 1024 * 1024

/** The first spawn retry delay of a queued job. */
export const SPAWN_RETRY_MIN_MS = 1_000
/** The longest spawn retry delay of a queued job. */
export const SPAWN_RETRY_MAX_MS = 60_000

/** The time from SIGTERM to SIGKILL. */
export const KILL_GRACE_MS = 2_000

/** What the log writer does at `maxDiskBytes`. */
export type LogOnCap = "rotate" | "kill"

/** The resolved log limits of one job. */
export interface LogLimits {
  /** Disk bytes of one job log before rotation. */
  readonly maxDiskBytes: number
  /** The head that rotation keeps. At most half of `maxDiskBytes`. */
  readonly headBytes: number
  /** `rotate` keeps the job running. `kill` stops it with `output_cap`. */
  readonly onCap: LogOnCap
  /** Free disk bytes under which the writer stops writing log middles. `0` = off. */
  readonly minFreeDiskBytes: number
}

/** The resolved limits of the job service. */
export interface JobLimits {
  /** Default job timeout in ms. `null` = no timeout. */
  readonly defaultTimeoutMs: number | null
  /** Ids per archive file, for a new session. A session pins it in `meta.json`. */
  readonly idsPerFile: number
  readonly log: LogLimits
}

/** The raw, partial limits from config or tests. */
export interface JobLimitsInput {
  readonly defaultTimeoutMs?: number | "infinite" | null
  readonly idsPerFile?: number
  readonly log?: Partial<LogLimits>
}

function finite(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n)
}

/**
 * Resolve a job timeout. `"infinite"` and `null` give `null`. A finite value
 * goes up to the floor. There is no ceiling.
 */
export function resolveJobTimeout(
  raw: number | "infinite" | null | undefined,
  fallback: number | null = DEFAULT_JOB_TIMEOUT_MS,
): number | null {
  if (raw === "infinite" || raw === null) return null
  if (!finite(raw) || raw <= 0) return fallback
  return Math.max(JOB_TIMEOUT_FLOOR_MS, Math.round(raw))
}

/** Resolve raw limits into {@link JobLimits} with the floors of PROPOSAL 6.4. */
export function resolveLimits(input: JobLimitsInput = {}): JobLimits {
  const log = input.log ?? {}
  const maxDiskBytes = finite(log.maxDiskBytes)
    ? Math.max(LOG_MAX_DISK_BYTES_FLOOR, Math.floor(log.maxDiskBytes))
    : DEFAULT_LOG_MAX_DISK_BYTES
  const rawHead = finite(log.headBytes) ? Math.floor(log.headBytes) : DEFAULT_LOG_HEAD_BYTES
  const headBytes = Math.min(Math.floor(maxDiskBytes / 2), Math.max(LOG_HEAD_BYTES_FLOOR, rawHead))
  const minFreeDiskBytes = finite(log.minFreeDiskBytes)
    ? Math.max(0, Math.floor(log.minFreeDiskBytes))
    : DEFAULT_MIN_FREE_DISK_BYTES
  return {
    defaultTimeoutMs: resolveJobTimeout(input.defaultTimeoutMs),
    idsPerFile: finite(input.idsPerFile)
      ? Math.max(IDS_PER_FILE_FLOOR, Math.floor(input.idsPerFile))
      : DEFAULT_IDS_PER_FILE,
    log: {
      maxDiskBytes,
      headBytes,
      onCap: log.onCap === "kill" ? "kill" : "rotate",
      minFreeDiskBytes,
    },
  }
}

/**
 * The spawn retry delay after `attempts` refused spawns: 1 s, 2 s, 4 s and
 * so on, at most 60 s.
 */
export function spawnRetryDelayMs(attempts: number): number {
  const n = Math.max(0, Math.floor(attempts) - 1)
  return Math.min(SPAWN_RETRY_MAX_MS, SPAWN_RETRY_MIN_MS * 2 ** Math.min(n, 16))
}

/** The default bytes of one `JobOutput` read: 64_000. */
export const DEFAULT_READ_BYTES = 64_000
/** The floor of the `JobOutput` read bytes. */
export const READ_BYTES_FLOOR = 1_024
/** The ceiling of the `JobOutput` read bytes. */
export const READ_BYTES_CEILING = 1_048_576

/** The default byte budget of the `<ma::agent::jobs>` attachment: 2_048. */
export const DEFAULT_ATTACHMENT_BYTES = 2_048
/** The floor of the attachment byte budget. */
export const ATTACHMENT_BYTES_FLOOR = 512
/** The ceiling of the attachment byte budget. */
export const ATTACHMENT_BYTES_CEILING = 16_384

function clampBytes(raw: unknown, fallback: number, floor: number, ceiling: number): number {
  if (!finite(raw)) return fallback
  return Math.min(ceiling, Math.max(floor, Math.floor(raw)))
}

/**
 * Resolve the bytes of one `JobOutput` read (PROPOSAL 6.4). An absent or
 * bad value gives the default. Others go to the floor or the ceiling.
 */
export function resolveReadBytes(raw?: number): number {
  return clampBytes(raw, DEFAULT_READ_BYTES, READ_BYTES_FLOOR, READ_BYTES_CEILING)
}

/**
 * Resolve the byte budget of the jobs attachment (PROPOSAL 6.4). An absent
 * or bad value gives the default. Others go to the floor or the ceiling.
 */
export function resolveAttachmentBytes(raw?: number): number {
  return clampBytes(raw, DEFAULT_ATTACHMENT_BYTES, ATTACHMENT_BYTES_FLOOR, ATTACHMENT_BYTES_CEILING)
}
