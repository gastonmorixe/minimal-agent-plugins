/**
 * The render time of one live-area frame.
 *
 * This file is a copy of `lib/frame-now.ts` in `ma-background-plugin` and
 * `ma-schedule-plugin`. A plugin must not import another plugin, so each
 * plugin keeps its own copy. Keep the copies the same.
 *
 * @module sub-agents/lib/frame-now
 */

/**
 * The display time of this frame (epoch ms): the host `nowMs` when it gives
 * one, else `realNowMs` floored to the second. Use it for display text only
 * (clocks, blink frames, "N ago"). Keep `Date.now()` for logic.
 */
export function frameNow(ctx: { readonly nowMs?: number }, realNowMs: number = Date.now()): number {
  return ctx.nowMs ?? Math.floor(realNowMs / 1000) * 1000
}
