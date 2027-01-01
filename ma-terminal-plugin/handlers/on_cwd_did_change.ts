/**
 * `cwd.didChange`: a `cd` of the agent changed its directory.
 *
 * @module handlers/on_cwd_did_change
 */

import { fieldsOf } from "../lib/payload.ts"
import { terminalStatus } from "../lib/runtime-holder.ts"

/** Tell the terminal the new directory. */
export default function onCwdDidChange(payload: unknown): void {
  const { to } = fieldsOf(payload)
  if (typeof to !== "string") return
  terminalStatus.use((runtime) => runtime.changeDirectory(to))
}
