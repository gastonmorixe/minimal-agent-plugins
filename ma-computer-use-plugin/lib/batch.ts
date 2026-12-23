/**
 * TS-side orchestration for `wait` (non-blocking condition polling over Swift AX
 * routes) and `batch` (multi-step execution with `$prev` / `$N` ref chaining and
 * screenshot attachment forwarding).
 *
 * Neither action blocks Swift's serial `HTTPServer.work` queue: `wait` sleeps
 * in TypeScript between short daemon requests, and `batch` runs `ensureDaemon`
 * once in `handlers/computer.ts` before executing its steps in order.
 *
 * @module lib/batch
 */

import type { DaemonResponse, SocketFetch } from "./client.ts"
import { HelperTimeoutError, isCaptureTimeoutBody } from "./client.ts"
import { errorBody, isErrorBody, screenshotImage, summarize, withoutBase64 } from "./render.ts"
import {
  BLOCKED_KEYS,
  DEFAULT_WAIT_POLL_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  isMutatingRequest,
  type PathContext,
  type Route,
  validateToolInput,
} from "./routes.ts"
import type { ToolAttachment } from "./types.ts"

/** Pattern matching a full ref token such as `$prev.el` or `$0.matches[0].el`. */
const EXACT_REF_RE = /^\$(prev|\d+)((?:\.[A-Za-z_]\w*|\[\d+\])*)$/

/**
 * The only step fields that can hold a ref (H-01). All other fields, for
 * example `text`, `value` and `title`, keep their literal text.
 */
const REF_FIELDS = ["el", "ref", "windowId", "pid", "x", "y", "toX", "toY"] as const

/** Segment parser for `.prop` and `[index]` path tokens. */
const SEGMENT_RE = /\.([A-Za-z_]\w*)|\[(\d+)\]/g

/** The place of a failed step in the prior bodies. A ref to it always fails (H-02). */
const FAILED_STEP = Symbol("failed step")

/** The maximum images of one `batch` result (H-08). */
const MAX_BATCH_IMAGES = 3

export interface ResolveOk {
  ok: true
  value: unknown
}
export interface ResolveErr {
  ok: false
  error: string
}
export type ResolveResult = ResolveOk | ResolveErr

/**
 * The computed `center` of a body part with `bbox: [x, y, w, h]`: `x + w/2`
 * and `y + h/2`. Null when a value is missing or the area is zero.
 */
function centerOf(part: unknown): [number, number] | null {
  const bbox = asRecord(part)?.bbox
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every(Number.isFinite)) return null
  const [x, y, w, h] = bbox as [number, number, number, number]
  return w > 0 && h > 0 ? [x + w / 2, y + h / 2] : null
}

/** The part of a body that a short `$prev.center` reads, in the order of `$prev.el`. */
function primaryBox(body: unknown): unknown {
  const rec = asRecord(body)
  if (!rec || rec.bbox !== undefined) return body
  return asRecord(rec.element) ?? (Array.isArray(rec.matches) ? rec.matches[0] : body)
}

/** The step index of a ref. */
function refIndex(anchor: string | undefined, stepCount: number): number {
  return anchor === "prev" ? stepCount - 1 : Number(anchor)
}

/** The last step that can move the UI. Coordinates from an older step are not safe. */
export interface MovingStep {
  index: number
  action: string
}

/** A ref path that reads coordinates. */
const COORDINATE_RE = /\.(?:center|bbox)(?![A-Za-z0-9_])/

/**
 * Resolve a `$prev...` or `$N...` path against prior step bodies.
 *
 * @param results - Raw daemon response bodies from prior completed steps.
 * @param expr - Full reference expression, e.g. `$prev.matches[0].el`.
 * @param moved - The last step that can move the UI. A `center` or `bbox`
 *   from a step before it fails, because a click there can hit a wrong element.
 */
