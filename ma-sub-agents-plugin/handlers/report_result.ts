/**
 * `ReportResult` — the worker's structured completion hand-back. A worker calls
 * this as its FINAL action; THIS handler (running inside the worker process)
 * writes the result sentinel deterministically. The model supplies findings; it
 * never touches a path or hand-rolls JSON, so the brittle part of the protocol
 * is owned by code, not by the model remembering an exact format.
 *
 * Env-gated: the worker carries `MINIMAL_AGENT_SUBAGENT_RESULT_PATH` (stamped by
 * the spawn plan). When that is absent — a LEAD called the tool — there is no
 * sentinel to write, so we return an explanation instead of doing anything.
 *
 * The write is atomic (temp file + rename) so the supervisor's probe, which may
 * read the path on any tick, never sees a half-written sentinel.
 *
 * @module sub-agents/handlers/report_result
 */

import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

import { readBudgetEnv } from "../lib/budget-warning.ts"
import type { ToolAvailability, TUIContext, TUIResult } from "../lib/host-types.ts"
import { startLoginSave } from "../lib/login-save.ts"
import {
  formatMailboxPush,
  formatMailLines,
  type MailMessage,
  mailboxPathFor,
  markShown,
  peekUnreadMessages,
} from "../lib/mailbox.ts"
import {
  buildDigest,
  checkDeliverables,
  type Deliverable,
  isContractedFilePresent,
  parseContract,
  parseReportRequest,
  serializeDigest,
  type UnappliedMail,
} from "../lib/report.ts"
import { markReported } from "../lib/reported.ts"
import { ENV_EXPECT_ARTIFACTS, ENV_RESULT_PATH } from "../lib/spawn.ts"
import { ENV_ID, ENV_LEAD } from "../lib/spawn-plan.ts"

import { realStreamMetrics } from "./budget_transforms.ts"

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** Sibling temp path in the same directory, so the rename stays on one filesystem. */
function tmpPathFor(path: string, i = 0): string {
  return `${path}.tmp-${process.pid}-${i}`
}

/** Write text to a temp file (mkdir -p first). On a throw, remove the temp file. */
function writeTemp(tmp: string, text: string): void {
  try {
    mkdirSync(dirname(tmp), { recursive: true })
    writeFileSync(tmp, text, "utf-8")
  } catch (e) {
    rmSync(tmp, { force: true })
    throw e
  }
}

/** Atomic write: sibling temp file, then rename over the target. No temp file stays on a throw. */
function writeAtomic(path: string, text: string): void {
  const tmp = tmpPathFor(path)
  writeTemp(tmp, text)
  try {
    renameSync(tmp, path)
  } catch (e) {
    rmSync(tmp, { force: true })
    throw e
  }
}

/** macOS root symlinks (`/var`, `/tmp`, `/etc` pointing under `/private`). */
const DARWIN_ROOT_SYMLINKS = new Set(["/tmp", "/var", "/etc"])

/**
 * True when `path` itself OR an ancestor directory segment (excluding macOS
 * sealed root symlinks `/var`, `/tmp`, `/etc` when they are non-leaf ancestors)
 * is a symbolic link.
 */
