/**
 * `work.didChange`: the agent starts or ends its work.
 *
 * @module handlers/on_work_did_change
 */

import { fieldsOf } from "../lib/payload.ts"
import { terminalStatus } from "../lib/runtime-holder.ts"

/** Apply the event at once: it must not change its place among the events. */
export default function onWorkDidChange(payload: unknown): void {
  const { state, workId } = fieldsOf(payload)
  if ((state !== "active" && state !== "idle") || typeof workId !== "number") return
  terminalStatus.send({ type: "work", state, workId })
}
