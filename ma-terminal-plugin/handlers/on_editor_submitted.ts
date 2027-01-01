/**
 * `editor.submitted`: the user submitted a line.
 *
 * @module handlers/on_editor_submitted
 */

import { terminalStatus } from "../lib/runtime-holder.ts"

/** The user saw the result. The payload has private text, so it is not taken. */
export default function onEditorSubmitted(): void {
  terminalStatus.send({ type: "submit" })
}