export function resolveRefPath(
  results: readonly unknown[],
  expr: string,
  moved?: MovingStep,
): ResolveResult {
  const m = EXACT_REF_RE.exec(expr)
  if (!m) return { ok: false, error: `invalid ref '${expr}'` }

  const anchor = m[1]
  const idx = refIndex(anchor, results.length)
  if (!Number.isInteger(idx) || idx < 0 || idx >= results.length) {
    return {
      ok: false,
      error: `unresolved ref '${expr}' (no step at index ${idx})`,
    }
  }

  if (results[idx] === FAILED_STEP) {
    return { ok: false, error: `unresolved ref '${expr}' (step ${idx} failed)` }
  }

  if (moved && moved.index > idx && COORDINATE_RE.test(m[2] ?? "")) {
    return {
      ok: false,
      error: `unresolved ref '${expr}' (step ${moved.index} (${moved.action}) possibly moved the UI after step ${idx}). Run \`find\` again first.`,
    }
  }

  if (m[2] === ".el") {
    const el = extractPrimaryEl(results[idx])
    if (el !== undefined) return { ok: true, value: el }
  }

  const tail = m[2] ?? ""
  let cur: unknown = tail.startsWith(".center") ? primaryBox(results[idx]) : results[idx]
  SEGMENT_RE.lastIndex = 0
  let seg = SEGMENT_RE.exec(tail)
  while (seg !== null) {
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return { ok: false, error: `unresolved ref '${expr}'` }
    }
    if (seg[1] !== undefined) {
      const key = seg[1]
      if (key === "center" && !Object.hasOwn(cur, key)) {
        const center = centerOf(cur)
        if (!center) {
          return { ok: false, error: `unresolved ref '${expr}' (no bbox with an area)` }
        }
        cur = center
        seg = SEGMENT_RE.exec(tail)
        continue
      }
      if (BLOCKED_KEYS.has(key) || !Object.hasOwn(cur as object, key)) {
        return { ok: false, error: `unresolved ref '${expr}' (missing '${key}')` }
      }
      cur = (cur as Record<string, unknown>)[key]
    } else if (seg[2] !== undefined) {
      const arrIdx = Number(seg[2])
      if (!Array.isArray(cur) || arrIdx < 0 || arrIdx >= cur.length) {
        return { ok: false, error: `unresolved ref '${expr}' (index ${arrIdx} out of bounds)` }
      }
      cur = cur[arrIdx]
    }
    seg = SEGMENT_RE.exec(tail)
  }

  if (cur === undefined) {
    return { ok: false, error: `unresolved ref '${expr}'` }
  }
  return { ok: true, value: cur }
}

/**
 * Resolve the `$prev` / `$N` references of a single `batch` step object.
 *
 * Only a {@link REF_FIELDS} value that is one full ref token resolves. Also
 * supports shorthand `ref` (mapped into `el` when `el` is not set).
 */
export function resolveStepRefs(
  step: Record<string, unknown>,
  results: readonly unknown[],
  moved?: MovingStep,
): { ok: true; resolved: Record<string, unknown> } | { ok: false; error: string } {
  if (step.ref !== undefined && step.ref !== null && typeof step.ref !== "string") {
    return { ok: false, error: "ref: must be a string" }
  }
  const resolved = { ...step }
  for (const field of REF_FIELDS) {
    const value = resolved[field]
    if (typeof value !== "string" || !value.startsWith("$")) continue
    const r = resolveRefPath(results, value, moved)
    if (!r.ok) return { ok: false, error: `${field}: ${r.error}` }
    if (typeof r.value !== "string" && typeof r.value !== "number") {
      return { ok: false, error: `${field}: ref '${value}' does not give a string or a number` }
    }
    resolved[field] = r.value
  }
  if (resolved.ref !== undefined) {
    if (resolved.el === undefined && typeof resolved.ref === "string") {
      resolved.el = resolved.ref
    }
    delete resolved.ref
  }
  return { ok: true, resolved }
}

/** Abort-aware sleep used by `wait` polling. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("aborted"))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error("aborted"))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export interface OrchestratorDeps {
  socketFetch: SocketFetch
  signal?: AbortSignal
  paths?: PathContext
  readFile?: (path: string) => Uint8Array
  /** The default screenshot folder of the helper. */
  shotDir?: string
  /** Monotonic clock in ms. Default: `performance.now`. */
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** The end of the call budget, on the `now` clock. Default: no limit. */
  deadline?: number
}

export type WaitOutcome =
  | { kind: "done"; status: number; body: Record<string, unknown>; isError: boolean }
  | { kind: "aborted" }

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null
}

