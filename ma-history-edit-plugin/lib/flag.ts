/**
 * The switch of the new rewind flow. The CLI has the same wish in
 * `src/repl-rewind-flag.ts`.
 */

/** The wish when the env variable is absent. */
export const REWIND_UX_DEFAULT: boolean = false

/** Tell if the user wants the new flow: `MINIMAL_AGENT_REWIND_UX` is `1` or `0`, else the default. */
export function rewindUxWish(env: Record<string, string | undefined> = process.env): boolean {
  const value = env.MINIMAL_AGENT_REWIND_UX
  if (value === "1") return true
  if (value === "0") return false
  return REWIND_UX_DEFAULT
}

/** Tell if the new flow runs: the wish, a CLI that draws the panel, and a core with `rewind`. */
export function rewindUxOn(
  facts: { panel?: number; hasRewind: boolean },
  env?: Record<string, string | undefined>,
): boolean {
  return rewindUxWish(env) && facts.panel === 1 && facts.hasRewind
}
