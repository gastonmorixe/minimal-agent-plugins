/**
 * Memory summary view: disk-only renderer and header helpers (SPEC 5.1).
 *
 * The fragment (`handlers/load.ts`) never calls an LLM. It reads
 * `memory.md` and `memory.summary.md` and decides staleness by content:
 *
 *   1. Same sha256 of `memory.md`: render the summary body as is.
 *   2. Different hash, but every covered entry keeps the same body hash:
 *      render the summary body plus the "Recent saves" headlines of the
 *      entries that are not covered.
 *   3. A covered entry is removed or edited: return empty text and mark
 *      the scope dirty. The fragment falls back to the `latest` strategy.
 *
 * Generation lives in `lib/summary-job.ts` (background job). This module
 * only reads and renders. Never throws.
 *
 * @module memory/lib/summary-refresh
 */

import { createHash } from "node:crypto"
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { resolveAgentHome } from "@minimal-agent/core/plugin-api/utils/agent-paths"

import type { MemorySummaryParams } from "./memory-config.ts"
import { type Bullet, parseFile } from "./parse.ts"

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Sibling of the memory.md file. Same dir, name `memory.summary.md`.
 * Lets `mtime`, `ls`, and casual inspection group source + view.
 */
export function summaryPathFor(memoryPath: string): string {
  // Replace the trailing "memory.md" with "memory.summary.md": preserves
  // any namespace / project subdir prefix.
  return memoryPath.replace(/memory\.md$/, "memory.summary.md")
}

/** Resolve the `.minimal-agent` data root, honoring `MINIMAL_AGENT_HOME`. */
function agentHome(home?: string): string {
  return home !== undefined ? resolveAgentHome({ HOME: home }) : resolveAgentHome(process.env)
}

/** Global summary path: `~/.minimal-agent/memory.summary.md`. */
export function globalSummaryPath(home?: string): string {
  return join(agentHome(home), "memory.summary.md")
}

/** Project summary path: `~/.minimal-agent/projects/<cwd>/memory.summary.md`. */
export function projectSummaryPath(cwd: string, home?: string): string {
  const rel = cwd.replace(/^\/+/, "")
  return join(agentHome(home), "projects", rel, "memory.summary.md")
}

// ---------------------------------------------------------------------------
// Header v2 (SPEC 5.1 item 2)
// ---------------------------------------------------------------------------

/** Version number of the fenced HTML-comment header. */
export const SUMMARY_HEADER_VERSION = 2

/** Metadata of the v2 summary header. */
export interface SummaryHeaderMeta {
  /** sha256 hex of the `memory.md` bytes the summary was made from. */
  sourceSha256: string
  /** Entry id to body hash8, for every entry the summary covers. */
  entries: Record<string, string>
  /** Strategy slug that wrote the summary. */
  strategy: string
  /** `<provider>/<model>` that wrote the summary. */
  model: string
  /** ISO timestamp of the write. */
  generatedAt: string
}

/** Parsed header: v2 metadata, legacy cutoff, or null. */
export type ParsedSummaryHeader =
  | ({ readonly kind: "v2"; readonly version: number } & SummaryHeaderMeta)
  | { readonly kind: "legacy-cutoff"; readonly cutoff: string }

const V2_HEADER_RE = /^<!--\s*memory-summary\s+v(\d+)\s*\n([\s\S]*?)\n-->\s*(?:\n+|$)/
const LEGACY_CUTOFF_RE = /^<!--\s*regen-cutoff:\s*(\S+)\s*-->\s*(?:\n+|$)/

/** First 8 hex chars of the sha256 of the trimmed bullet body. */
export function entryBodyHash8(body: string): string {
  return createHash("sha256").update(body.trim()).digest("hex").slice(0, 8)
}

/** Serialize the v2 header block, with a trailing blank line. */
export function formatSummaryHeader(meta: SummaryHeaderMeta): string {
  const entries = Object.entries(meta.entries)
    .map(([id, hash]) => `${id}:${hash}`)
    .join(",")
  return [
    `<!-- memory-summary v${SUMMARY_HEADER_VERSION}`,
    `source-sha256: ${meta.sourceSha256}`,
    `entries: ${entries}`,
    `strategy: ${meta.strategy}`,
    `model: ${meta.model}`,
    `generated-at: ${meta.generatedAt}`,
    "-->",
    "",
    "",
  ].join("\n")
}

