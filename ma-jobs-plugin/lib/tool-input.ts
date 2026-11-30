/**
 * Input checks of the job tools. Each function gets the raw tool input and
 * gives the clean request, or a text that says what is wrong. Pure.
 *
 * @module lib/tool-input
 */

import { seqOf } from "./model.ts"

/** A clean request, or the text of the first fault. */
export type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string }

/** The most finished jobs that `JobStatus` lists. */
export const MAX_FINISHED_LISTED = 100
/** The default count of finished jobs that `JobStatus` lists. */
export const DEFAULT_FINISHED_LISTED = 10
/** The largest `setTimeout` delay: 2^31 - 1 ms. A larger value fires at once. */
export const MAX_TIMER_MS = 2_147_483_647
/** The default time of `JobWait`: 10 minutes. */
export const DEFAULT_WAIT_MS = 600_000

function fail(error: string): { ok: false; error: string } {
  return { ok: false, error }
}

function asObject(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
}

/** A whole number from a number or a numeric string, else `undefined`. */
function whole(v: unknown): number | undefined {
  const n = typeof v === "string" && /^\s*\d+\s*$/.test(v) ? Number(v) : v
  return typeof n === "number" && Number.isFinite(n) ? Math.floor(n) : undefined
}

/** Read an optional count. A bad value is a fault. */
function count(o: Record<string, unknown>, key: string): Parsed<number | undefined> {
  const v = o[key]
  if (v === undefined || v === null) return { ok: true, value: undefined }
  const n = whole(v)
  if (n === undefined || n < 0) return fail(`${key} must be a whole number, zero or more.`)
  return { ok: true, value: n }
}

/** Read a job id. `j7` has the right form. */
function jobIdOf(o: Record<string, unknown>, extra?: string): Parsed<string> {
  const v = o.id
  if (typeof v !== "string" || v.trim().length === 0) {
    return fail(`id is necessary. Give a job id, for example j7${extra ? `, or ${extra}` : ""}.`)
  }
  const id = v.trim()
  if (extra !== undefined && id === extra) return { ok: true, value: id }
  if (seqOf(id) === undefined) return fail(`"${id}" is not a job id. A job id looks like j7.`)
  return { ok: true, value: id }
}

/** The request of `JobStatus`. */
export interface StatusRequest {
  readonly id?: string
  /** The most finished jobs in the list. */
  readonly limit: number
}

/** Check the input of `JobStatus`. */
export function parseStatusInput(raw: unknown): Parsed<StatusRequest> {
  const o = asObject(raw)
  const limit = count(o, "limit")
  if (!limit.ok) return limit
  const n = Math.min(MAX_FINISHED_LISTED, limit.value ?? DEFAULT_FINISHED_LISTED)
  if (o.id === undefined || o.id === null || o.id === "") return { ok: true, value: { limit: n } }
  const id = jobIdOf(o)
  if (!id.ok) return id
  return { ok: true, value: { id: id.value, limit: n } }
}

/** The request of `JobOutput`. */
export interface OutputRequest {
  readonly id: string
  readonly tail?: number
  readonly head?: number
  readonly offset?: number
  readonly limit?: number
  readonly grep?: RegExp
  /** The byte cursor of an earlier read: only the output after it. */
  readonly since?: number
  /** Keep the ANSI codes. */
  readonly raw: boolean
  /** Read the stored final result, not the log. */
  readonly result: boolean
}

/** Check the input of `JobOutput`. */
export function parseOutputInput(raw: unknown): Parsed<OutputRequest> {
  const o = asObject(raw)
  const id = jobIdOf(o)
  if (!id.ok) return id
  const nums: Record<string, number | undefined> = {}
  for (const key of ["tail", "head", "offset", "limit", "since"]) {
    const n = count(o, key)
    if (!n.ok) return n
    nums[key] = n.value
  }
  const modes = [
    nums.tail !== undefined,
    nums.head !== undefined,
    nums.offset !== undefined || nums.limit !== undefined,
  ]
  if (modes.filter(Boolean).length > 1) {
    return fail("Give only one of: tail, head, or offset with limit.")
  }
  let grep: RegExp | undefined
  if (typeof o.grep === "string" && o.grep.length > 0) {
    try {
      grep = new RegExp(o.grep)
    } catch {
      return fail("grep is not a valid regular expression.")
    }
  }
  return {
    ok: true,
    value: {
      id: id.value,
      ...(nums.tail !== undefined ? { tail: nums.tail } : {}),
      ...(nums.head !== undefined ? { head: nums.head } : {}),
      ...(nums.offset !== undefined ? { offset: nums.offset } : {}),
      ...(nums.limit !== undefined ? { limit: nums.limit } : {}),
      ...(grep ? { grep } : {}),
      ...(nums.since !== undefined ? { since: nums.since } : {}),
      raw: o.raw === true,
      result: o.result === true,
    },
  }
}

/** The request of `JobStop`. `id` is `all` to stop every running job. */
export interface StopRequest {
  readonly id: string
  readonly reason: string
}

/** The stop reason when the model gives none. */
export const DEFAULT_STOP_REASON = "stopped by request"

/** Check the input of `JobStop`. */
export function parseStopInput(raw: unknown): Parsed<StopRequest> {
  const o = asObject(raw)
  const id = jobIdOf(o, "all")
  if (!id.ok) return id
  const reason =
    typeof o.reason === "string" && o.reason.trim().length > 0
      ? o.reason.trim().slice(0, 200)
      : DEFAULT_STOP_REASON
  return { ok: true, value: { id: id.value, reason } }
}

/** The request of `JobWait`. */
export interface WaitRequest {
  readonly id: string
  readonly timeoutMs: number
}

/** Check the input of `JobWait`. A time of zero checks once and does not wait. */
export function parseWaitInput(raw: unknown): Parsed<WaitRequest> {
  const o = asObject(raw)
  const id = jobIdOf(o)
  if (!id.ok) return id
  const t = count(o, "timeoutMs")
  if (!t.ok) return t
  return {
    ok: true,
    value: { id: id.value, timeoutMs: Math.min(MAX_TIMER_MS, t.value ?? DEFAULT_WAIT_MS) },
  }
}
