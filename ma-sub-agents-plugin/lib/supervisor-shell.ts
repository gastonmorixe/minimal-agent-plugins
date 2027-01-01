/**
 * Supervisor shell: the imperative wrapper that drives one {@link supervisorTick}.
 *
 * It gathers a probe per active worker (injected OS), runs the PURE tick,
 * persists the fleet when it changed, executes the resulting {@link Effect}s
 * (emit a bus event, inject a digest as a between-turns prompt, SIGTERM a
 * worker at a limit, kill a pid after the grace), and returns the live widget
 * string. All side-effects are injected so this is unit-testable without a
 * real process or bus; the heartbeat handler supplies the real implementations.
 *
 * @module sub-agents/lib/supervisor-shell
 */

import { frameNow } from "./frame-now.ts"
import {
  digestWakeText,
  formatLeadAlert,
  isUrgentLeadMail,
  LEAD_READER,
  mailWakeText,
  peekUrgentLeadMail,
  takeNewUrgent,
} from "./lead-delivery.ts"
import { pushDigest } from "./lead-outbox.ts"
import { commitMailboxCursor, drainUnreadBatch, mailboxPathFor } from "./mailbox.ts"
import { buildPresenceRows, writeLeadPresence } from "./presence.ts"
import { type ProbeDeps, probeWorker, streamPathFor } from "./spawn.ts"
import { type SubagentStore } from "./store.ts"
import { type Effect, supervisorTick, type WorkerProbe } from "./supervisor.ts"
import { isActive, type SubagentId } from "./types.ts"
import { renderWidget } from "./widget.ts"

/**
 * How long (ms) the process of a finished worker can live before the SIGKILL.
 * At its end the CLI saves a login refresh that still runs, for 25 s at most
 * (`CREDENTIAL_REFRESH_END_WAIT_MS` in core). A kill in that time loses the
 * login, which the worker shares with its lead.
 */
export const FINISHED_EXIT_WAIT_MS = 30_000

/** The `stop` reasons of `supervisorTick` for a worker whose run ended by itself. */
const FINISHED_REASONS: ReadonlySet<string> = new Set([
  "result sentinel written",
  "run finished",
  "grace: run ended",
])

/**
 * Wrap a synchronous `kill` into a delayed stopper that gives a completed
 * worker a brief flush window without keeping the lead event loop alive.
 */
export function delayedKill(kill: (pid: number) => void): (pid: number, delayMs: number) => void {
  return (pid, delayMs) => {
    const timer = setTimeout(
      () => {
        try {
          kill(pid)
        } catch {
          // pid already gone
        }
      },
      Math.max(0, delayMs),
    )
    timer.unref?.()
  }
}

/** Injected collaborators for {@link runSupervisor}. */
export interface SupervisorDeps {
  readonly store: SubagentStore
  readonly probeDeps: ProbeDeps
  /** Emit on the plugin bus (the heartbeat passes `ctx.emit`). */
  readonly emit: (channel: string, payload?: unknown) => void
  /** Kill a pid (SIGKILL: the grace ended, or the worker already reported). */
  readonly kill: (pid: number, id: SubagentId) => void
  /**
   * Stop the process of a finished worker: SIGKILL only when it still lives
   * after `delayMs` ({@link FINISHED_EXIT_WAIT_MS}). It must return at once, so
   * the tick does not wait. Falls back to `kill` when omitted. A limit (token
   * budget, grace end) always uses `kill`.
   */
  readonly stopAfterFlush?: (pid: number, delayMs: number, id: SubagentId) => void
  /**
   * Send SIGTERM to a pid at a limit, so the worker can report before the
   * grace ends. Optional: without it, no SIGTERM goes out, and the SIGKILL at
   * the grace end still reaps the worker.
   */
  readonly terminate?: (pid: number, id: SubagentId) => void
  /** Where child `.result.json` sentinels live. */
  readonly sessionsDir: string
  readonly leadSid: string
  /** The real time. The tick logic, the mail and the presence writes use it. */
  readonly now: () => Date
  /**
   * The frame time of the host (`ctx.nowMs`, epoch ms). The widget text (the
   * clocks and the blink) uses it. When it is not set, the widget uses
   * `now()` floored to the second.
   */
  readonly frameNowMs?: number
  /** Live-area tick. Kept for compatibility: the widget blink uses the clock. */
  readonly tick: number
  readonly ansi: boolean
  readonly tokenBudget?: number
  readonly maxRows?: number
  /** Width in cells for this frame, if supplied by the caller. */
  readonly columns?: number
  /** When set, publish presence rows (lead + fleet) into this mesh directory. */
  readonly presenceDir?: string
  /** Lead process id, for the lead's presence row. */
  readonly leadPid?: number
  readonly leadModel?: string
  readonly leadCwd?: string
  /**
   * True for the interactive TUI heartbeat (a host with a `prompt.inject`
   * listener). The tick then drains the urgent lead mail and injects the full
   * alert text and the full digest text, as before S6 D1. The queued inject is
   * appended to the session, so it is visible in the scrollback and survives a
   * resume. False (the headless supervisor: `-p`, web): the tick only peeks and
   * wakes, and the lead drain puts the items in the model input. Remove this
   * flag when core persists the loop-seam drain blocks (S2).
   */
  readonly deliverByInject?: boolean
}

/**
 * Run one supervisor pass. Returns the widget string to paint, or `null` when
 * no worker is active (the live area collapses).
 */
