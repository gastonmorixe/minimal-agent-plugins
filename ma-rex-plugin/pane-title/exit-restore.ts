/**
 * The work at the exit of the process: set the previous name of the pane again.
 *
 * It runs in an `exit` listener, so all of it is synchronous.
 *
 * @module rex/pane-title/exit-restore
 */

import type { RexCli } from "../lib/rex-cli.ts"

import type { PaneNames, RecordStore } from "./record.ts"

/** The limit for both calls together. */
export const EXIT_LIMIT_MS = 500

/**
 * Restore the name if the label is still ours and this process owns the
 * record. `memory` is for the case where the record file could not be written.
 * The record stays if `rex` fails, or if the exit stopped a rename that the
 * server can still do. The next start in this pane then repairs the name.
 */
export function restoreAtExit(
  cli: RexCli,
  store: RecordStore,
  memory: PaneNames | undefined,
  limitMs: number = EXIT_LIMIT_MS,
): void {
  const deadline = performance.now() + limitMs
  const stoppedRename = cli.killRunning()
  const disk = store.read()
  if (disk.kind === "found" && !store.isSelf(disk.owner)) return
  const names = disk.kind === "found" ? disk.names : memory
  if (names === undefined) return
  const view = cli.inspectSync(deadline - performance.now())
  if (!view.ok) return
  const { label } = view.value
  if (names.written.includes(label) && label !== names.before) {
    const left = deadline - performance.now()
    if (left < 1 || !cli.renameSync(names.before, left).ok) return
  }
  if (!stoppedRename) store.remove()
}