function buildFindFilter(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of [
    "role",
    "title",
    "identifier",
    "valueContains",
    "pid",
    "bundleId",
    "windowId",
    "el",
    "limit",
  ]) {
    if (body[k] !== undefined) out[k] = body[k]
  }
  return out
}

/** The value that the helper gives for a secure field (`SecureField.redacted` in Swift). */
const REDACTED_VALUE = "[redacted]"

function matchesFocusedFilter(
  el: Record<string, unknown>,
  filter: Record<string, unknown>,
): boolean {
  if (typeof filter.role === "string" && el.role !== filter.role) return false
  if (typeof filter.identifier === "string" && el.id !== filter.identifier) return false
  if (typeof filter.pid === "number" && el.pid !== filter.pid) return false
  if (typeof filter.title === "string") {
    const t = typeof el.title === "string" ? el.title.toLowerCase() : ""
    if (!t.includes(filter.title.toLowerCase())) return false
  }
  if (typeof filter.valueContains === "string") {
    // Not the text of the field, so no text can match it.
    if (el.value === REDACTED_VALUE) return false
    const v = typeof el.value === "string" ? el.value.toLowerCase() : ""
    if (!v.includes(filter.valueContains.toLowerCase())) return false
  }
  return true
}

function focusedSignature(el: Record<string, unknown> | null): string {
  if (!el) return ""
  return JSON.stringify([el.role ?? "", el.title ?? "", el.id ?? "", el.value ?? "", el.pid ?? ""])
}

function hasFocusedFilter(body: Record<string, unknown>): boolean {
  return (
    typeof body.role === "string" ||
    typeof body.title === "string" ||
    typeof body.identifier === "string" ||
    typeof body.valueContains === "string" ||
    typeof body.pid === "number"
  )
}

function windowList(resBody: unknown): Record<string, unknown>[] {
  const raw = asRecord(resBody)?.windows
  if (!Array.isArray(raw)) return []
  return raw.map(asRecord).filter((w): w is Record<string, unknown> => w !== null)
}

function pickCandidateWindows(
  body: Record<string, unknown>,
  resBody: unknown,
): Record<string, unknown>[] {
  const wins = windowList(resBody)
  return typeof body.windowId === "number" ? wins.filter((w) => w.windowId === body.windowId) : wins
}

/**
 * True when the window or the app of a `wait gone` does not exist, so its
 * elements are gone too. The helper gives "app not found" with no code. With no
 * target it means only that no app is in front now, and that is not proof.
 */
function isTargetGone(filter: Record<string, unknown>, resBody: unknown): boolean {
  const rec = asRecord(resBody)
  if (rec?.code === "target_gone") return true
  const named = ["pid", "bundleId", "windowId", "el"].some((k) => filter[k] !== undefined)
  return named && rec?.error === "app not found"
}

/** The shortest time limit of one `wait` poll request. */
const MIN_POLL_REQUEST_MS = 100

/** The `targets` limit of the owner lookup: larger than any real window count. */
const OWNER_LOOKUP_LIMIT = 10_000

/**
 * Poll Swift AX routes from TypeScript until a condition holds or `timeoutMs`
 * expires. Never sleeps on the Swift daemon queue.
 *
 * A 400 or 403 answer stops the wait at once: the same request always gives it
 * again. Each other error, also a poll with no answer, is transient: the wait
 * continues, and the timeout error includes the last one (H-04). 409, 429 and
 * 500 are transient because a UI that changes, the rate limit and a busy
 * helper can each give them for a short time.
 */
