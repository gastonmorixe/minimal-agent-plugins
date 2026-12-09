/**
 * `SpawnAgent` — delegate a unit of work to a background worker. Returns
 * immediately with a handle (the worker runs concurrently); never blocks the
 * lead's loop. Thin wrapper: validate → service → render.
 *
 * @module sub-agents/handlers/spawn_agent
 */

import { spawnToolsLine } from "../lib/content.ts"
import { serviceDepsFromCtx } from "../lib/handler-deps.ts"
import type { ToolAvailability, TUIContext, TUIResult } from "../lib/host-types.ts"
import { type PromptRender } from "../lib/prompts.ts"
import { renderSpawnDisplay } from "../lib/render.ts"
import { spawnAgent } from "../lib/service.ts"
import { ENV_RESULT_PATH } from "../lib/spawn.ts"
import { credentialFallbackText } from "../lib/stale-credential.ts"
import type { SubagentRecord } from "../lib/types.ts"
import { parseSpawnRequest } from "../lib/validate.ts"

/** Lead-only tool: hide from leaf sub-agents so workers do not spend tokens on unusable schemas. */
export const available: ToolAvailability = (ctx) => !ctx.env[ENV_RESULT_PATH]?.trim()

/**
 * The SPEC R13 line: one extra line when the mode clamp lowered the worker's
 * mode to the lead's live mode. Empty when nothing was lowered. The text lives
 * in `prompts/mode-lowered.tmpl.md`.
 */
function loweredLine(lowered: SubagentRecord["modeLowered"], render: PromptRender): string {
  if (!lowered) return ""
  return `\n${render("mode-lowered.tmpl.md", { from: lowered.from, to: lowered.to }).trim()}`
}

/**
 * The SPEC 6.4 line: one extra line when the worker runs on another provider
 * and got a derived profile without the provider parts. Text lives in
 * `prompts/provider-profile.tmpl.md`.
 */
function providerLine(p: SubagentRecord["profileProvider"], render: PromptRender): string {
  if (!p) return ""
  return `\n${render("provider-profile.tmpl.md", { lead: p.lead, worker: p.worker }).trim()}`
}

/**
 * One extra line when the lead credential name was stale and the worker got
 * the provider default. Text lives in `prompts/credential-fallback.tmpl.md`.
 */
function credentialLine(c: SubagentRecord["credentialFallback"], render: PromptRender): string {
  return c ? `\n${credentialFallbackText(c, render)}` : ""
}

/**
 * Tool handler for `SpawnAgent`: validates the delegation request, enforces
 * the nesting ban, provisions the worker session, and launches the
 * background sub-agent process.
 */
export default async function spawn(ctx: TUIContext): Promise<TUIResult> {
  if (ctx.trigger.type !== "tool") {
    return { kind: "tool_result", content: "SpawnAgent: unexpected trigger", is_error: true }
  }
  const parsed = parseSpawnRequest(ctx.trigger.input)
  if (!parsed.ok) return { kind: "tool_result", content: parsed.error, is_error: true }

  const deps = serviceDepsFromCtx(ctx)
  if (!deps) {
    return {
      kind: "tool_result",
      content: "SpawnAgent: no session id available. Cannot spawn.",
      is_error: true,
    }
  }

  const r = await spawnAgent(parsed.value, deps)
  if (!r.ok) return { kind: "tool_result", content: r.error, is_error: true }

  const rec = r.value
  const disp = renderSpawnDisplay(rec, true)
  const tools = spawnToolsLine(rec)
  const content =
    `Spawned ${rec.id} (${rec.type} · ${rec.model} · ${rec.isolation}, sid ${rec.sid}). ` +
    `Runs in background. A digest arrives between turns (pull full output with SubAgentsAgentResult ${rec.id}).` +
    (tools ? `\n${tools}` : "") +
    loweredLine(rec.modeLowered, deps.renderPrompt) +
    providerLine(rec.profileProvider, deps.renderPrompt) +
    credentialLine(rec.credentialFallback, deps.renderPrompt)
  return {
    kind: "tool_result",
    content,
    displayHeader: disp.header,
    display: disp.body,
    displayFooter: disp.footer,
  }
}
