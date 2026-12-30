/**
 * Capability tables per ClinePass model.
 *
 * Sourced from Cline's generated catalog
 * (`sdk/packages/llms/src/catalog/catalog.generated.ts` under `"cline-pass"`)
 * plus product docs (docs.cline.bot/getting-started/clinepass). All models speak
 * OpenAI Chat Completions. The adapter accepts images but cannot encode video.
 *
 * @module llm/providers/clinepass/capabilities
 */

import {
  type Capabilities,
  defaultCapabilities,
} from "@minimal-agent/core/plugin-api/llm/capabilities"

import { CLINEPASS_IMAGE_MIME_TYPES } from "./input-formats.ts"

const CACHING_AUTO = {
  explicit: false,
  automatic: true,
  ttls: [] as const,
  minPrefixTokens: 1024,
  reportsCacheHits: true,
} as const

const TOOLS_FULL = {
  userDefined: true,
  parallel: true,
  fineGrainedStreaming: true,
  toolChoice: true,
  strictSchema: false,
} as const

const MODALITIES_TEXT = {
  image: false,
  audio: false,
  pdf: false,
  video: false,
} as const

const MODALITIES_VISION = {
  image: true,
  audio: false,
  pdf: false,
  video: false,
} as const

const EFFORT_STD = {
  levels: ["low", "medium", "high", "xhigh"] as const,
  default: "medium" as const,
}

function baseReasoning(opts: {
  contextWindow: number
  maxOutputTokens: number
  vision?: boolean
}): Capabilities {
  return {
    ...defaultCapabilities(),
    contextWindow: opts.contextWindow,
    maxOutputTokens: opts.maxOutputTokens,
    maxOutputTokensBatch: null,
    thinking: { adaptive: true, extended: false, visible: true, interleaved: false },
    effort: { ...EFFORT_STD },
    acceptsTemperature: true,
    acceptsTopP: true,
    acceptsTopK: false,
    acceptsSeed: false,
    acceptsStopSequences: true,
    speedFast: false,
    caching: { ...CACHING_AUTO },
    tools: { ...TOOLS_FULL },
    midConversationSystem: true,
    structuredOutputs: true,
    assistantPrefill: false,
    modalities: opts.vision ? { ...MODALITIES_VISION } : { ...MODALITIES_TEXT },
    // Images only on a vision model (`image_url`); no PDF, audio or video.
    inputMimeTypes: opts.vision ? CLINEPASS_IMAGE_MIME_TYPES : [],
    serverSideHistory: false,
    serverTools: [],
  }
}

/** GLM-5.2 — 1M context, tools + reasoning. */
export const CAPS_GLM_5_2: Capabilities = baseReasoning({
  contextWindow: 1_048_576,
  maxOutputTokens: 131_072,
})

/** Kimi K3 — 1M context, vision + tools + reasoning (added to Pass 2026-07). */
export const CAPS_KIMI_K3: Capabilities = baseReasoning({
  contextWindow: 1_048_576,
  maxOutputTokens: 1_048_576,
  vision: true,
})

/** Kimi K2.7 Code — 262K, vision + tools + reasoning. */
export const CAPS_KIMI_K2_7_CODE: Capabilities = baseReasoning({
  contextWindow: 262_144,
  maxOutputTokens: 262_144,
  vision: true,
})

/** Kimi K2.6 — 262K, vision + tools + reasoning. */
export const CAPS_KIMI_K2_6: Capabilities = baseReasoning({
  contextWindow: 262_144,
  maxOutputTokens: 262_144,
  vision: true,
})

/** DeepSeek V4 Pro — 1M context, flagship reasoning. */
export const CAPS_DEEPSEEK_V4_PRO: Capabilities = baseReasoning({
  contextWindow: 1_048_576,
  maxOutputTokens: 393_216,
})

// Use the plugin default of medium where possible. Otherwise select high,
// the common reasoning level of the Pass models without medium.
const EFFORT_GLM_5_3 = { levels: ["low", "high", "max"], default: "high" } as const
const EFFORT_NONE_TO_MAX = { levels: ["none", "low", "high", "max"], default: "high" } as const

/** GLM 5.3 accepts text. Only the Flash variant accepts images. */
export const CAPS_GLM_5_3: Capabilities = {
  ...baseReasoning({ contextWindow: 1_048_576, maxOutputTokens: 131_072 }),
  effort: EFFORT_GLM_5_3,
}

/** GLM 5.3 Flash. */
export const CAPS_GLM_5_3_FLASH: Capabilities = {
  ...baseReasoning({ contextWindow: 1_048_576, maxOutputTokens: 131_072, vision: true }),
  effort: EFFORT_GLM_5_3,
}

/** Kimi K3.1 Pro. */
export const CAPS_KIMI_K3_1_PRO: Capabilities = {
  ...baseReasoning({ contextWindow: 1_048_576, maxOutputTokens: 770_000, vision: true }),
  effort: EFFORT_NONE_TO_MAX,
}

/** DeepSeek V4.1 Flash, dated Pass slug only. */
export const CAPS_DEEPSEEK_V4_1_FLASH_1017: Capabilities = {
  ...baseReasoning({ contextWindow: 1_048_576, maxOutputTokens: 384_000, vision: true }),
  effort: EFFORT_NONE_TO_MAX,
}

/** MiniMax M3.1 Flash. */
export const CAPS_MINIMAX_M3_1_FLASH: Capabilities = {
  ...baseReasoning({ contextWindow: 1_048_576, maxOutputTokens: 524_288, vision: true }),
  effort: { levels: ["low", "medium", "high", "xhigh", "max"], default: "medium" },
}

/** Qwen3.8 Max does not list structured output in the Pass catalog. */
export const CAPS_QWEN3_8_MAX: Capabilities = {
  ...baseReasoning({ contextWindow: 1_000_000, maxOutputTokens: 128_000, vision: true }),
  effort: { levels: ["low", "medium", "xhigh"], default: "medium" },
  structuredOutputs: false,
}

/** DeepSeek V4 Flash — 1M context, cheap scout. */
export const CAPS_DEEPSEEK_V4_FLASH: Capabilities = {
  ...baseReasoning({
    contextWindow: 1_048_576,
    maxOutputTokens: 393_216,
  }),
  speedFast: true,
}

/** MiniMax M3 — 1M context, vision. */
export const CAPS_MINIMAX_M3: Capabilities = {
  ...baseReasoning({
    contextWindow: 1_048_576,
    maxOutputTokens: 512_000,
    vision: true,
  }),
  thinking: { adaptive: true, extended: false, visible: true, interleaved: true },
}

/** MiMo V2.5 Pro — ~1.05M context. */
export const CAPS_MIMO_V2_5_PRO: Capabilities = baseReasoning({
  contextWindow: 1_050_000,
  maxOutputTokens: 131_072,
})

/** MiMo V2.5 — ~1.05M context, vision, efficient. */
export const CAPS_MIMO_V2_5: Capabilities = {
  ...baseReasoning({
    contextWindow: 1_050_000,
    maxOutputTokens: 131_072,
    vision: true,
  }),
  speedFast: true,
}

/** Qwen3.7 Max — flagship, ~1M context. */
export const CAPS_QWEN3_7_MAX: Capabilities = baseReasoning({
  contextWindow: 1_000_000,
  maxOutputTokens: 65_536,
})

/** Qwen3.7 Plus — balanced, vision. */
export const CAPS_QWEN3_7_PLUS: Capabilities = baseReasoning({
  contextWindow: 1_000_000,
  maxOutputTokens: 65_536,
  vision: true,
})
