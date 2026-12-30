/**
 * OpenCode Zen registry. Source: https://opencode.ai/inference/openai/v1/models
 * (2026-12-30). Keep earlier entries. Add chat models only on supported surfaces.
 */

import type { Capabilities } from "@minimal-agent/core/plugin-api/llm/capabilities"

import { estimatorForModelId } from "../ma-token-estimate-kit/src/index.ts"

import {
  CAPS_CHAT,
  CAPS_CLAUDE,
  CAPS_DEEPSEEK_FLASH,
  CAPS_FREE,
  CAPS_GEMINI,
  CAPS_GPT,
  CAPS_GROK,
  CAPS_MESSAGES,
  CAPS_MUSE,
  CAPS_OPENCODE_ZEN_CHAT_FALLBACK,
  zenCapabilities,
} from "./capabilities.ts"
import { withOpencodeInputMimeTypes } from "./input-formats.ts"
import type { SurfaceId } from "./lib/host-types.ts"
import type { ModelRegistrar, ProviderModelSpec } from "./lib/provider-plugin.ts"
import { PRICING_OPENCODE_ZEN_GENERIC, PRICING_OX_ALPHA_FREE, ZEN_PRICING } from "./pricing.ts"

/**
 * Fallback tokenizer family for an id that the kit map does not know (for
 * example `big-pickle` or `nemotron-*`). Zen serves models of many vendors,
 * so `generic` (the fit on the union of 12 reference tokenizers) is the
 * safest guess.
 */
const ZEN_FALLBACK_FAMILY = "generic" as const

/** Tag on a Zen model whose price is unknown and that is not marked free. */
export const ZEN_UNKNOWN_PAID_TAG = "unknown-paid"

interface ZenModelSpec extends ProviderModelSpec {
  surfaceId: SurfaceId
}

type Family =
  | "claude"
  | "gemini"
  | "gpt"
  | "grok"
  | "muse"
  | "deepseek"
  | "chat"
  | "messages"
  | "free"
const familyFor = (id: string): Family => {
  if (id.startsWith("claude-")) return "claude"
  if (id.startsWith("gemini-")) return "gemini"
  if (id.startsWith("gpt-")) return "gpt"
  if (id.startsWith("grok-")) return "grok"
  if (id.startsWith("muse-")) return "muse"
  if (id.endsWith("-free") || id === "big-pickle") return "free"
  if (id.startsWith("deepseek-v4.1-flash")) return "deepseek"
  if (id === "qwen3.8-max" || id === "qwen3.8-omni-flash") return "chat"
  if (id.startsWith("qwen")) return "messages"
  return "chat"
}
const surfaceFor = (family: Family): SurfaceId => {
  if (family === "claude" || family === "messages") return "anthropic-messages"
  if (family === "gpt" || family === "grok" || family === "muse") return "openai-responses"
  return "openai-chat-completions"
}
const capsFor = (family: Family): Capabilities =>
  ({
    claude: CAPS_CLAUDE,
    gemini: CAPS_GEMINI,
    gpt: CAPS_GPT,
    grok: CAPS_GROK,
    muse: CAPS_MUSE,
    deepseek: CAPS_DEEPSEEK_FLASH,
    chat: CAPS_CHAT,
    messages: CAPS_MESSAGES,
    free: CAPS_FREE,
  })[family]