export async function executeWait(
  body: Record<string, unknown>,
  deps: OrchestratorDeps,
): Promise<WaitOutcome> {
  const cond = body.for as "element" | "gone" | "title" | "focused"
  const timeoutMs = typeof body.timeoutMs === "number" ? body.timeoutMs : DEFAULT_WAIT_TIMEOUT_MS
  const pollMs = typeof body.pollMs === "number" ? body.pollMs : DEFAULT_WAIT_POLL_MS
  const now = deps.now ?? (() => performance.now())
  const sleep = deps.sleep ?? abortableSleep
  const signal = deps.signal

  const startedAt = now()
  const deadline = Math.min(startedAt + timeoutMs, deps.deadline ?? Number.POSITIVE_INFINITY)
  let polls = 0
  let initialTitle: string | undefined
  let initialFocusSig: string | undefined
  let ownerPid: number | undefined
  const errors: { last?: string; fatal?: DaemonResponse } = {}

  const facts = (): Record<string, unknown> => ({
    for: cond,
    waitedMs: Math.max(0, Math.round(now() - startedAt)),
    polls,
  })
  const matched = (extra: Record<string, unknown>): WaitOutcome => ({
    kind: "done",
    status: 200,
    isError: false,
    body: { ok: true, ...facts(), ...extra },
  })
  const failed = (
    error: string,
    status = 200,
    extra: Record<string, unknown> = {},
  ): WaitOutcome => ({
    kind: "done",
    status,
    isError: true,
    body: { ok: false, error, ...facts(), ...extra },
  })

  /** Send one request. Null: no usable answer, and `errors` has the reason. */
  const request = async (
    route: Route,
    reqBody: Record<string, unknown>,
  ): Promise<DaemonResponse | null> => {
    let res: DaemonResponse
    try {
      res = await deps.socketFetch(route, reqBody, {
        timeoutMs: Math.max(MIN_POLL_REQUEST_MS, Math.ceil(deadline - now())),
        ...(signal ? { signal } : {}),
      })
    } catch (e) {
      errors.last =
        e instanceof HelperTimeoutError
          ? `the helper did not answer in ${e.timeoutMs} ms`
          : errorMessage(e)
      return null
    }
    if (!isErrorBody(res.status, res.body)) return res
    if (cond === "gone" && isTargetGone(body, res.body)) {
      return { status: 200, body: { matches: [] } }
    }
    errors.last = String(errorBody(res.status, res.body).error)
    if (res.status === 400 || res.status === 403) errors.fatal = res
    return null
  }

  while (true) {
    if (signal?.aborted) return { kind: "aborted" }
    polls += 1

    if (cond === "element" || cond === "gone") {
      const res = await request("find", buildFindFilter(body))
      if (res) {
        const rec = asRecord(res.body)
        const matches = Array.isArray(rec?.matches) ? rec.matches : []
        if (cond === "element" && matches.length > 0) {
          const first = asRecord(matches[0])
          return matched({
            count: typeof rec?.count === "number" ? rec.count : matches.length,
            matches,
            ...(typeof first?.el === "string" ? { el: first.el } : {}),
          })
        }
        if (cond === "gone" && matches.length === 0) {
          // A search that stopped early did not see each element: no proof.
          if (rec?.truncated !== true) return matched({ count: 0 })
          errors.last =
            "the search was truncated, so 0 matches is no proof. Use windowId. With valueContains, also use role: a password field cannot be checked."
        }
      }
    } else if (cond === "title") {
      // `windows` reads the front app when it gets no app. Find the app that
      // owns the window first, and keep its pid for all the polls.
      const needsOwner =
        typeof body.windowId === "number" && body.pid === undefined && body.bundleId === undefined
      if (needsOwner && ownerPid === undefined) {
        const res = await request("targets", { visibleOnly: false, limit: OWNER_LOOKUP_LIMIT })
        if (res) {
          const pid = pickCandidateWindows(body, res.body)[0]?.pid
          if (typeof pid !== "number") {
            return failed(
              `wait title: windowId ${body.windowId} is not in the window list. Use \`targets\` to get the window ids, or give pid or bundleId.`,
            )
          }
          ownerPid = pid
        }
      }
      const winFilter: Record<string, unknown> = {}
      const pid = body.pid ?? ownerPid
      if (pid !== undefined) winFilter.pid = pid
      if (body.bundleId !== undefined) winFilter.bundleId = body.bundleId
      const res = needsOwner && ownerPid === undefined ? null : await request("windows", winFilter)
      if (res) {
        const wins = pickCandidateWindows(body, res.body)
        let hit: Record<string, unknown> | undefined
        if (typeof body.title === "string" && body.title.length > 0) {
          const needle = body.title.toLowerCase()
          hit = wins.find(
            (w) => typeof w.title === "string" && w.title.toLowerCase().includes(needle),
          )
        } else {
          const first = wins[0]
          const curTitle = typeof first?.title === "string" ? first.title : ""
          if (initialTitle === undefined) initialTitle = curTitle
          else if (curTitle !== initialTitle && curTitle.length > 0) hit = first
        }
        if (hit) {
          return matched({
            title: hit.title,
            ...(hit.windowId !== undefined ? { windowId: hit.windowId } : {}),
            ...(typeof hit.el === "string" ? { el: hit.el } : {}),
            window: hit,
          })
        }
      }
    } else if (cond === "focused") {
      const res = await request("focused", {})
      if (res) {
        const rec = asRecord(res.body)
        const elRec = asRecord(rec?.element) ?? rec
        let hit = false
        if (hasFocusedFilter(body)) {
          hit = elRec !== null && matchesFocusedFilter(elRec, body)
        } else {
          const sig = focusedSignature(elRec)
          if (initialFocusSig === undefined) initialFocusSig = sig
          else hit = sig !== initialFocusSig
        }
        if (hit) {
          return matched({
            ...(typeof elRec?.el === "string" ? { el: elRec.el } : {}),
            ...(elRec ? { element: elRec } : {}),
          })
        }
      }
    }

    if (signal?.aborted) return { kind: "aborted" }
    if (errors.fatal) {
      const hint = asRecord(errors.fatal.body)?.hint
      return failed(
        errors.last ?? `status ${errors.fatal.status}`,
        errors.fatal.status,
        hint !== undefined ? { hint } : {},
      )
    }

    const remaining = deadline - now()
    if (remaining <= 0) {
      const last = errors.last === undefined ? "" : `. Last error: ${errors.last}`
      return failed(`wait timed out after ${facts().waitedMs}ms waiting for ${cond}${last}`)
    }

    try {
      await sleep(Math.min(pollMs, remaining), signal)
    } catch {
      if (signal?.aborted) return { kind: "aborted" }
      throw new Error("wait sleep interrupted")
    }
  }
}

