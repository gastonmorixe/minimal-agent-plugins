import type { Completion } from "../../../ma-autocomplete-kit/src/completion.ts"
import { livenessLabel } from "../liveness.ts"
import { baseName } from "../render.ts"

import type { MentionOverlayState } from "./types.ts"

/** Share the legacy row order and focus without sending provider data to the editor. */
export function mentionCompletion(state: MentionOverlayState): Completion {
  const { items, selectedIndex: selected, maxRows } = state
  const rows = items.map(({ sid, slug, short, liveness, model, cwd }) => {
    const project = baseName(cwd.replaceAll("\\", "/"))
    const details = [livenessLabel(liveness), short === slug ? "" : short, model, project]
    return { id: sid, label: `@${slug}`, hint: details.filter(Boolean).join(" · ") }
  })
  const actions: Completion["actions"] = []
  if (rows.length) actions.push({ key: "Enter", verb: "mention + send" })
  actions.push({ key: "Esc", verb: "close" })
  if (rows.length) actions.push({ key: "Tab", verb: "complete" })
  if (rows.length > 1) actions.push({ key: "↑↓", verb: "select" })
  const empty = state.query ? "No matches" : "No peers available"
  return { title: "Mentions", rows, selected, actions, maxRows, ...(rows.length ? {} : { empty }) }
}
