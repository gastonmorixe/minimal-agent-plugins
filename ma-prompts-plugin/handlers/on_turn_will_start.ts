/**
 * Expand `&name` for the model at turn start (`turn.willStart`) or when
 * the loop takes a fresh queue batch (`prompt.willInject`).
 *
 * Chain shape. Payload is `{text: string}` (the raw buffer text the user
 * typed). Returning `{payload: {text}}` rewrites the model-facing content
 * without changing scrollback. Returning void is pass-through.
 *
 * Mirrors `ma-intercom-plugin/handlers/on_turn_will_start.ts`.
 *
 * @module handlers/on_turn_will_start
 */

import { loadPromptsConfig } from "../lib/config.ts"
import type { HookHandlerContext } from "../lib/host-types.ts"
import { rewritePrompts } from "../lib/rewrite.ts"
import { defaultDeps, loadPrompts } from "../lib/store.ts"

interface TurnWillStartPayload {
  text: string
}

function isPayload(v: unknown): v is TurnWillStartPayload {
  if (!v || typeof v !== "object") return false
  return typeof (v as Record<string, unknown>).text === "string"
}

const handler = (
  payload: unknown,
  ctx: HookHandlerContext,
): { payload: TurnWillStartPayload } | void => {
  if (!isPayload(payload)) return

  const config = loadPromptsConfig()
  if (!config.enabled) return

  const spec = config.sigil
  if (!payload.text.includes(spec)) return

  const deps = defaultDeps(ctx.env, ctx.cwd, config.projectScope, {
    maxBodyBytes: config.maxBodyBytes,
    maxPrompts: config.maxPrompts,
  })
  const { prompts } = loadPrompts(deps)
  if (prompts.length === 0) return

  const sb = ctx.sideband
  let warned = false
  const rewritten = rewritePrompts(
    payload.text,
    prompts,
    (prompt, ref) => {
      if (sb?.ready) {
        return sb.render("prompt", {
          attrs: { name: prompt.slug, ref, scope: prompt.scope },
          body: sb.neutralize(prompt.body),
        })
      }
      if (!warned) {
        ctx.log?.warn("ma-prompts", "No sideband codec. Using plain prompt text.")
        warned = true
      }
      return prompt.body
    },
    sb?.ready ? sb.find(payload.text).map((node) => node.span) : [],
    spec,
  )
  if (rewritten === payload.text) return
  return { payload: { ...payload, text: rewritten } }
}

export default handler
