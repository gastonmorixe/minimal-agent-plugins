/**
 * `editor.buffer.changed`: the user changed the text in the editor.
 *
 * @module handlers/on_editor_buffer_changed
 */

import { terminalStatus } from "../lib/runtime-holder.ts"

/** The user saw the result. The payload has private text, so it is not taken. */
export default function onEditorBufferChanged(): void {
  terminalStatus.send({ type: "edit" })
}
