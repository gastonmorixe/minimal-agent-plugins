/**
 * Terminal setup of the prompts plugin (spec S41). Only the CLI ui-loader
 * runs it. It fills the autocomplete kit's style slots from the CLI
 * terminal kit, so the `@` menu overlay paints with the host styles.
 *
 * @module ui/setup
 */

import type { UiSetupContext } from "@minimal-agent/core/plugin-api/types/plugin"

import { styleSlots } from "../../ma-autocomplete-kit/src/index.ts"
import { promptLabel } from "../handlers/display.ts"

interface PromptUiContext extends UiSetupContext {
  chips?: { register(spec: { kind: string; label: typeof promptLabel }): () => void }
}

/** Install the menu styles and the label for saved prompts in session replay. */
export default function setup(ctx: PromptUiContext): void {
  styleSlots.install(ctx.tui.kit)
  ctx.chips?.register({ kind: "prompt", label: promptLabel })
}
