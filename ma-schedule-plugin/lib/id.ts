/**
 * Session-local schedule IDs.
 *
 * @module schedule/lib/id
 */

/** Accept either case for both sequential and legacy IDs. */
export function sameTaskId(a: string, b: string): boolean {
  return a.toUpperCase() === b.toUpperCase()
}

/** Recover from a missing or stale counter without reusing a live ID. */
export function nextTaskNumber(last: number, entries: readonly { id: string }[]): number {
  let highest = last
  for (const { id } of entries) {
    if (/^S[1-9]\d*$/.test(id)) highest = Math.max(highest, Number(id.slice(1)))
  }
  // A legacy lowercase ID can also look like a schedule number.
  let next = highest + 1
  while (Number.isSafeInteger(next) && entries.some(({ id }) => sameTaskId(id, `S${next}`))) next++
  return next
}