/** Parse the entries map line. Ids can contain `:`, so split at the last `:`. */
function parseEntriesLine(value: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const item of value.split(",")) {
    const s = item.trim()
    if (s.length === 0) continue
    const i = s.lastIndexOf(":")
    if (i <= 0 || i === s.length - 1) continue
    out[s.slice(0, i).trim()] = s.slice(i + 1).trim()
  }
  return out
}

/**
 * Parse the header of summary content. Returns v2 metadata, a legacy
 * cutoff header, or null when there is no recognizable header.
 */
export function parseSummaryHeader(content: string): ParsedSummaryHeader | null {
  const v2 = V2_HEADER_RE.exec(content)
  if (v2) {
    const fields: Record<string, string> = {}
    for (const line of v2[2].split("\n")) {
      const i = line.indexOf(":")
      if (i <= 0) continue
      fields[line.slice(0, i).trim()] = line.slice(i + 1).trim()
    }
    return {
      kind: "v2",
      version: Number.parseInt(v2[1], 10),
      sourceSha256: fields["source-sha256"] ?? "",
      entries: parseEntriesLine(fields.entries ?? ""),
      strategy: fields.strategy ?? "",
      model: fields.model ?? "",
      generatedAt: fields["generated-at"] ?? "",
    }
  }
  const legacy = LEGACY_CUTOFF_RE.exec(content)
  if (legacy) return { kind: "legacy-cutoff", cutoff: legacy[1] }
  return null
}

/** Strip the v2 header or the legacy cutoff header from summary content. */
export function stripSummaryHeader(content: string): string {
  let out = content
  const v2 = V2_HEADER_RE.exec(out)
  if (v2) {
    out = out.slice(v2[0].length)
  } else {
    const legacy = LEGACY_CUTOFF_RE.exec(out)
    if (legacy) out = out.slice(legacy[0].length)
  }
  return out.replace(/^\n+/, "")
}

// ---------------------------------------------------------------------------
// Headlines
// ---------------------------------------------------------------------------

/**
 * Extract a one-line headline from a bullet body for the "Recent
 * saves" tail. First sentence if reasonable, else word-boundary trim
 * with ellipsis.
 */
