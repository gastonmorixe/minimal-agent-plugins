/**
 * Display style slots of the autocomplete kit (spec S41).
 *
 * The overlay renderer reads its styles here. Every slot is plain text
 * until a plugin that uses the kit installs the CLI terminal kit from its
 * own `ui/setup.ts`: `styleSlots.install(ctx.tui.kit)`.
 *
 * @module ma-autocomplete-kit/style-slots
 */

import { createStyleSlots } from "@minimal-agent/core/plugin-api/utils/style-slots"

/** The style slots of the kit. */
export const slots = createStyleSlots()

/** Each menu reads the width of its host when it builds legacy lines. */
export function createMenuColumns() {
  let readColumns: (() => number) | undefined
  return {
    bind(read: () => number): void {
      readColumns = read
    },
    current(): number {
      const cols = readColumns?.()
      return cols && Number.isSafeInteger(cols) && cols > 0 ? cols : 100
    },
  }
}
