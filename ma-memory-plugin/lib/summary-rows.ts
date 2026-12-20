/**
 * Text of the TUI rows of the background summary job (SPEC 5.5). Pure: no
 * I/O. The job sends each row on the `notification.emit` channel when
 * `plugins.memory.summary.showRows` is true.
 *
 * @module memory/lib/summary-rows
 */

import type { LlmForkResult } from "./host-types.ts"

/** Channel of a row. */
export const ROW_CHANNEL = "notification.emit"

/** `source` tag of each row payload. */
export const ROW_SOURCE = "memory-summary"

/** Title of the row block. */
export const ROW_TITLE = "memory summary"

/** Prefix of each row text. */
const ROW_PREFIX = "memory summary: "

/** Tail of the row when the chain has no slug after the failed one. */
const NO_NEXT_SLUG = "no next slug"

/** Text of the busy row: a fork of this session already runs. */
const BUSY_TEXT = "cold-fork busy, retry at next idle"

/** Payload of one row on {@link ROW_CHANNEL}. */
export interface SummaryRowPayload {
  source: typeof ROW_SOURCE
  text: string
  block: { title: string; info: string; color: "dim" }
}

const NUM = new Intl.NumberFormat("en-US")

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  return `${(bytes / 1024).toFixed(1)} KB`
}

/** Build the payload of one row from the part after the prefix. */
export function rowPayload(info: string): SummaryRowPayload {
  return {
    source: ROW_SOURCE,
    text: `${ROW_PREFIX}${info}`,
    block: { title: ROW_TITLE, info, color: "dim" },
  }
}

/** Row before the fork call. */
export function forkStartedRow(scope: string, entries: number, bytes: number): SummaryRowPayload {
  return rowPayload(`cold-fork started, ${scope} scope, ${entries} entries, ${sizeText(bytes)}`)
}

/** Row after a fork that wrote the summary. */
export function forkDoneRow(res: LlmForkResult): SummaryRowPayload {
  const u = res.usage
  const cost = res.costUsd === undefined ? "$?" : `$${res.costUsd.toFixed(4)}`
  const parts = [
    `${(res.durationMs / 1000).toFixed(1)} s`,
    `in ${NUM.format(u?.inputTokens ?? 0)}`,
    `cache read ${NUM.format(u?.cacheReadTokens ?? 0)}`,
    `cache write ${NUM.format(u?.cacheCreationTokens ?? 0)}`,
    `out ${NUM.format(u?.outputTokens ?? 0)}`,
    cost,
  ]
  return rowPayload(`cold-fork done, ${parts.join(", ")}`)
}

/** Row after a fork that did not write. `next` is the next slug of the chain. */
export function forkFailedRow(label: string, next: string | undefined): SummaryRowPayload {
  const tail = next ? `next: ${next}` : NO_NEXT_SLUG
  return rowPayload(`cold-fork failed (${label}), ${tail}`)
}

/** Row when the core gives `busy`. */
export function forkBusyRow(): SummaryRowPayload {
  return rowPayload(BUSY_TEXT)
}
