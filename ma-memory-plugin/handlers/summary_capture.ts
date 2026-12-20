/**
 * Inline-tag handler of `memory-summary` (strategy A, SPEC 5.2 step 7).
 *
 * The model writes the summary in this tag on the inject turn. The TUI
 * stream awaits each inline tag handler (core `stream.ts:157`), so the
 * handler returns at once with an empty `ansi` (the tag is hidden). A
 * detached task does the lock wait and the write.
 *
 * Accept checks (the tag is untrusted):
 *   1. No armed request for the session (for example a restored inject after
 *      a restart): ignore the tag. No write, no row, no warning.
 *   2. The attachment went out, the body is not empty, and the `scope` attr
 *      is absent or equals the scope of the request. Else warn once.
 *
 * The write task polls the scope lock every {@link LOCK_POLL_MS} for up to
 * {@link LOCK_WAIT_MS}, because the inline turn already paid for its output.
 * With the lock: write the v2 header (hash and entries of the armed text),
 * then the body. With no lock: a failed row, and the slug is marked failed.
 * The task drops its body reference after the write.
 *
 * A tag above the 64 KiB scanner cap never reaches this handler. The turn
 * end then fails the request (no capture), and the next regen tries the next
 * slug.
 *
 * @module memory/handlers/summary_capture
 */

import type { TUIContext, TUIResult } from "../lib/host-types.ts"
import { failInline, getPendingInline, noteInlineWritten, noteSession } from "../lib/inline-turn.ts"
import { parseFile } from "../lib/parse.ts"
import {
  acquireLock,
  noteSummaryWritten,
  releaseLock,
  warnSummaryNoSlug,
  warnSummaryOnce,
} from "../lib/summary-job.ts"
import {
  atomicWrite,
  entryBodyHash8,
  formatSummaryHeader,
  summaryPathFor,
} from "../lib/summary-refresh.ts"

/** Poll interval of the lock wait, in ms. */
export const LOCK_POLL_MS = 100

/** Longest lock wait, in ms. */
export const LOCK_WAIT_MS = 5000

/** How the write task ended. */
export type CaptureOutcome = { wrote: true } | { wrote: false; reason: "lock-busy" | "error" }

/** Injectable dependencies. Production callers pass nothing. */
export interface CaptureDeps {
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** Runs one time when the write task ends. The test hook. */
  onSettled?: (outcome: CaptureOutcome) => void
}

const HIDDEN: TUIResult = { kind: "rendered", ansi: "" }

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function headerModel(p: { target?: { providerId?: string; model: string }; providerId?: string }) {
  const provider = p.target?.providerId || p.providerId || "unknown"
  return `${provider}/${p.target?.model || "unknown"}`
}

/** Hide the tag, and start the write task when the tag is accepted. */
export default async function summaryCapture(
  ctx: TUIContext,
  deps: CaptureDeps = {},
): Promise<TUIResult> {
  const trigger = ctx.trigger
  if (trigger.type !== "inline_tag") return HIDDEN
  const sid = ctx.env.MINIMAL_AGENT_SESSION_ID?.trim() ?? ""
  if (sid === "") return HIDDEN
  noteSession(sid)
  const p = getPendingInline(sid)
  if (!p) {
    ctx.log.debug("memory.summary_capture_unarmed", "memory-summary tag with no armed request")
    return HIDDEN
  }
  const scopeAttr = trigger.attrs.scope
  const accepted =
    p.delivered &&
    p.captured === "none" &&
    trigger.body.trim().length > 0 &&
    (scopeAttr === undefined || scopeAttr === p.scope)
  if (!accepted) {
    warnSummaryOnce(
      ctx.log,
      "memory.summary_capture_refused",
      "memory-summary tag refused: empty body, other scope, or no request",
    )
    return HIDDEN
  }

  p.captured = "writing"
  let body: string | undefined = trigger.body.trim()
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? realSleep
  const settle = (o: CaptureOutcome): void => {
    body = undefined
    try {
      deps.onSettled?.(o)
    } catch {
      // The test hook owns its errors.
    }
  }

  void (async () => {
    const lockPath = `${summaryPathFor(p.memoryPath)}.lock`
    const start = now()
    let lock = acquireLock(lockPath, { sid })
    while (!lock && now() - start < LOCK_WAIT_MS) {
      await sleep(LOCK_POLL_MS)
      lock = acquireLock(lockPath, { sid })
    }
    if (!lock) {
      failInline(p, "lock busy")
      // The same warning as a settle with no next slug.
      if (!p.nextSlug) warnSummaryNoSlug(ctx.log)
      settle({ wrote: false, reason: "lock-busy" })
      return
    }
    try {
      const entries: Record<string, string> = {}
      for (const b of parseFile(p.sourceText)) {
        if (!(b.id in entries)) entries[b.id] = entryBodyHash8(b.body)
      }
      const header = formatSummaryHeader({
        sourceSha256: p.sourceSha256,
        entries,
        strategy: "inline-turn",
        model: headerModel(p),
        generatedAt: new Date(now()).toISOString(),
      })
      atomicWrite(summaryPathFor(p.memoryPath), `${header}${body ?? ""}\n`)
    } finally {
      releaseLock(lock)
    }
    noteSummaryWritten({ scope: p.scope, memoryPath: p.memoryPath, cwd: p.cwd, sid })
    noteInlineWritten(p)
    settle({ wrote: true })
  })().catch((e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e)
    ctx.log.warn("memory.summary_capture_failed", `memory-summary write failed: ${msg}`)
    failInline(p, "error")
    settle({ wrote: false, reason: "error" })
  })

  return HIDDEN
}
