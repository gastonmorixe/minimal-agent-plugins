/**
 * `wait.didChange`: the agent starts or stops to wait for the user.
 *
 * @module handlers/on_wait_did_change
 */

import { fieldsOf } from "../lib/payload.ts"
import { terminalStatus } from "../lib/runtime-holder.ts"

/** Apply the event at once. A kind that is not known is permitted. */
export default function onWaitDidChange(payload: unknown): void {
  const { state, waitId, kind } = fieldsOf(payload)
  if ((state !== "open" && state !== "closed") || typeof waitId !== "string") return
  terminalStatus.send({
    type: "wait",
    state,
    waitId,
    kind: typeof kind === "string" ? kind : "",
  })
}