export interface BatchStepSummary {
  index: number
  action: string
  ok: boolean
  summary: string
  error?: string
  el?: string
  /** The reason why the image of a screenshot is not attached (H-08). */
  imageWarning?: string
}

/** The model-facing body of a `batch` result. */
export interface BatchBody {
  ok: boolean
  completed: number
  total: number
  results: BatchStepSummary[]
  last: unknown
}

/** The steps that a stopped `batch` completed before it stopped. */
export interface BatchPartial {
  body: BatchBody
  attachments: ToolAttachment[]
}

export type BatchOutcome =
  | { kind: "done"; body: BatchBody; isError: boolean; attachments: ToolAttachment[] }
  | { kind: "capture_timeout"; route: Route; body: unknown; partial: BatchPartial }
  /** A request failed with no answer (for example a helper timeout). */
  | { kind: "failed"; error: unknown; partial: BatchPartial }
  /** The call budget was used before the next step. */
  | { kind: "budget"; partial: BatchPartial }
  | { kind: "aborted"; partial: BatchPartial }

function extractPrimaryEl(body: unknown): string | undefined {
  const rec = asRecord(body)
  if (!rec) return undefined
  if (typeof rec.el === "string") return rec.el
  const elObj = asRecord(rec.element)
  if (typeof elObj?.el === "string") return elObj.el
  if (Array.isArray(rec.matches) && rec.matches.length > 0) {
    const first = asRecord(rec.matches[0])
    if (typeof first?.el === "string") return first.el
  }
  return undefined
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/**
 * Execute a validated `batch` sequence in order, resolving `$prev`/`$N` refs
 * between steps, forwarding screenshot attachments, and stopping on the first
 * error when `stopOnError` is true (the default). Each outcome that is not
 * `done` also gives the steps that completed (H-03).
 */
export async function executeBatch(
  body: Record<string, unknown>,
  deps: OrchestratorDeps,
): Promise<BatchOutcome> {
  const sequence = body.sequence as Record<string, unknown>[]
  const stopOnError = body.stopOnError !== false
  const now = deps.now ?? (() => performance.now())
  const rawBodies: unknown[] = []
  const results: BatchStepSummary[] = []
  const attachments: ToolAttachment[] = []
  /** The step summary of each entry in `attachments`. */
  const imageSteps: BatchStepSummary[] = []
  let moved: MovingStep | undefined
  let lastBody: unknown = null
  let failed = false

  const bodyNow = (ok: boolean): BatchBody => ({
    ok,
    completed: results.length,
    total: sequence.length,
    results,
    last: lastBody,
  })
  const partial = (): BatchPartial => ({ body: bodyNow(false), attachments })
  /** Record a step that failed before the daemon gave a result. */
  const addFailure = (index: number, action: string, message: string): void => {
    results.push({
      index,
      action,
      ok: false,
      summary: message.slice(0, 80),
      error: `step ${index} (${action}): ${message}`,
    })
  }

  /** Add an image. Only the last images stay, and each other step gets a warning. */
  const addImage = (step: BatchStepSummary, image: ToolAttachment): void => {
    attachments.push(image)
    imageSteps.push(step)
    if (attachments.length <= MAX_BATCH_IMAGES) return
    attachments.shift()
    const dropped = imageSteps.shift()
    if (dropped) {
      dropped.imageWarning = `The image is not attached: a batch gives only the last ${MAX_BATCH_IMAGES} images.`
    }
  }

  for (let i = 0; i < sequence.length; i++) {
    if (deps.signal?.aborted) return { kind: "aborted", partial: partial() }
    if (deps.deadline !== undefined && now() >= deps.deadline) {
      return { kind: "budget", partial: partial() }
    }

    const rawStep = sequence[i] as Record<string, unknown>
    const rawAction = typeof rawStep.action === "string" ? rawStep.action : "unknown"

    const resolved = resolveStepRefs(rawStep, rawBodies, moved)
    const v = resolved.ok ? validateToolInput(resolved.resolved, deps.paths) : resolved
    if (!v.ok || v.route === "batch") {
      const msg = !v.ok ? v.error : "nested batch is not allowed"
      addFailure(i, rawAction, msg)
      lastBody = { error: `step ${i} (${rawAction}): ${msg}` }
      rawBodies.push(FAILED_STEP)
      failed = true
      if (stopOnError) break
      continue
    }

    let stepBody: unknown
    let stepErr = false

    try {
      if (v.route === "wait") {
        const w = await executeWait(v.body, deps)
        if (w.kind === "aborted") {
          addFailure(i, v.route, "canceled")
          return { kind: "aborted", partial: partial() }
        }
        stepBody = w.body
        stepErr = w.isError
      } else {
        // A failed request possibly moved the UI too.
        if (isMutatingRequest(v.route, v.body)) moved = { index: i, action: v.route }
        const res = await deps.socketFetch(
          v.route,
          v.body,
          deps.signal ? { signal: deps.signal } : undefined,
        )
        stepErr = isErrorBody(res.status, res.body)
        stepBody = stepErr ? errorBody(res.status, res.body) : res.body
        if (isCaptureTimeoutBody(res.body)) {
          addFailure(i, v.route, String(errorBody(res.status, res.body).error))
          return { kind: "capture_timeout", route: v.route, body: res.body, partial: partial() }
        }
      }
    } catch (error) {
      addFailure(i, v.route, "no answer from the helper")
      return deps.signal?.aborted
        ? { kind: "aborted", partial: partial() }
        : { kind: "failed", error, partial: partial() }
    }

    const shot =
      !stepErr && v.route === "screenshot"
        ? screenshotImage(
            stepBody,
            [v.body.outputDir, deps.shotDir].filter((d) => typeof d === "string"),
            deps.readFile,
          )
        : undefined
    lastBody = withoutBase64(stepBody)
    rawBodies.push(stepErr ? FAILED_STEP : lastBody)

    const el = !stepErr ? extractPrimaryEl(stepBody) : undefined
    const summary: BatchStepSummary = {
      index: i,
      action: v.route,
      ok: !stepErr,
      summary: summarize(v.route, stepBody),
      ...(stepErr ? { error: String(asRecord(stepBody)?.error) } : {}),
      ...(el !== undefined ? { el } : {}),
      ...(shot?.warning !== undefined ? { imageWarning: shot.warning } : {}),
    }
    results.push(summary)
    if (shot?.image) addImage(summary, shot.image)

    if (stepErr) {
      failed = true
      if (stopOnError) break
    }
  }

  return { kind: "done", isError: failed, attachments, body: bodyNow(!failed) }
}
