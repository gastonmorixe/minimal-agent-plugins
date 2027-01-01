/**
 * Did this worker process record its result?
 *
 * The lead shows a worker as done when its result is recorded, but the process
 * can live for 30 s more, to save a login. It must do no more work in that
 * time: the `tool.willInvoke` hook denies each later tool, and the
 * `tool.didBatch` hook ends the run with no more model request.
 *
 * The key is the result path. A continue is a new process, so it starts with
 * no mark.
 *
 * @module sub-agents/lib/reported
 */

import { ENV_RESULT_PATH } from "./spawn.ts"

const reported = new Set<string>()

/** Record that the result at `resultPath` is written. */
export function markReported(resultPath: string): void {
  reported.add(resultPath)
}

/** True when the worker with this env recorded its result. Always false in a lead. */
export function hasReported(env: Readonly<Record<string, string | undefined>>): boolean {
  const path = env[ENV_RESULT_PATH]?.trim()
  return path ? reported.has(path) : false
}
