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

import type { SocketFetch } from "./client.ts"
import { isCaptureTimeoutBody } from "./client.ts"
import { isErrorBody, screenshotAttachments, summarize } from "./render.ts"
import {
  DEFAULT_WAIT_POLL_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  type PathContext,
  type Route,
  validateToolInput,
} from "./routes.ts"
import type { ToolAttachment } from "./types.ts"

/** Pattern matching a full ref token such as `$prev.el` or `$0.matches[0].el`. */
const EXACT_REF_RE = /^\$(prev|\d+)((?:\.[A-Za-z_]\w*|\[\d+\])*)$/

/** Pattern matching embedded ref tokens inside a larger string. */
const EMBEDDED_REF_RE = /\$(prev|\d+)((?:\.[A-Za-z_]\w*|\[\d+\])*)/g

/** Segment parser for `.prop` and `[index]` path tokens. */
const SEGMENT_RE = /\.([A-Za-z_]\w*)|\[(\d+)\]/g

/** Prototype-chain keys blocked during ref path traversal. */
const BLOCKED_KEYS = new Set(["__proto__", "constructor", "prototype"])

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
 * Resolve a `$prev...` or `$N...` path against prior step bodies.
 *
 * @param results - Raw daemon response bodies from prior completed steps.
 * @param expr - Full reference expression, e.g. `$prev.matches[0].el`.
 */
export function resolveRefPath(results: readonly unknown[], expr: string): ResolveResult {
  const m = EXACT_REF_RE.exec(expr)
  if (!m) return { ok: false, error: `invalid ref '${expr}'` }

  const anchor = m[1]
  const idx = anchor === "prev" ? results.length - 1 : Number(anchor)
  if (!Number.isInteger(idx) || idx < 0 || idx >= results.length) {
    return {
      ok: false,
      error: `unresolved ref '${expr}' (no step at index ${idx})`,
    }
  }

  let cur: unknown = results[idx]
  const tail = m[2] ?? ""
  SEGMENT_RE.lastIndex = 0
  let seg = SEGMENT_RE.exec(tail)
  while (seg !== null) {
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return { ok: false, error: `unresolved ref '${expr}'` }
    }
    if (seg[1] !== undefined) {
      const key = seg[1]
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

/** Recursively resolve ref tokens inside a step parameter value. */
function resolveValue(value: unknown, results: readonly unknown[]): ResolveResult {
  if (typeof value === "string") {
    if (EXACT_REF_RE.test(value)) {
      return resolveRefPath(results, value)
    }
    if (!value.includes("$")) return { ok: true, value }
    let err: string | null = null
    const replaced = value.replace(EMBEDDED_REF_RE, (full) => {
      if (err !== null) return full
      const r = resolveRefPath(results, full)
      if (!r.ok) {
        err = r.error
        return full
      }
      return String(r.value)
    })
    if (err !== null) return { ok: false, error: err }
    return { ok: true, value: replaced }
  }

  if (Array.isArray(value)) {
    const out: unknown[] = []
    for (const item of value) {
      const r = resolveValue(item, results)
      if (!r.ok) return r
      out.push(r.value)
    }
    return { ok: true, value: out }
  }

  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const r = resolveValue(v, results)
      if (!r.ok) return r
      out[k] = r.value
    }
    return { ok: true, value: out }
  }

  return { ok: true, value }
}

/**
 * Resolve all `$prev` / `$N` references in a single `batch` step object.
 *
 * Also supports shorthand `ref` (mapped into `el` when `el` is not set).
 */
export function resolveStepRefs(
  step: Record<string, unknown>,
  results: readonly unknown[],
): { ok: true; resolved: Record<string, unknown> } | { ok: false; error: string } {
  const r = resolveValue(step, results)
  if (!r.ok) return r
  const resolved = { ...(r.value as Record<string, unknown>) }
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
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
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
    "includeMenuBar",
  ]) {
    if (body[k] !== undefined) out[k] = body[k]
  }
  return out
}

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

function pickCandidateWindows(
  body: Record<string, unknown>,
  resBody: unknown,
): Record<string, unknown>[] {
  const rec = asRecord(resBody)
  const raw = rec?.windows
  if (!Array.isArray(raw)) return []
  const wins = raw.map(asRecord).filter((w): w is Record<string, unknown> => w !== null)
  if (typeof body.windowId === "number") {
    return wins.filter((w) => w.windowId === body.windowId)
  }
  if (typeof body.el === "string") {
    return wins.filter((w) => w.el === body.el)
  }
  return wins
}

