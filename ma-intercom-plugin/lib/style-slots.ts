/**
 * Display style slots of the intercom plugin (spec S41).
 *
 * Headless code reads its display styles here. Every slot is plain text
 * until the CLI runs `ui/setup.ts`, which installs the terminal kit.
 *
 * @module lib/style-slots
 */

import { createStyleSlots } from "@minimal-agent/core/plugin-api/utils/style-slots"

/** The style slots of this plugin. */
export const slots = createStyleSlots()

let readColumns: (() => number | undefined) | undefined

/** Bind the host reader without taking a snapshot of the width. */
export function bindColumns(read: () => number | undefined): void {
  readColumns = read
}

/** Read the current width or use the plain intercom width. */
export function terminalCols(): number {
  const cols = readColumns?.()
  return cols !== undefined && Number.isSafeInteger(cols) && cols > 0 ? cols : 100
}
