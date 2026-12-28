/**
 * Compare the tool call ids that Cursor sends.
 *
 * Use the raw wire ids. The id for the host is not good for a comparison: it
 * has replaced characters and a maximum length, so two calls can get one id.
 *
 * @module llm/providers/cursor/call-id
 */

function segments(id: string): string[] {
  return id.split(/[\r\n\0]+/).filter((segment) => segment.trim())
}

/**
 * True when two raw wire ids can name the same call. An id can have two
 * segments with a newline between them, and an event can have only the first
 * one. So all the segments that the two ids have must be equal.
 *
 * `call_A` is the same call as `call_A\nfc_1` and as `call_A\nfc_2`, but those
 * two are different calls. So keep the `moreSpecificCallId` of a call.
 */
export function sameCallId(a: string, b: string): boolean {
  const left = segments(a)
  const right = segments(b)
  const shared = Math.min(left.length, right.length)
  return shared > 0 && left.slice(0, shared).every((segment, i) => segment === right[i])
}

/**
 * Of two raw wire ids of one call, the one with more segments that have text.
 * Blank segments do not count, so no known segment is lost. `known` stays when
 * the two are equal. Use it only when `sameCallId` is true.
 */
export function moreSpecificCallId(known: string, next: string): string {
  return segments(next).length > segments(known).length ? next : known
}