/**
 * Poll Swift AX routes from TypeScript until a condition holds or `timeoutMs`
 * expires. Never sleeps on the Swift daemon queue.
 */
export async function executeWait(
  body: Record<string, unknown>,
  deps: OrchestratorDeps,
): Promise<WaitOutcome> {
  const cond = body.for as "element" | "gone" | "title" | "focused"
  const timeoutMs = typeof body.timeoutMs === "number" ? body.timeoutMs : DEFAULT_WAIT_TIMEOUT_MS
  const pollMs = typeof body.pollMs === "number" ? body.pollMs : DEFAULT_WAIT_POLL_MS
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? abortableSleep
  const signal = deps.signal

  const startedAt = now()
  const deadline = startedAt + timeoutMs
  let polls = 0
  let initialTitle: string | undefined
  let initialFocusSig: string | undefined

  while (true) {
    if (signal?.aborted) return { kind: "aborted" }
    polls += 1

    if (cond === "element" || cond === "gone") {
      const res = await deps.socketFetch(
        "find",
        buildFindFilter(body),
        signal ? { signal } : undefined,
      )
      if (!isErrorBody(res.status, res.body)) {
        const rec = asRecord(res.body)
        const matches = Array.isArray(rec?.matches) ? rec.matches : []
        const waitedMs = Math.max(0, now() - startedAt)
        if (cond === "element" && matches.length > 0) {
          const first = asRecord(matches[0])
          return {
            kind: "done",
            status: 200,
            isError: false,
            body: {
              ok: true,
              for: cond,
              waitedMs,
              polls,
              count: typeof rec?.count === "number" ? rec.count : matches.length,
              matches,
              ...(typeof first?.el === "string" ? { el: first.el } : {}),
            },
          }
        }
        if (cond === "gone" && matches.length === 0) {
          return {
            kind: "done",
            status: 200,
            isError: false,
            body: { ok: true, for: cond, waitedMs, polls, count: 0 },
          }
        }
      }
    } else if (cond === "title") {
      const winFilter: Record<string, unknown> = {}
      if (body.pid !== undefined) winFilter.pid = body.pid
      if (body.bundleId !== undefined) winFilter.bundleId = body.bundleId
      const res = await deps.socketFetch("windows", winFilter, signal ? { signal } : undefined)
      if (!isErrorBody(res.status, res.body)) {
        const wins = pickCandidateWindows(body, res.body)
        const waitedMs = Math.max(0, now() - startedAt)
        if (typeof body.title === "string" && body.title.length > 0) {
          const needle = body.title.toLowerCase()
          const hit = wins.find(
            (w) => typeof w.title === "string" && w.title.toLowerCase().includes(needle),
          )
          if (hit) {
            return {
              kind: "done",
              status: 200,
              isError: false,
              body: {
                ok: true,
                for: cond,
                waitedMs,
                polls,
                title: hit.title,
                ...(hit.windowId !== undefined ? { windowId: hit.windowId } : {}),
                ...(typeof hit.el === "string" ? { el: hit.el } : {}),
                window: hit,
              },
            }
          }
        } else {
          const first = wins[0]
          const curTitle = typeof first?.title === "string" ? first.title : ""
          if (initialTitle === undefined) {
            initialTitle = curTitle
          } else if (curTitle !== initialTitle && curTitle.length > 0) {
            return {
              kind: "done",
              status: 200,
              isError: false,
              body: {
                ok: true,
                for: cond,
                waitedMs,
                polls,
                title: curTitle,
                ...(first?.windowId !== undefined ? { windowId: first.windowId } : {}),
                ...(typeof first?.el === "string" ? { el: first.el } : {}),
                ...(first ? { window: first } : {}),
              },
            }
          }
        }
      }
    } else if (cond === "focused") {
      const res = await deps.socketFetch("focused", {}, signal ? { signal } : undefined)
      if (!isErrorBody(res.status, res.body)) {
        const rec = asRecord(res.body)
        const elRec = asRecord(rec?.element) ?? rec
        const waitedMs = Math.max(0, now() - startedAt)
        if (hasFocusedFilter(body)) {
          if (elRec && matchesFocusedFilter(elRec, body)) {
            return {
              kind: "done",
              status: 200,
              isError: false,
              body: {
                ok: true,
                for: cond,
                waitedMs,
                polls,
                ...(typeof elRec.el === "string" ? { el: elRec.el } : {}),
                element: elRec,
              },
            }
          }
        } else {
          const sig = focusedSignature(elRec)
          if (initialFocusSig === undefined) {
            initialFocusSig = sig
          } else if (sig !== initialFocusSig) {
            return {
              kind: "done",
              status: 200,
              isError: false,
              body: {
                ok: true,
                for: cond,
                waitedMs,
                polls,
                ...(typeof elRec?.el === "string" ? { el: elRec.el } : {}),
                ...(elRec ? { element: elRec } : {}),
              },
            }
          }
        }
      }
    }

    const remaining = deadline - now()
    if (remaining <= 0) {
      const waitedMs = Math.max(0, now() - startedAt)
      return {
        kind: "done",
        status: 200,
        isError: true,
        body: {
          ok: false,
          error: `wait timed out after ${waitedMs}ms waiting for ${cond}`,
          for: cond,
          waitedMs,
          polls,
        },
      }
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
}

export type BatchOutcome =
  | {
      kind: "done"
      body: {
        ok: boolean
        completed: number
        total: number
        results: BatchStepSummary[]
        last: unknown
      }
      isError: boolean
      attachments: ToolAttachment[]
    }
  | { kind: "capture_timeout"; route: Route; body: unknown }
  | { kind: "aborted" }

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

function extractErrorText(body: unknown, status: number): string {
  const rec = asRecord(body)
  if (rec && typeof rec.error === "string") return rec.error
  return `status ${status}`
}

/**
 * Execute a validated `batch` sequence in order, resolving `$prev`/`$N` refs
 * between steps, forwarding screenshot attachments, and stopping on the first
 * error when `stopOnError` is true (the default).
 */
export async function executeBatch(
  body: Record<string, unknown>,
  deps: OrchestratorDeps,
): Promise<BatchOutcome> {
  const sequence = body.sequence as Record<string, unknown>[]
  const stopOnError = body.stopOnError !== false
  const rawBodies: unknown[] = []
  const results: BatchStepSummary[] = []
  const attachments: ToolAttachment[] = []
  let lastBody: unknown = null
  let failed = false

  for (let i = 0; i < sequence.length; i++) {
    if (deps.signal?.aborted) return { kind: "aborted" }

    const rawStep = sequence[i] as Record<string, unknown>
    const rawAction = typeof rawStep.action === "string" ? rawStep.action : "unknown"

    const resolved = resolveStepRefs(rawStep, rawBodies)
    if (!resolved.ok) {
      const errBody = { error: `step ${i} (${rawAction}): ${resolved.error}` }
      rawBodies.push(errBody)
      lastBody = errBody
      results.push({
        index: i,
        action: rawAction,
        ok: false,
        summary: resolved.error.slice(0, 80),
        error: errBody.error,
      })
      failed = true
      if (stopOnError) break
      continue
    }

    const v = validateToolInput(resolved.resolved, deps.paths)
    if (!v.ok || v.route === "batch") {
      const msg = !v.ok ? v.error : "nested batch is not allowed"
      const errBody = { error: `step ${i} (${rawAction}): ${msg}` }
      rawBodies.push(errBody)
      lastBody = errBody
      results.push({
        index: i,
        action: rawAction,
        ok: false,
        summary: msg.slice(0, 80),
        error: errBody.error,
      })
      failed = true
      if (stopOnError) break
      continue
    }

    let stepStatus = 200
    let stepBody: unknown
    let stepErr = false

    if (v.route === "wait") {
      const w = await executeWait(v.body, deps)
      if (w.kind === "aborted") return { kind: "aborted" }
      stepStatus = w.status
      stepBody = w.body
      stepErr = w.isError
    } else {
      const res = await deps.socketFetch(
        v.route,
        v.body,
        deps.signal ? { signal: deps.signal } : undefined,
      )
      if (isCaptureTimeoutBody(res.body)) {
        return { kind: "capture_timeout", route: v.route, body: res.body }
      }
      stepStatus = res.status
      stepBody = res.body
      stepErr = isErrorBody(res.status, res.body)
    }

    rawBodies.push(stepBody)
    lastBody = stepBody

    if (!stepErr && v.route === "screenshot") {
      attachments.push(...screenshotAttachments(stepBody, deps.readFile))
    }

    const el = !stepErr ? extractPrimaryEl(stepBody) : undefined
    results.push({
      index: i,
      action: v.route,
      ok: !stepErr,
      summary: summarize(v.route, stepBody),
      ...(stepErr ? { error: extractErrorText(stepBody, stepStatus) } : {}),
      ...(el !== undefined ? { el } : {}),
    })

    if (stepErr) {
      failed = true
      if (stopOnError) break
    }
  }

  return {
    kind: "done",
    isError: failed,
    attachments,
    body: {
      ok: !failed,
      completed: results.length,
      total: sequence.length,
      results,
      last: lastBody,
    },
  }
}
