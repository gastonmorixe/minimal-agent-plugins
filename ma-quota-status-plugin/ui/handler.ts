/**
 * Live-area slot handler for the `quota-status` plugin.
 *
 * Returns a single-line ANSI string describing the current Anthropic
 * rate-limit windows (5h, 7d) plus the session's cumulative token
 * usage. Two refresh paths feed it:
 *
 *  1. **Event-driven (the fast path)** — the agent's `client.ts`
 *     emits `quota.headersReceived` after every successful API
 *     response, the scheduler off-cycle re-fires this slot, and we
 *     read straight from the in-process cache populated by that same
 *     event. **No extra round-trip.** Footer updates within
 *     milliseconds of every chat completion.
 *
 *  2. **Timer (the heartbeat)** — every `refreshMs` (5min) we
 *     re-evaluate. If the cache is still fresh from a recent event
 *     we keep using it; otherwise we fall back to a dedicated
 *     `checkQuota()` probe.
 *
 * Visual is owned by `./render.ts` — pure formatter shared with
 * tests. The handler only orchestrates the freshness/probe decision
 * and reads session totals.
 *
 * Overage status is hidden by default. Set
 * `MINIMAL_AGENT_QUOTA_OVERAGE=1` to surface it.
 */

import type { LiveAreaHandlerContext } from "./host-types.ts"
import { renderQuotaFooter, renderQuotaParts } from "./render.ts"
import { runStatusScript } from "./script-runner.ts"
import { loadStatusBarConfig } from "./statusbar-config.ts"

// Module-level snapshot — read once at first invoke. Setting/unsetting the
// env var mid-session won't take effect until restart, which is fine: this
// is a power-user knob, not a runtime toggle.
const SHOW_OVERAGE = process.env.MINIMAL_AGENT_QUOTA_OVERAGE === "1"

/**
 * Rule 3 escape hatch: when set to `"wrap"`, the renderer skips its
 * single-line clip and emits the richest still-fitting form. The
 * terminal natural-wraps the excess onto subsequent rows and the
 * live area grows to accommodate. Anything else (unset, `"truncate"`,
 * or noise) keeps the default hard single-line invariant.
 *
 * Snapshot-once: changing the env var mid-process does not take
 * effect until restart — same as the other quota-status snapshots
 * above. Matches the power-user-knob philosophy of
 * `MINIMAL_AGENT_QUOTA_OVERAGE`.
 */
const OVERFLOW: "truncate" | "wrap" =
  process.env.MINIMAL_AGENT_QUOTA_OVERFLOW === "wrap" ? "wrap" : "truncate"

/**
 * The session's model id, normalized (no `[1m]`/`[2m]` suffix). The agent
 * (src/index.ts) sets `MINIMAL_AGENT_MODEL` before plugin load. Resolved per
 * call (cheap) rather than snapshot-once, so a future sub-agent that swaps the
 * model mid-session gets the right provider's metadata. The context window +
 * model label are NO LONGER computed here — the provider supplies them via
 * `resolveProviderSessionInfo` (which reads the model registry), so this
 * handler is fully provider-agnostic.
 */
function currentModelId(): string {
  return (process.env.MINIMAL_AGENT_MODEL ?? "").replace(/\[(1|2)m\]/gi, "")
}

function currentProviderId(): string | undefined {
  return process.env.MINIMAL_AGENT_PROVIDER || undefined
}

/**
 * Resolved reasoning-effort level being sent on the wire, surfaced by
 * the agent on `process.env.MINIMAL_AGENT_EFFORT` after resolution
 * (CLI takes precedence over env, then config, then the "medium"
 * default for non-haiku models). For
 * haiku / cursor-auto the agent clears the env var entirely so no
 * fabricated effort level appears; the bare `modelLabel` still renders.
 * Snapshot-once at module load — matches the
 * `MINIMAL_AGENT_MODEL` pattern above.
 */
function resolveEffort(): string | undefined {
  const v = process.env.MINIMAL_AGENT_EFFORT
  return v && v !== "" ? v : undefined
}
// Read at each draw, not once at load: `/effort`, `/model` and `/provider`
// change the live effort during the session, and the host writes the new
// value to the env (cli `startup/live-target.ts`). A value read once at load
// kept the boot effort in the footer for the whole session.

/**
 * Shortened session-id anchor for the trailing footer segment.
 *
 * `MINIMAL_AGENT_SESSION_ID` carries the full UUIDv4 (set by the agent
 * before plugin load, see `src/index.ts`). We take the first 8 hex
 * chars — 32 random bits — which keeps collision risk negligible
 * inside a single user's `~/.minimal-agent/sessions/` directory
 * (probability ≈ N²/2^33; ~0.000012% at 1,000 sessions). A user who
 * needs the full id still has it on the startup tree and in every
 * filename under the sessions dir.
 *
 * Returns `undefined` when no env var is set (snapshot-fresh test
 * runs, or any pre-resolution path).
 */
function resolveSid(): string | undefined {
  const v = process.env.MINIMAL_AGENT_SESSION_ID
  if (!v) return undefined
  // The first dash is at index 8 in a canonical UUIDv4
  // ("0fa6a4aa-…"), so `slice(0, 8)` lifts the leading hex group
  // verbatim without an explicit split. Robust to non-UUID inputs:
  // any string is just truncated to its first 8 chars.
  return v.slice(0, 8)
}
const SID = resolveSid()