export function runSupervisor(deps: SupervisorDeps): string | null {
  const records = deps.store.all()

  // Probe every active worker (skip terminal ones — nothing to observe).
  const probes = new Map<string, WorkerProbe>()
  for (const r of records) {
    if (!isActive(r.status)) continue
    if (r.status.kind === "running") {
      probes.set(
        r.id,
        probeWorker(
          {
            pid: r.status.pid,
            resultPath: `${deps.sessionsDir}/${r.sid}.result.json`,
            transcriptPath: `${deps.sessionsDir}/${r.sid}.jsonl`,
            logPath: `${deps.sessionsDir}/${r.sid}.log`,
            streamPath: streamPathFor(deps.sessionsDir, r.sid),
            ...(r.expectArtifacts && r.expectArtifacts.length > 0
              ? { expectArtifacts: r.expectArtifacts }
              : {}),
          },
          deps.probeDeps,
        ),
      )
    }
    // queued: no pid yet; the tick leaves it unless a probe says otherwise.
  }

  const now = deps.now()
  const out = supervisorTick({
    records,
    probes,
    now: now.toISOString(),
    nowMs: now.getTime(),
  })

  // Persist first, then run the effects. Known gap (accepted): if the lead
  // dies between the two, the stored `grace` marker has no SIGTERM behind it.
  // The next lead continues the grace and sends only the SIGKILL at its end
  // (at most DEFAULT_GRACE_SEC later), so the worker gets no wrap-up turn.
  if (out.changed) deps.store.replaceAll(out.records)
  for (const e of out.effects) runEffect(e, deps)

  // Wake the lead for new urgent worker-to-lead mail (blocker / interrupt).
  // The tick only PEEKS (S6 D1): the lead turn-attachment drain marks the mail
  // and puts the body in the model input, so no host without a listener loses
  // it. One wake per message (`takeNewUrgent`).
  try {
    const mailPath = mailboxPathFor(deps.sessionsDir, deps.leadSid)
    if (deps.deliverByInject) {
      // TUI path: drain (mark) and inject the full text. The kind filter runs
      // INSIDE the drain, so a note stays unread.
      const { messages, passedOver } = drainUnreadBatch(mailPath, LEAD_READER, isUrgentLeadMail)
      if (messages.length > 0) {
        deps.emit("prompt.inject", {
          text: formatLeadAlert(messages, passedOver),
          source: "subagents:mailbox",
          sessionId: deps.leadSid,
        })
        // The inject is saved as a user prompt (the lead turn drain gives
        // nothing while this heartbeat ticks), so the cursor can move now:
        // a resumed lead must not get the same blocker again (LR).
        commitMailboxCursor(mailPath, LEAD_READER)
      }
    }
    const fresh = deps.deliverByInject
      ? []
      : takeNewUrgent(deps.leadSid, peekUrgentLeadMail(mailPath))
    if (fresh.length > 0) {
      deps.emit("prompt.inject", {
        text: mailWakeText(fresh),
        source: "subagents:mailbox",
        sessionId: deps.leadSid,
      })
    }
  } catch {
    // best-effort
  }

  // Publish presence (the agent-mesh): the lead reports itself + its fleet.
  // Best-effort — a write failure must never break the supervisor.
  if (deps.presenceDir) {
    try {
      const rows = buildPresenceRows(
        {
          sid: deps.leadSid,
          pid: deps.leadPid ?? 0,
          ...(deps.leadModel ? { model: deps.leadModel } : {}),
          ...(deps.leadCwd ? { cwd: deps.leadCwd } : {}),
        },
        out.records,
        now.toISOString(),
      )
      writeLeadPresence(deps.presenceDir, deps.leadSid, rows)
    } catch {
      // ignore
    }
  }

  // The tick logic above uses the real time. The widget text uses the frame
  // time, so its clocks and its blink agree with the other live rows.
  const frameMs = frameNow({ nowMs: deps.frameNowMs }, now.getTime())
  return renderWidget(out.records, {
    ...(deps.columns !== undefined ? { columns: deps.columns } : {}),
    ansi: deps.ansi,
    tick: deps.tick,
    nowMs: frameMs,
    leadSid: deps.leadSid,
    ...(deps.tokenBudget !== undefined ? { tokenBudget: deps.tokenBudget } : {}),
    ...(deps.maxRows !== undefined ? { maxRows: deps.maxRows } : {}),
  })
}

/** Execute one effect via the injected side-effects. */
function runEffect(e: Effect, deps: SupervisorDeps): void {
  switch (e.type) {
    case "emit":
      deps.emit(e.channel, e.payload)
      break
    case "inject":
      if (deps.deliverByInject) {
        // TUI path: the full digest is the queued prompt (persisted, visible).
        deps.emit("prompt.inject", { text: e.text, source: e.source, sessionId: deps.leadSid })
        break
      }
      // The digest goes to the lead outbox. The lead drain puts it in the
      // model input at the next seam (S6 D1 step 5). The emit is only a wake.
      pushDigest(deps.leadSid, e.text)
      deps.emit("prompt.inject", {
        text: digestWakeText(e.source),
        source: e.source,
        sessionId: deps.leadSid,
      })
      break
    case "stop":
      try {
        if (FINISHED_REASONS.has(e.reason) && deps.stopAfterFlush) {
          deps.stopAfterFlush(e.pid, FINISHED_EXIT_WAIT_MS, e.id)
        } else {
          deps.kill(e.pid, e.id)
        }
      } catch {
        // pid already gone — the next tick reaps it.
      }
      break
    case "signal":
      // The reducer emits this once per worker (the `grace` marker latches it).
      try {
        deps.terminate?.(e.pid, e.id)
      } catch {
        // pid already gone — the next tick reaps it.
      }
      break
    default: {
      throw new Error(`unhandled effect: ${String(e satisfies never)}`)
    }
  }
}
