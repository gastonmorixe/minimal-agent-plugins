/**
 * OpenCode Zen pricing in USD per 1M tokens, from the Zen docs. Live check
 * 2026-11-18 (87 ids: +gpt-6.2-sol, +gpt-6.2-astra, +hy4-flash-free;
 * -glm-5.3-flash-free, -minimax-m3.1-flash-free). The 2026-11-15 additions are priced from models.dev `opencode`.
 */
import type { MTokRate } from "./lib/host-types.ts"

const rate = (
  inputUSD: number,
  outputUSD: number,
  cacheReadUSD = 0,
  cacheWriteUSD = 0,
): MTokRate => ({
  inputUSD,
  outputUSD,
  cacheReadUSD,
  cacheWriteUSD,
  webSearchPerCallUSD: 0,
})

export const PRICING_OX_ALPHA_FREE = rate(0, 0)
export const PRICING_OPENCODE_ZEN_GENERIC = PRICING_OX_ALPHA_FREE

export const ZEN_PRICING: Record<string, MTokRate> = {
  // Base text rates from https://opencode.ai/inference/openai/v1/models (2026-12-30).
  // Astra uses the 30 minute cache write tier, like the other Astra entries.
  "gpt-6.3-astra": rate(8, 40, 0.4, 10),
  "claude-opus-5-6": rate(4, 20, 0.2, 5),
  "claude-sonnet-5-6": rate(2, 10, 0.1, 2.5),
  "muse-ember-1.1": rate(0.07, 0.35, 0.002),
  "glm-5.3-fast": rate(2.8, 8.8, 0.52),
  "kimi-k3.1-pro-fast": rate(4, 20, 0.4, 4),
  "kimi-k3.1-pro": rate(2, 10, 0.2, 2),
  "minimax-m3.1-flash": rate(0.15, 0.6, 0.015, 0.15),
  hy4: rate(0.834, 2.501, 0.042),
  "nemotron-3.5-super-vl": rate(0.15, 0.5, 0.02),
  "amazon-ergo-1.0": rate(1.1, 3.3, 0.033, 1.375),
  "qwen3.8-omni-flash": rate(0.113, 0.382, 0.014, 0.113),
  "gemini-4-neon": rate(3, 15, 0.15),
  "claude-fable-5": rate(10, 50, 1, 12.5),
  "claude-fable-5-1": rate(10, 50, 0.25, 12.5),
  "claude-fable-5-2": rate(8, 40, 0.2, 10),
  "claude-opus-5": rate(5, 25, 0.5, 6.25),
  "claude-opus-4-8": rate(5, 25, 0.5, 6.25),
  "claude-opus-4-7": rate(5, 25, 0.5, 6.25),
  "claude-opus-4-6": rate(5, 25, 0.5, 6.25),
  "claude-opus-4-5": rate(5, 25, 0.5, 6.25),
  "claude-sonnet-5": rate(2, 10, 0.2, 2.5),
  "claude-sonnet-5-5": rate(2, 10, 0.2, 2.5),
  "claude-sonnet-4-6": rate(3, 15, 0.3, 3.75),
  "claude-sonnet-4-5": rate(3, 15, 0.3, 3.75),
  "claude-haiku-5-5": rate(0.1, 0.5, 0.01, 0.125),
  "claude-haiku-4-5": rate(1, 5, 0.1, 1.25),
  "claude-opus-5-5": rate(4, 20, 0.2, 5),
  "gpt-5.6-sol": rate(5, 30, 0.5, 6.25),
  "gpt-5.6-terra": rate(2, 12, 0.2, 2.5),
  "gpt-5.6-luna": rate(0.2, 1.2, 0.02, 0.25),
  "gpt-5.5": rate(5, 30, 0.5),
  "gpt-5.5-pro": rate(30, 180, 30),
  "gpt-5.4": rate(2.5, 15, 0.25),
  "gpt-5.4-pro": rate(30, 180, 30),
  "gpt-5.4-mini": rate(0.75, 4.5, 0.075),
  "gpt-5.4-nano": rate(0.2, 1.25, 0.02),
  "gpt-5.3-codex-spark": rate(1.75, 14, 0.175),
  "gpt-5.3-codex": rate(1.75, 14, 0.175),
  "gpt-5.2": rate(1.75, 14, 0.175),
  "gpt-5.2-codex": rate(1.75, 14, 0.175),
  "gpt-5.1": rate(1.07, 8.5, 0.107),
  "gpt-5.1-codex-max": rate(1.25, 10, 0.125),
  "gpt-5.1-codex": rate(1.07, 8.5, 0.107),
  "gpt-5.1-codex-mini": rate(0.25, 2, 0.025),
  "gpt-5": rate(1.07, 8.5, 0.107),
  "gpt-5-codex": rate(1.07, 8.5, 0.107),
  "gpt-5-nano": rate(0.05, 0.4, 0.005),
  "gpt-6-astra": rate(10, 50, 1, 12.5),
  "gpt-6.2-astra": rate(8, 40, 0.4, 10),
  "gpt-6.2-sol": rate(2, 10, 0.1, 2.5),
  "gpt-6-luna": rate(0.1, 0.5, 0.01, 0.125),
  "gpt-6-sol": rate(2, 10, 0.2, 2.5),
  "gpt-6.1-sol": rate(2, 10, 0.1, 2.5),
  "grok-4.7": rate(2, 6, 0.5),
  "grok-4.6": rate(2, 6, 0.5),
  "grok-4.5": rate(2, 6, 0.3),
  "grok-build-0.1": rate(1, 2, 0.2),
  "muse-spark-1.2": rate(1.25, 4.25, 0.15),
  "muse-spark-1.3": rate(1.25, 4.25, 0.15),
  "muse-wonder-1.0": rate(4, 20, 0.2),
  // Base tier (context <= 200K). models.dev lists $0.30/$1.50/$0.012 above 200K.
  "muse-ember-1.0": rate(0.1, 0.5, 0.004),
  "gemini-4-argon": rate(2, 10, 0.1),
  "gemini-4-carbon": rate(2, 10, 0.1),
  "gemini-4-hydrogen": rate(1.5, 7.5, 0.075),
  "mistral-large-4": rate(0.68, 2.09, 0.07),
  // 60% off the list price 0.30/1.20/0.006 (https://opencode.ai/docs/zen/,
  // 2026-11-27, no end date given). The live catalog
  // https://opencode.ai/zen/v1/models gives the same 0.12/0.48/0.0024.
  "deepseek-v4.1-flash": rate(0.12, 0.48, 0.0024),
  // 1214 fast tiers (https://opencode.ai/docs/console/models/, 2026-12-15).
  // Both are temporary ("available for a limited time") and $0.60/$2.40 and
  // $1.20/$4.80 per 1M input/output, cache read $0.012 and $0.024.
  "deepseek-v4.1-flash-fast": rate(0.6, 2.4, 0.012),
  "deepseek-v4.1-flash-ultra-fast": rate(1.2, 4.8, 0.024),
  "deepseek-v4.1-flash-free": rate(0, 0),
  "deepseek-v4-pro": rate(0.66, 1.98, 0.022),
  "deepseek-v4-flash": rate(0.22, 0.66, 0.007),
  "glm-5.3": rate(1.4, 4.4, 0.26),
  "glm-5.3-flash": rate(0.15, 0.5, 0.03),
  "glm-5.2": rate(1.4, 4.4, 0.26),
  "glm-5.1": rate(1.4, 4.4, 0.26),
  "glm-5": rate(1, 3.2, 0.2),
  "minimax-m3": rate(0.3, 1.2, 0.06),
  "minimax-m2.7": rate(0.3, 1.2, 0.06),
  "minimax-m2.5": rate(0.3, 1.2, 0.06),
  "kimi-k3": rate(3, 15, 0.3),
  "kimi-k2.7-code": rate(0.95, 4, 0.19),
  "kimi-k2.6": rate(0.95, 4, 0.16),
  "kimi-k2.5": rate(0.6, 3, 0.1),
  "qwen3.6-plus": rate(0.5, 3, 0.05, 0.625),
  "qwen3.5-plus": rate(0.2, 1.2, 0.02, 0.25),
  "qwen3.8-max": rate(2, 6, 0.25, 2.5),
  "qwen3.8-flash": rate(0.15, 0.47, 0.016, 0.2),
}

for (const id of [
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-3.7-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.5-flash",
  "big-pickle",
  "beam-free",
  "flint-40b-free",
  "iceman-free",
  "inkling-2-small-free",
  "longcat-2.5-free",
  "hy4-flash-free",
  "mimo-v2.6-flash-free",
  "nemotron-3.5-lightning-free",
  "nemotron-3.5-super-vl-free",
])
  ZEN_PRICING[id] = rate(0, 0)
