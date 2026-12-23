/**
 * Sub-agent `thinkingHistory` latch inheritance (Phase 2 Commit 2c).
 *
 * When the lead session started under `thinkingHistory: "keep"` (via startup
 * profile, env, or CLI flag), inspect the lead's persisted session JSONL via
 * core `loadSession` + `lastThinkingPolicy`. If the lead holds a persisted
 * failure/heal latch (`ladderStep !== "keep"` with a non-empty `reason`),
 * override the spawned sub-agent's `--thinking-history` flag to `"strip"` so
 * workers do not repeat the failure that already latched the lead. Healthy
 * `"keep"` records and plain config switches without a failure reason preserve
 * normal inheritance.
 *
 * @module sub-agents/lib/thinking-policy
 */

import {
  lastThinkingPolicy,
  loadSession,
  type ThinkingPolicyRecord,
} from "@minimal-agent/core/host/session-restore"

import type { StartupProfile } from "./host-types.ts"

/** Minimal shape needed to decide whether a persisted policy is a failure/heal latch. */
export type LeadThinkingPolicy = Pick<ThinkingPolicyRecord, "mode" | "ladderStep" | "reason">

/**
 * True when `policy` represents a persisted failure/heal latch (`strip` or
 * `strip_all` with a non-empty failure `reason`), not a plain config switch
 * or healthy `keep` state.
 */
export function isFailureLatchedThinkingPolicy(policy: LeadThinkingPolicy | undefined): boolean {
  return Boolean(policy?.ladderStep && policy.ladderStep !== "keep" && Boolean(policy.reason))
}

/**
 * Read the lead session's newest persisted `thinking_policy` record from
 * `<sessionsDir>/<leadSid>.jsonl`. Returns `undefined` when the file is
 * missing, unreadable, or holds no valid `thinking_policy` record.
 */
export function readLeadThinkingPolicy(
  leadSid: string,
  sessionsDir: string,
): ThinkingPolicyRecord | undefined {
  if (leadSid.trim() === "") return undefined
  try {
    return lastThinkingPolicy(loadSession(leadSid, sessionsDir).records)
  } catch {
    return undefined
  }
}

/**
 * True when the lead session explicitly started under `thinkingHistory: "strip"`
 * (from startup profile, or CLI/env when profile omits it), so children already
 * inherit `"strip"` and no session-log latch check is needed.
 */
function leadExplicitlyStripsThinkingHistory(
  profile: StartupProfile | undefined,
  leadThinkingHistory?: "strip" | "keep",
): boolean {
  if (profile?.thinkingHistory !== undefined) {
    return profile.thinkingHistory === "strip"
  }
  return leadThinkingHistory === "strip"
}

/**
 * Resolve the explicit `--thinking-history` CLI override for a spawned
 * sub-agent. Returns `"strip"` only when the lead did not already start under
 * `"strip"` AND its persisted session log holds a failure/heal latch; otherwise
 * `undefined` (preserve normal profile/env/config inheritance).
 */
export function resolveSubagentThinkingHistoryOverride(input: {
  readonly leadSid: string
  readonly sessionsDir: string
  readonly leadProfile?: StartupProfile
  readonly leadThinkingHistory?: "strip" | "keep"
  readonly readPolicy?: (leadSid: string, sessionsDir: string) => LeadThinkingPolicy | undefined
}): "strip" | undefined {
  if (leadExplicitlyStripsThinkingHistory(input.leadProfile, input.leadThinkingHistory)) {
    return undefined
  }
  const reader = input.readPolicy ?? readLeadThinkingPolicy
  const policy = reader(input.leadSid, input.sessionsDir)
  return isFailureLatchedThinkingPolicy(policy) ? "strip" : undefined
}