const LIVE_MODEL_IDS = [
  "claude-fable-5",
  "claude-fable-5-1",
  "claude-fable-5-2",
  "claude-opus-5",
  "claude-opus-5-5",
  "claude-opus-4-8",
  "claude-opus-4-7",
  "claude-opus-4-6",
  "claude-opus-4-5",
  "claude-sonnet-5",
  "claude-sonnet-5-5",
  "claude-sonnet-4-6",
  "claude-haiku-5-5",
  "claude-haiku-4-5",
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-3.7-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.5-flash",
  "gemini-4-argon",
  "gemini-4-carbon",
  "gemini-4-hydrogen",
  "gpt-6.1-sol",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-6-astra",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.5",
  "gpt-5.5-pro",
  "gpt-5.4",
  "gpt-5.4-pro",
  "gpt-5.4-mini",
  "gpt-5.4-nano",
  "gpt-5.3-codex-spark",
  "gpt-5.3-codex",
  "gpt-5.2",
  "gpt-5.2-codex",
  "gpt-5.1",
  "gpt-5.1-codex-max",
  "gpt-5.1-codex",
  "gpt-5.1-codex-mini",
  "gpt-5",
  "gpt-5-codex",
  "grok-build-0.1",
  "grok-4.7",
  "grok-4.6",
  "grok-4.5",
  "muse-spark-1.3",
  "muse-spark-1.2",
  "muse-wonder-1.0",
  "muse-ember-1.0",
  "mistral-large-4",
  "deepseek-v4.1-flash",
  "deepseek-v4.1-flash-free",
  "deepseek-v4-pro",
  "glm-5.3-flash",
  "glm-5.3",
  "gemini-4-neon",
  "gemini-decision-1",
  "gemini-nano-banana-2.1",
  "gemini-nano-banana-3",
  "gemini-omni-1.2-flash",
  "minimax-m3",
  "minimax-m2.7",
  "minimax-m2.5",
  "kimi-k3",
  "kimi-k3.1-pro",
  "qwen3.6-plus",
  "qwen3.5-plus",
  "qwen3.8-max",
  "qwen3.8-flash",
  "qwen3.8-omni-flash",
  "gpt-6.3-astra",
  "gpt-6-luna-decision",
  "gpt-live-1",
  "gpt-live-1.1",
  "gpt-transcribe",
  "gpt-image-2.5-sunburst",
  "grok-imagine-image-2.0",
  "grok-imagine-video-1.5",
  "grok-imagine-video-1.5-lite",
  "grok-voice-transcribe-2.0",
  "grok-voice-tts-1.0",
  "deepseek-v4.1-flash-fast",
  "deepseek-v4.1-flash-ultra-fast",
  "amazon-ergo-1.0",
  "muse-ember-1.1-free",
  "flint-v1.1-free",
  "iceman-free",
  "jev-1.13",
  "jev-1.13-free",
  "jev-1.14",
  "mimo-v2.6-flash-free",
  "hy4-flash-free",
  "big-pickle",
  "nemotron-3.5-lightning-free",
  "nemotron-3.5-super-vl-free",
  "subq-savant-1.4-free",
  "seedance-2.5",
  "seedance-2.5-flash",
  "seedream-5.5",
  "veo-3.1",
  "veo-3.1-fast",
  "bge-m3",
  "codestral-embed",
  "cohere-embed-v5-fast",
  "cohere-embed-v5-pro",
  "gemini-embedding-001",
  "gemini-embedding-2",
  "mistral-embed",
  "qwen3-embedding-8b",
  "text-embedding-3-large",
  "text-embedding-3-small",
  "voyage-4",
  "voyage-code-4",
  "claude-opus-5-6",
  "claude-sonnet-5-6",
  "muse-ember-1.1",
  "glm-5.3-fast",
  "kimi-k3.1-pro-fast",
  "minimax-m3.1-flash",
  "hy4",
  "nemotron-3.5-super-vl",
  "crux-alpha-free",
] as const

function makeSpec(id: string): ZenModelSpec {
  const family = familyFor(id)
  const surfaceId = surfaceFor(family)
  const displayName = id
    .replace(/(^|-)([a-z])/g, (_, sep, c) => `${sep}${c.toUpperCase()}`)
    .replace(/-/g, " ")
  const known = ZEN_PRICING[id]
  // Free is an id marker, not a family: familyFor tests the vendor prefix
  // first, so `muse-ember-1.1-free` has family "muse" but is still free.
  const isFree = family === "free" || id.endsWith("-free") || id === "big-pickle"
  // Fail closed: an id with no ZEN_PRICING entry and no free marker has an
  // unknown price. Tag it paid so the anonymous gate refuses it rather than
  // showing it as a free model (see ZEN_UNKNOWN_PAID_TAG).
  const unknownPaid = !known && !isFree
  return {
    id,
    providerId: "opencode-zen",
    surfaceId,
    displayName,
    tags: [
      "opencode-zen",
      surfaceId,
      family,
      ...(isFree ? ["free", "cheap"] : []),
      ...(unknownPaid ? [ZEN_UNKNOWN_PAID_TAG] : []),
    ],
    // Per-model input formats: the live list, else the static flags.
    capabilities: withOpencodeInputMimeTypes(zenCapabilities(id, capsFor(family)), id, surfaceId),
    estimateTokens: estimatorForModelId(id, ZEN_FALLBACK_FAMILY),
    pricing: known ?? (isFree ? PRICING_OX_ALPHA_FREE : PRICING_OPENCODE_ZEN_GENERIC),
    vendorIds: { firstParty: id },
  }
}

const BUILTIN_MODELS = LIVE_MODEL_IDS.map(makeSpec)

/** Register all models from the live OpenCode Zen catalog snapshot. */
export function registerOpencodeZenModels(registrar: ModelRegistrar): string[] {
  for (const model of BUILTIN_MODELS) registrar.register(model)
  return [...LIVE_MODEL_IDS]
}
/** Register one ad-hoc Zen model with conservative fallback capabilities. */
export function registerOpencodeZenModelInto(registrar: ModelRegistrar, modelId: string): string {
  const spec = makeSpec(modelId)
  // Unknown ids without a known free marker are treated as paid, so the
  // anonymous gate refuses them before a request (see ZEN_UNKNOWN_PAID_TAG).
  const base = spec.tags ?? []
  const tags = base.includes("free") ? base : [...base, ZEN_UNKNOWN_PAID_TAG]
  registrar.register({
    ...spec,
    tags,
    capabilities: withOpencodeInputMimeTypes(
      CAPS_OPENCODE_ZEN_CHAT_FALLBACK,
      modelId,
      spec.surfaceId,
    ),
  })
  return modelId
}
export { LIVE_MODEL_IDS }
