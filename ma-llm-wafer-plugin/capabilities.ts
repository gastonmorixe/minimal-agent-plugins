/**
 * Wafer Chat Completions capabilities from https://pass.wafer.ai/v1/models.
 * Use `wafer.context_length`, `wafer.max_output_tokens` and the per-model
 * reasoning levels. Keep the local output budget when the API omits a cap.
 *
 * @module llm/providers/wafer/capabilities
 */

import {
  type Capabilities,
  defaultCapabilities,
} from "@minimal-agent/core/plugin-api/llm/capabilities"

import { waferImageInput } from "./input-formats.ts"

const STANDARD_LEVELS = ["none", "low", "high", "max"] as const
const KIMI_EFFORT = { levels: ["none", "high", "max"], default: "high" } as const
const DEEPSEEK_EFFORT = { levels: STANDARD_LEVELS, default: "none" } as const
const TEXT = { image: false, audio: false, pdf: false, video: false } as const
const VISION = { ...TEXT, image: true } as const

/** Shared settings for Wafer's OpenAI-compatible Chat Completions API. */
function baseWaferCaps(
  overrides: Partial<Capabilities> & Pick<Capabilities, "contextWindow" | "effort" | "modalities">,
): Capabilities {
  return {
    ...defaultCapabilities(),
    maxOutputTokens: 8_192,
    maxOutputTokensBatch: null,
    thinking: { adaptive: true, extended: false, visible: true, interleaved: false },
    speedFast: false,
    acceptsTemperature: true,
    acceptsTopP: true,
    acceptsTopK: false,
    acceptsSeed: false,
    acceptsStopSequences: true,
    caching: {
      explicit: false,
      automatic: true,
      ttls: [],
      minPrefixTokens: 1024,
      reportsCacheHits: true,
    },
    tools: {
      userDefined: true,
      parallel: true,
      fineGrainedStreaming: true,
      toolChoice: true,
      strictSchema: false,
    },
    midConversationSystem: true,
    structuredOutputs: true,
    assistantPrefill: false,
    serverSideHistory: false,
    serverTools: [],
    inputMimeTypes: waferImageInput(overrides.modalities),
    ...overrides,
  }
}

export const CAPS_GLM_5_2: Capabilities = baseWaferCaps({
  contextWindow: 1_048_576,
  modalities: TEXT,
  effort: { levels: STANDARD_LEVELS, default: "low" },
})

export const CAPS_GLM_5_3: Capabilities = baseWaferCaps({
  contextWindow: 1_048_576,
  maxOutputTokens: 1_048_576,
  modalities: TEXT,
  effort: { levels: STANDARD_LEVELS, default: "max" },
})

export const CAPS_GLM_5_3_FLASH: Capabilities = baseWaferCaps({
  contextWindow: 1_048_576,
  maxOutputTokens: 196_608,
  modalities: VISION,
  effort: { levels: STANDARD_LEVELS, default: "high" },
})

export const CAPS_GLM_5_4: Capabilities = baseWaferCaps({
  contextWindow: 1_048_576,
  maxOutputTokens: 262_144,
  modalities: VISION,
  effort: { levels: ["low", "high", "max"], default: "max" },
})

export const CAPS_KIMI_K3: Capabilities = baseWaferCaps({
  contextWindow: 1_048_576,
  maxOutputTokens: 131_072,
  modalities: VISION,
  effort: KIMI_EFFORT,
})

export const CAPS_KIMI_K3_1_PRO: Capabilities = baseWaferCaps({
  contextWindow: 1_048_576,
  maxOutputTokens: 131_072,
  modalities: VISION,
  effort: KIMI_EFFORT,
})

export const CAPS_DEEPSEEK_V4_PRO: Capabilities = baseWaferCaps({
  contextWindow: 1_048_576,
  modalities: TEXT,
  effort: DEEPSEEK_EFFORT,
})

export const CAPS_DEEPSEEK_V4_1_FLASH: Capabilities = baseWaferCaps({
  contextWindow: 1_048_576,
  modalities: VISION,
  effort: { levels: ["none", "minimal", "xlow", "low", "high", "max"], default: "none" },
})

export const CAPS_DEEPSEEK_V4_1_FLASH_1214: Capabilities = baseWaferCaps({
  contextWindow: 1_048_576,
  modalities: VISION,
  effort: DEEPSEEK_EFFORT,
})

// Retain the earlier settings for this checkpoint, absent from the current list.
export const CAPS_DEEPSEEK_V4_FLASH_0423: Capabilities = baseWaferCaps({
  contextWindow: 1_048_576,
  speedFast: true,
  modalities: TEXT,
  effort: { levels: ["low", "medium", "high"], default: "medium" },
})

export const CAPS_DEEPSEEK_V4_FLASH_0731_FAST: Capabilities = baseWaferCaps({
  contextWindow: 1_048_576,
  speedFast: true,
  modalities: TEXT,
  effort: DEEPSEEK_EFFORT,
})

export const CAPS_QWEN3_8_27B: Capabilities = baseWaferCaps({
  contextWindow: 262_144,
  maxOutputTokens: 120_000,
  modalities: VISION,
  effort: { levels: ["none", "minimal", "low", "medium", "high", "max"], default: "high" },
})

export const CAPS_ERGO: Capabilities = baseWaferCaps({
  contextWindow: 1_048_576,
  maxOutputTokens: 131_072,
  modalities: TEXT,
  // Wafer lists no default. High is the only supported reasoning level.
  effort: { levels: ["none", "high"], default: "high" },
})
