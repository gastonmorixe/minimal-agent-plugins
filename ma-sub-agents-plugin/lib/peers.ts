/**
 * Pure read-only peer directory helpers for worker sibling lookup.
 *
 * Exposes only non-free-text metadata: id, allowlisted built-in role
 * (`BUILTIN_AGENT_NAMES` or `"inline"`, with any other value mapped to
 * `"custom"`), lifecycle state, and self indicator. Never exposes model-authored
 * text (`label`, `task`), custom agent names, `sid`, paths, budgets, or result
 * summaries. Fails closed when a worker's depth is unknown.
 *
 * @module sub-agents/lib/peers
 */

import { BUILTIN_AGENT_NAMES } from "./library.ts"
import type { SubagentId, SubagentRecord, SubagentStatus } from "./types.ts"

/** Fixed role value emitted for any non-built-in / custom agent type. */
export const UNKNOWN_PEER_ROLE = "custom"

/** One safe, read-only row in a worker's peer roster. */
export interface PeerEntry {
  readonly id: SubagentId
  readonly role: string
  readonly state: SubagentStatus["kind"]
  readonly self: boolean
}

/**
 * Map a record's `type` to a safe public role token.
 *
 * Only shipped built-in specialist names and `"inline"` pass through.
 * Any custom or unknown `type` maps to {@link UNKNOWN_PEER_ROLE} so custom
 * `req.agent` names can never disclose private text.
 */
export function publicPeerRole(rawType: string): string {
  if (rawType === "inline" || BUILTIN_AGENT_NAMES.has(rawType)) return rawType
  return UNKNOWN_PEER_ROLE
}

/**
 * Project fleet records into safe peer rows for `me`.
 *
 * Workers see only records at their own depth (same group under the lead).
 * If a worker's depth is unknown (`depth === undefined`), this fails closed
 * and returns no peers. Leads see all records in the fleet.
 */
export function peerEntries(
  records: readonly SubagentRecord[],
  me: string,
  depth?: number,
): PeerEntry[] {
  if (me !== "lead" && depth === undefined) return []
  const scoped = me === "lead" ? records : records.filter((r) => r.depth === depth)
  return scoped.map(
    (r): PeerEntry => ({
      id: r.id,
      role: publicPeerRole(r.type),
      state: r.status.kind,
      self: r.id === me,
    }),
  )
}

/** Format a live read-only peer directory for `SubAgentsMailbox` `action: "peers"`. */
export function formatPeersReport(
  records: readonly SubagentRecord[],
  me: string,
  depth?: number,
): { readonly count: number; readonly content: string } {
  const entries = peerEntries(records, me, depth)
  if (entries.length === 0) {
    return { count: 0, content: "No sub-agents in this group." }
  }
  const header =
    `Peers in this group (${entries.length}). ` +
    "Shows id, built-in role, and status only. " +
    "If multiple peers share a role or the id is unclear, send a blocker to lead. Do not guess an id."
  const lines = entries.map((e) => {
    const tag = e.self ? `${e.id} (you)` : e.id
    return `${tag.padEnd(10)} ${e.role.padEnd(10)} ${e.state}`
  })
  return { count: entries.length, content: `${header}\n${lines.join("\n")}` }
}
