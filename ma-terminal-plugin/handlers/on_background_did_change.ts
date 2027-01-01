/**
 * `background.didChange`: the count of background items of one source.
 *
 * @module handlers/on_background_did_change
 */

import { fieldsOf } from "../lib/payload.ts"
import { terminalStatus } from "../lib/runtime-holder.ts"

/** Apply the event at once. */
export default function onBackgroundDidChange(payload: unknown): void {
  const { source, waking } = fieldsOf(payload)
  if (typeof source !== "string" || typeof waking !== "number") return
  terminalStatus.send({ type: "background", source, waking })
}