function isSymlink(path: string): boolean {
  try {
    if (lstatSync(path).isSymbolicLink()) return true
  } catch {
    // leaf may not exist yet; still check existing ancestors below
  }
  let cur = dirname(path)
  while (true) {
    if (!(process.platform === "darwin" && DARWIN_ROOT_SYMLINKS.has(cur))) {
      try {
        if (lstatSync(cur).isSymbolicLink()) return true
      } catch {
        // non-existent parent dir will be created
      }
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return false
}

/**
 * Write all deliverables, all or nothing where the OS allows it. Phase 1 writes
 * every temp file. If one fails, all temps are removed and no target changes.
 * Phase 2 renames each temp over its target. A rename failure removes the
 * remaining temps, and the error lists the paths already renamed.
 * Returns an error text, or undefined on success.
 */
function writeAll(files: readonly Deliverable[]): string | undefined {
  const temps = files.map((f, i) => tmpPathFor(f.path, i))
  const cleanup = (from: number): void => {
    for (const t of temps.slice(from)) rmSync(t, { force: true })
  }
  for (const [i, f] of files.entries()) {
    try {
      writeTemp(temps[i] as string, f.content)
    } catch (e) {
      cleanup(0)
      return `SubAgentsReportResult: failed to write ${f.path}: ${errText(e)}. No file was written and no result was recorded. Fix the cause and call SubAgentsReportResult again.`
    }
  }
  const renamed: string[] = []
  for (const [i, f] of files.entries()) {
    try {
      renameSync(temps[i] as string, f.path)
      renamed.push(f.path)
    } catch (e) {
      cleanup(i)
      const done =
        renamed.length > 0
          ? ` These files were already written: ${renamed.join(", ")}.`
          : " No file was written."
      return `SubAgentsReportResult: failed to write ${f.path}: ${errText(e)}.${done} No result was recorded. Fix the cause and call SubAgentsReportResult again.`
    }
  }
  return undefined
}

function fail(content: string): TUIResult {
  return { kind: "tool_result", content, is_error: true }
}

/**
 * Availability gate: `ReportResult` is the SUB-AGENT completion tool, so it is
 * advertised ONLY inside a worker process. A worker carries the result-sentinel
 * path in its env (the spawn plan stamps `MINIMAL_AGENT_SUBAGENT_RESULT_PATH`);
 * the lead does not. Returning `false` for the lead hides the tool from its tool
 * list entirely, so the lead never sees it, never wastes tokens on it, and can't
 * call it by mistake. The handler keeps its own env check too (defense in depth
 * for a resumed/forced call). See {@link ToolAvailability}.
 */
export const available: ToolAvailability = (ctx) => Boolean(ctx.env[ENV_RESULT_PATH]?.trim())

/** At most this many gate refusals per process (S3 M2 step 3). */
const MAX_GATE_REFUSALS = 2
/** At most this many gate refusals for peer mail only (no lead or urgent mail). */
const MAX_PEER_REFUSALS = 1
let gateRefusals = 0
let peerRefusals = 0

/** Reset the gate refusal counters (for tests). */
export function resetReportGate(): void {
  gateRefusals = 0
  peerRefusals = 0
}

/** Lead mail or an urgent kind: the gate refuses on it (up to the bound). */
function isSteerMail(m: MailMessage): boolean {
  return m.from === "lead" || m.kind === "blocker" || m.kind === "interrupt" || m.kind === "steer"
}

const metrics = realStreamMetrics()

/** A cancelled worker or a worker on its last turn must be able to report. */
function canRetry(ctx: TUIContext): boolean {
  if (ctx.abort.aborted) return false
  const limits = readBudgetEnv(ctx.env)
  if (!limits) return true
  const { budget, startedAtMs } = limits
  if (Date.now() - startedAtMs >= budget.deadlineSec * 1000) return false
  if (budget.maxTurns && Math.max(1, metrics.turnsUsed(ctx.env)) >= budget.maxTurns) return false
  return !budget.maxTokens || metrics.outputTokens(ctx.env) < budget.maxTokens
}

const CLIP = 60

/** `m-1 (lead, note: "Budget notice...")` for the `unapplied` line. */
function unappliedClause(m: MailMessage): string {
  const one = m.body.replace(/\s+/g, " ").trim()
  const body = one.length <= CLIP ? one : `${one.slice(0, CLIP - 3)}...`
  return `${shownId(m)} (${m.from}, ${m.kind}: "${body}")`
}

/** The id a person reads. `mailKey` has NUL bytes for a line with no id: state only. */
function shownId(m: MailMessage): string {
  return m.id ?? `${m.from}@${m.ts}`
}

function unappliedOf(msgs: readonly MailMessage[]): UnappliedMail | undefined {
  if (msgs.length === 0) return undefined
  return { ids: msgs.map(shownId), note: msgs.map(unappliedClause).join(", ") }
}

/** The outcome of the pre-exit mail gate. */
interface MailGate {
  readonly mailPath: string
  readonly workerId: string
  /** Set when the gate refuses: the full text of the error result. */
  readonly refusal?: string
  /** Peer broadcasts that the success reply lists and then marks. */
  readonly broadcasts: readonly MailMessage[]
  /** Mail that the worker did not see. Goes to the sentinel. */
  readonly unapplied?: UnappliedMail
}

/**
 * The report gate (S3 M2 option C). It peeks all unread mail and marks only
 * what a reply shows (rule R0 of 25-delivery-state.md 4.3): a refusal shows
 * and marks all unread mail. The `incomplete` and bound paths show no unread
 * mail, so they mark nothing and record the ids in `unapplied`.
 */
function runMailGate(
  mailPath: string,
  workerId: string,
  incomplete: boolean,
  ctx: TUIContext,
): MailGate {
  const { messages: unread } = peekUnreadMessages(mailPath, workerId)
  if (incomplete) {
    // Only a directed handoff can reopen an incomplete report. A budget note cannot.
    const retry =
      gateRefusals < MAX_GATE_REFUSALS &&
      peerRefusals < MAX_PEER_REFUSALS &&
      unread.some((m) => m.to === workerId && m.kind === "handoff") &&
      canRetry(ctx)
    if (!retry) return { mailPath, workerId, broadcasts: [], unapplied: unappliedOf(unread) }
  }
  const steer = unread.filter(isSteerMail)
  const direct = unread.filter((m) => !isSteerMail(m) && m.to === workerId)
  const broadcasts = unread.filter((m) => !isSteerMail(m) && m.to !== workerId)
  const canRefuse =
    steer.length > 0
      ? gateRefusals < MAX_GATE_REFUSALS
      : direct.length > 0 && gateRefusals < MAX_GATE_REFUSALS && peerRefusals < MAX_PEER_REFUSALS
  if (canRefuse) {
    gateRefusals++
    if (incomplete || steer.length === 0) peerRefusals++
    markShown(mailPath, workerId, unread)
    return {
      mailPath,
      workerId,
      broadcasts: [],
      refusal:
        `${formatMailboxPush(workerId, unread)}\n\n` +
        "No result was recorded, because new mail came. The mail is above. Apply what changes your result. " +
        "Then call SubAgentsReportResult again with all its fields.",
    }
  }
  // Bound path (or no lead and no direct mail): record, list only broadcasts.
  return { mailPath, workerId, broadcasts, unapplied: unappliedOf([...steer, ...direct]) }
}

/**
 * Tool handler for `ReportResult`: records a sub-agent worker's final
 * summary/artifacts at the result path the supervisor injected via env, so
 * the lead can read it back with `AgentResult`.
 */
export default async function reportResult(ctx: TUIContext): Promise<TUIResult> {
  if (ctx.trigger.type !== "tool") {
    return {
      kind: "tool_result",
      content: "SubAgentsReportResult: unexpected trigger",
      is_error: true,
    }
  }

  const parsed = parseReportRequest(ctx.trigger.input)
  if (!parsed.ok) return { kind: "tool_result", content: parsed.error, is_error: true }

  const resultPath = ctx.env[ENV_RESULT_PATH]?.trim()
  if (!resultPath) {
    // A lead (or a non-worker context) called ReportResult. There is no sentinel
    // to write. Tell the caller plainly rather than failing silently.
    return {
      kind: "tool_result",
      content:
        "SubAgentsReportResult is the SUB-AGENT completion tool: it records the result of a sub-agent for its lead. " +
        "This session is not a sub-agent (no result path in the environment), so there is nothing to report. " +
        "If you are the lead, reply normally. To read the result of a finished sub-agent, use SubAgentsAgentResult.",
      is_error: true,
    }
  }

  // Pre-exit mail gate (S3 M2 option C): mail that came while this worker
  // prepared its final turn. It refuses (and shows all unread mail) on lead or
  // urgent mail, or a peer message to this worker. A peer broadcast never
  // refuses: the success reply lists it. `incomplete: true` and the bound path
  // record the ids that the worker did not see in `unapplied`.
  const leadSid = ctx.env[ENV_LEAD]?.trim()
  const workerId = ctx.env[ENV_ID]?.trim()
  const gate =
    leadSid && workerId
      ? runMailGate(
          mailboxPathFor(dirname(resultPath), leadSid),
          workerId,
          parsed.value.incomplete === true,
          ctx,
        )
      : undefined
  if (gate?.refusal) return fail(gate.refusal)

  // The lead's `expectArtifacts` contract, stamped by the spawn. A read-only
  // worker has no Write tool, so it hands the contracted files to us in
  // `deliverables` and we write them. Paths outside the contract are refused.
  const contract = parseContract(ctx.env[ENV_EXPECT_ARTIFACTS])
  const req = parsed.value
  const written: string[] = []
  if (req.deliverables && req.deliverables.length > 0) {
    const checked = checkDeliverables(req.deliverables, contract)
    if (!checked.ok) return fail(checked.error)
    const links = checked.value.filter((d) => isSymlink(d.path)).map((d) => d.path)
    if (links.length > 0) {
      return fail(
        `SubAgentsReportResult does not write through a symlink. These required paths are symlinks: ${links.join(", ")}. ` +
          "Nothing was written. Ask the lead for a path that is not a symlink, or set incomplete:true and put the content in summary.",
      )
    }
    const failure = writeAll(checked.value)
    if (failure) return fail(failure)
    for (const d of checked.value) written.push(d.path)
  }

  // Contract gate BEFORE the sentinel: a missing required file is an error the
  // worker can fix in the same run. With `incomplete: true` we record as usual.
  const missing = contract.filter((p) => !isContractedFilePresent(p))
  if (missing.length > 0 && !req.incomplete) {
    return fail(
      `The lead requires these files, and they are missing or empty: ${missing.join(", ")}. ` +
        "No result was recorded. Call SubAgentsReportResult again and pass each file in `deliverables` " +
        'as { "path": "<absolute path>", "content": "<full file text>" }. ' +
        "This works in every mode, also read-only. If you cannot make a file, set incomplete:true and give the reason in summary.",
    )
  }

  const artifacts = [...(req.artifacts ?? [])]
  for (const p of written) if (!artifacts.includes(p)) artifacts.push(p)
  const digest = buildDigest(
    { ...req, ...(artifacts.length > 0 ? { artifacts } : {}) },
    gate?.unapplied,
  )
  const json = serializeDigest(digest)

  try {
    // Atomic publish so the supervisor never reads a partial sentinel.
    writeAtomic(resultPath, json)
  } catch (e) {
    return {
      kind: "tool_result",
      content: `SubAgentsReportResult: failed to write the result sentinel to ${resultPath}: ${errText(e)}. As a fallback, write that JSON to the path yourself.`,
      is_error: true,
    }
  }

  // From here the worker does no more work (see `lib/reported.ts`).
  markReported(resultPath)
  startLoginSave(ctx.env)

  const writtenNote = written.length > 0 ? ` Wrote ${written.length} required file(s).` : ""
  const artifactNote = artifacts.length > 0 ? ` Recorded ${artifacts.length} artifact path(s).` : ""
  const stateNote = req.incomplete
    ? " Flagged INCOMPLETE: the lead will treat the work as unverified."
    : ""
  // R0: mark only the broadcasts that this reply shows, after the record.
  const listed = gate?.broadcasts ?? []
  if (gate && listed.length > 0) markShown(gate.mailPath, gate.workerId, listed)
  const listNote =
    listed.length > 0
      ? `\n\nThese broadcasts came before the result was recorded. They are for information only:\n${formatMailLines(listed)}`
      : ""
  return {
    kind: "tool_result",
    content:
      `Result recorded. Your deliverable has been handed back to the lead.${writtenNote}${artifactNote}${stateNote} ` +
      `You can stop now. Nothing else is required.${listNote}`,
  }
}
