/**
 * Terminal setup of the intercom plugin (spec S41). Only the CLI ui-loader
 * runs it. It fills the style slots from the CLI terminal kit.
 *
 * @module ui/setup
 */

import type { UiSetupContext } from "@minimal-agent/core/plugin-api/types/plugin"

import { bindColumns, slots } from "../lib/style-slots.ts"

/** Install the CLI terminal kit and bind the live width reader. */
export default function setup(ctx: UiSetupContext): void {
  bindColumns(() => ctx.tui?.columns)
  if (ctx.tui?.kit) slots.install(ctx.tui.kit)
  else slots.reset()
}
