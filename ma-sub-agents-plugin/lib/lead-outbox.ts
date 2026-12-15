/**
 * The lead outbox: completion digests that wait for a lead model input.
 *
 * The supervisor tick pushes each digest here (S6 D1 step 5) and emits only a
 * short wake. The lead turn-attachment drain takes the digests at the next
 * user-message seam, so a digest reaches the model also on a host with no
 * `prompt.inject` listener (`-p`, web). Memory only: a lead restart loses the
 * digests that no seam took (S6 E10, E12).
 *
 * @module sub-agents/lib/lead-outbox
 */

const outbox = new Map<string, string[]>()

/** Add one digest text for `leadSid`. Blank text is ignored. */
export function pushDigest(leadSid: string, text: string): void {
  if (!leadSid || !text.trim()) return
  const list = outbox.get(leadSid)
  if (list) list.push(text)
  else outbox.set(leadSid, [text])
}

/** Remove and return all digests of `leadSid`, oldest first. */
export function takeDigests(leadSid: string): string[] {
  const list = outbox.get(leadSid)
  if (!list) return []
  outbox.delete(leadSid)
  return list
}

/** The count of digests that wait for `leadSid`. Changes nothing. */
export function pendingDigests(leadSid: string): number {
  return outbox.get(leadSid)?.length ?? 0
}

/** Test seam: forget all digests (or the digests of one lead). */
export function resetLeadOutbox(leadSid?: string): void {
  if (leadSid) outbox.delete(leadSid)
  else outbox.clear()
}
