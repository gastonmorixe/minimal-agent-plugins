/**
 * `turn.didEnd` and `turn.aborted`: a turn ends. The payload gives the result,
 * not the channel, because `turn.aborted` also carries an error.
 *
 * @module handlers/on_turn_end
 */

import { terminalStatus } from "../lib/runtime-holder.ts"

/**
 * Apply the event at once. The end of the work comes immediately after it, and
 * a result that comes later than that is lost.
 */
export default function onTurnEnd(payload: unknown): void {
  terminalStatus.send({ type: "turnEnd", payload })
}