/**
 * Opt-in per-session agent display name, resolved by the host
 * (`src/agent-name.ts`) and published on
 * `process.env.MINIMAL_AGENT_AGENT_NAME`. When present + non-blank it
 * rides the trailing sid anchor as `<sid> (<name>)`. Absent (naming off,
 * the default) ⇒ the anchor stays bare hex. Snapshot-once at module
 * load — the name is fixed for the run (changing it would invalidate the
 * prompt cache), matching the other knobs above.
 */
function resolveAgentName(): string | undefined {
  const v = process.env.MINIMAL_AGENT_AGENT_NAME
  return v && v.trim() !== "" ? v.trim() : undefined
}
const AGENT_NAME = resolveAgentName()

/**
 * User-configured status-bar segment order/visibility (`statusBar.segments`).
 * Snapshot-once at module load (same philosophy as the other knobs above).
 * `undefined` → renderer uses its default order. The renderer normalizes
 * leniently, so a typo'd id never blanks the footer.
 */
const STATUS_SEGMENTS = loadStatusBarConfig().segments

/**
 * User-supplied full-custom status-bar script (`statusBar.script`). When set, it
 * takes precedence over the built-in renderer: it receives the session metadata
 * as JSON on stdin and its first stdout line becomes the footer. Snapshot-once.
 * Any failure falls back to the built-in renderer (see {@link runStatusScript}).
 */
const STATUS_SCRIPT = loadStatusBarConfig().script

type LegacyContext = LiveAreaHandlerContext & { tui?: { readonly columns: number } }

/** Match the host fallback when an older host does not supply terminal dimensions. */
function usableWidth(ctx: LegacyContext): number {
  const columns = ctx.tui?.columns ?? 0
  const width = Number.isSafeInteger(columns) && columns > 0 ? columns : 80
  const reserved = ctx.footerReservedWidth ?? 1
  // Keep the wrap cell and give scripts a positive integer even on tiny terminals.
  return Math.max(1, width - (Number.isSafeInteger(reserved) && reserved > 0 ? reserved : 1))
}

/** Read one provider and token snapshot for either footer entry point. */
async function readSnapshot(ctx: LiveAreaHandlerContext) {
  // Ask the CURRENT model's provider for session metadata (quota windows,
  // context window, model label). Provider-agnostic: the handler names no
  // provider. The Anthropic provider does the cache-first read + bounded
  // probe internally (see plugins/llm-anthropic/session-info.ts); a provider
  // with no quota concept returns context-only and the footer adapts.
  //
  // `ctx.abort` is forwarded into any network probe, so the scheduler's
  // per-slot `timeoutMs` tears a stuck probe down (and the shared transport's
  // abort escalation evicts a wedged HTTP/2 session), releasing the `inFlight`
  // gate for the next heartbeat / `quota.headersReceived` refresh. Long-
  // running sessions never wedge the footer.
  // Read the provider + token snapshot through the host capability
  // (`session-info:read`) instead of importing `resolveProviderSessionInfo` /
  // `getSessionTokens` from `src/`. Deny-by-default: if the manifest didn't
  // declare the capability (or an older host doesn't grant it), narrow and
  // render nothing rather than crash.
  const sessionInfo = ctx.host?.sessionInfo
  if (!sessionInfo) return null
  const providerId = currentProviderId()
  const credentialName = process.env.MINIMAL_AGENT_CREDENTIAL_NAME
  const info = await sessionInfo.providerInfo(currentModelId(), {
    ...(credentialName ? { credentialName } : {}),
    signal: ctx.abort,
    ...(providerId ? { providerId } : {}),
  })
  return { info, sessionTokens: sessionInfo.tokens() }
}

/** Supply content only. The host chooses the layout and adds the identity. */
export async function footerPartsV1(ctx: LiveAreaHandlerContext) {
  const snapshot = await readSnapshot(ctx)
  if (!snapshot) return null
  const { info, sessionTokens } = snapshot
  return renderQuotaParts(info.quota?.windows ?? [], sessionTokens, {
    showOverage: SHOW_OVERAGE,
    overage: info.quota?.overage,
    contextWindow: info.contextWindow,
    effort: resolveEffort(),
    modelLabel: info.modelLabel,
  })
}

/** Render the complete line for legacy hosts, custom scripts and wrap mode. */
export default async function handle(ctx: LegacyContext): Promise<string | null> {
  const snapshot = await readSnapshot(ctx)
  if (!snapshot) return null
  const { info, sessionTokens } = snapshot
  const usableCols = usableWidth(ctx)

  // Full-custom renderer escape hatch: hand the session metadata to the user's
  // script and use its output. On any failure/empty/timeout we fall through to
  // the built-in renderer, so a broken script never blanks the footer.
  if (STATUS_SCRIPT) {
    const line = await runStatusScript(
      STATUS_SCRIPT,
      {
        contextWindow: info.contextWindow,
        modelLabel: info.modelLabel,
        quota: info.quota,
        sessionTokens,
        cols: usableCols,
        sid: SID,
        name: AGENT_NAME,
        effort: resolveEffort(),
        modelId: currentModelId(),
      },
      ctx.abort,
    )
    if (line) return line
  }

  const windows = info.quota?.windows ?? []
  return renderQuotaFooter(windows, sessionTokens, {
    // Budget for the compression ladder is the usable width above. Without
    // the reservation the bars stay at max width until the bare line alone
    // overflows, and the appended block gets clipped off-screen instead.
    cols: usableCols,
    showOverage: SHOW_OVERAGE,
    overage: info.quota?.overage,
    contextWindow: info.contextWindow,
    effort: resolveEffort(),
    modelLabel: info.modelLabel,
    sid: SID,
    name: AGENT_NAME,
    overflow: OVERFLOW,
    segments: STATUS_SEGMENTS,
  })
}