export function headlineOf(body: string, maxChars = 100): string {
  const trimmed = body.trim()
  if (trimmed.length === 0) return ""
  if (trimmed.length <= maxChars) return trimmed
  // First sentence boundary: a period (or !/?) followed by space and a capital.
  const m = trimmed.match(/^(.{20,}?[.!?])(?=\s+[A-Z(])/)
  if (m && m[1].length <= maxChars) return m[1]
  // Hard truncate at last space within maxChars.
  const cut = trimmed.slice(0, maxChars)
  const lastSpace = cut.lastIndexOf(" ")
  const base = lastSpace > maxChars / 2 ? cut.slice(0, lastSpace) : cut
  return `${base}…`
}

/** Render the pending bullets as a markdown section, or `""` if empty. */
export function renderPendingSection(pending: readonly Bullet[]): string {
  if (pending.length === 0) return ""
  const lines = pending.map((b) => `- #${b.id} · ${headlineOf(b.body)}`)
  return `### Recent saves (not yet in summary)\n\n${lines.join("\n")}\n`
}

// ---------------------------------------------------------------------------
// Atomic write
// ---------------------------------------------------------------------------

/**
 * Write `content` to `path` atomically: write to a per-pid tmp file in
 * the same directory, then `rename` (which is atomic on POSIX). If the
 * process dies mid-write, the tmp file is orphaned but the existing
 * `path` (if any) stays intact. When the write or the rename throws, the
 * tmp file is removed and the error goes to the caller.
 */
export function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp-${process.pid}`
  try {
    writeFileSync(tmp, content)
    renameSync(tmp, path)
  } catch (e) {
    // Do not leave a partial tmp file behind.
    try {
      unlinkSync(tmp)
    } catch {
      // The tmp file is already gone.
    }
    throw e
  }
}

// ---------------------------------------------------------------------------
// Dirty marker (load fragment -> background summary job)
// ---------------------------------------------------------------------------

/** Scope key of the in-memory dirty marker. */
export interface DirtyScope {
  scope: "global" | "project"
  cwd: string
  sid?: string
}

const dirtyScopes = new Set<string>()

function dirtyKey(s: DirtyScope): string {
  return `${s.scope}\u0000${s.cwd}\u0000${s.sid ?? ""}`
}

/** Mark one scope as needing a new summary. */
export function markDirty(s: DirtyScope): void {
  dirtyScopes.add(dirtyKey(s))
}

/** True when the scope is marked dirty and not yet cleared. */
export function isDirty(s: DirtyScope): boolean {
  return dirtyScopes.has(dirtyKey(s))
}

/** Clear the dirty marker of one scope. */
export function clearDirty(s: DirtyScope): void {
  dirtyScopes.delete(dirtyKey(s))
}

/** Clear every dirty marker. For tests. */
export function clearAllDirty(): void {
  dirtyScopes.clear()
}

// ---------------------------------------------------------------------------
// Disk renderer (fragment)
// ---------------------------------------------------------------------------

/** State of the disk rendering, for tests and diagnostics. */
export type SummaryState =
  | "fresh"
  | "new-entries"
  | "stale-edited"
  | "no-summary"
  | "below-threshold"
  | "empty"
  | "no-memory"

/** Options of {@link renderSummaryFromDisk}. */
export interface RenderSummaryFromDiskOpts {
  /** Path to the source `memory.md`. Read-only here. */
  memoryPath: string
  /** Path to the derived `memory.summary.md`. Read-only here. */
  summaryPath: string
  /** Summary parameters (thresholds). */
  cfg: MemorySummaryParams
  /** Override "now" for tests. Unused by the disk renderer, kept for callers. */
  now?: () => Date
}

/** Result of {@link renderSummaryFromDisk}. */
export interface RenderSummaryFromDiskResult {
  /** Markdown text to inject, or `""` when the fragment must fall back. */
  text: string
  state: SummaryState
  /** True when the scope needs a new summary (job should run). */
  dirty: boolean
}

/**
 * Render the summary view for one scope from disk only. Never throws
 * and never calls an LLM.
 */
export function renderSummaryFromDisk(
  opts: RenderSummaryFromDiskOpts,
): RenderSummaryFromDiskResult {
  const { memoryPath, summaryPath, cfg } = opts

  // 1. Read the source memory file.
  let memoryBuf: Buffer
  try {
    if (!existsSync(memoryPath)) {
      return { text: "", state: "no-memory", dirty: false }
    }
    memoryBuf = readFileSync(memoryPath)
  } catch {
    return { text: "", state: "no-memory", dirty: false }
  }
  const memoryContent = memoryBuf.toString("utf-8")
  const trimmed = memoryContent.replace(/^\s+|\s+$/g, "")
  if (trimmed.length === 0) {
    return { text: "", state: "empty", dirty: false }
  }

  // 2. Threshold check: small memory renders verbatim.
  const bullets = parseFile(memoryContent)
  if (bullets.length < cfg.minBullets || memoryContent.length < cfg.minBytes) {
    return { text: trimmed, state: "below-threshold", dirty: false }
  }

  // 3. Load the summary file. Missing or unreadable: no usable summary.
  let summaryContent: string | null = null
  try {
    if (existsSync(summaryPath)) summaryContent = readFileSync(summaryPath, "utf-8")
  } catch {
    summaryContent = null
  }
  if (summaryContent === null) {
    return { text: "", state: "no-summary", dirty: true }
  }

  // 4. Header must be v2. A legacy cutoff header is not usable.
  const header = parseSummaryHeader(summaryContent)
  if (header === null || header.kind !== "v2") {
    return { text: "", state: "no-summary", dirty: true }
  }
  const body = stripSummaryHeader(summaryContent).trim()

  // 5. Same source hash: fresh.
  const sourceSha256 = createHash("sha256").update(memoryBuf).digest("hex")
  if (header.sourceSha256 === sourceSha256) {
    return { text: body, state: "fresh", dirty: false }
  }

  // 6. Different hash. Check each covered entry (id in the header map).
  const current = new Map<string, Bullet>()
  for (const b of bullets) {
    if (!current.has(b.id)) current.set(b.id, b)
  }
  for (const [id, hash8] of Object.entries(header.entries)) {
    const b = current.get(id)
    if (!b) return { text: "", state: "stale-edited", dirty: true }
    if (entryBodyHash8(b.body) !== hash8) {
      return { text: "", state: "stale-edited", dirty: true }
    }
  }

  // 7. Covered entries are intact: summary body plus pending headlines.
  const pending = bullets.filter((b) => !(b.id in header.entries))
  const sections: string[] = []
  if (body.length > 0) sections.push(body)
  const pendingSection = renderPendingSection(pending).trim()
  if (pendingSection.length > 0) sections.push(pendingSection)
  return { text: sections.join("\n\n"), state: "new-entries", dirty: false }
}
