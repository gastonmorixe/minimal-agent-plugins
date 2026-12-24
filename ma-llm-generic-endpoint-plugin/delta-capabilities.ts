/**
 * Default capabilities of the delta-proxy surface.
 *
 * @module llm/providers/generic-endpoint/delta-capabilities
 */

import {
  type Capabilities,
  defaultCapabilities,
} from "@minimal-agent/core/plugin-api/llm/capabilities"

const BASE_CAPABILITIES = defaultCapabilities()

/**
 * Default capabilities advertised for ad-hoc `openai-chat-delta` models.
 *
 * The proxy forwards to an upstream model whose exact knobs vary, so the
 * defaults enable image input, parallel tools, adaptive/visible thinking, and
 * standard effort levels so user config defaults never fail validation.
 */
export const DELTA_DEFAULT_CAPABILITIES: Capabilities = {
  ...BASE_CAPABILITIES,
  contextWindow: 1_000_000,
  maxOutputTokens: 64_000,
  outputTokensShareContextWindow: true,
  thinking: {
    adaptive: true,
    extended: false,
    visible: true,
    interleaved: false,
  },
  effort: {
    levels: ["low", "medium", "high"],
    default: "medium",
  },
  acceptsTemperature: true,
  acceptsTopP: true,
  acceptsSeed: true,
  acceptsStopSequences: true,
  caching: {
    explicit: false,
    automatic: true,
    ttls: [],
    minPrefixTokens: 0,
    reportsCacheHits: true,
  },
  tools: {
    ...BASE_CAPABILITIES.tools,
    userDefined: true,
    parallel: true,
    fineGrainedStreaming: true,
    toolChoice: true,
  },
  midConversationSystem: true,
  structuredOutputs: true,
  modalities: {
    image: true,
    audio: false,
    pdf: false,
    video: false,
  },
}
