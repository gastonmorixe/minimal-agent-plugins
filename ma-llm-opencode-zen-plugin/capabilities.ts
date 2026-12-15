/** Per-family capabilities for the live OpenCode Zen catalog. */
import {
  type Capabilities,
  defaultCapabilities,
} from "@minimal-agent/core/plugin-api/llm/capabilities"

const CACHE = {
  explicit: false,
  automatic: true,
  ttls: [] as const,
  minPrefixTokens: 1024,
  reportsCacheHits: true,
} as const
const TOOLS = {
  userDefined: true,
  parallel: true,
  fineGrainedStreaming: true,
  toolChoice: true,
  strictSchema: false,
} as const

export type ZenCapabilityProfile =
  | "claude"
  | "gemini"
  | "gpt"
  | "grok"
  | "muse"
  | "chat"
  | "messages"
  | "free"
  | "deepseek"

const MODALITIES = {
  text: { image: false, audio: false, pdf: false, video: false },
  vision: { image: true, audio: false, pdf: false, video: false },
  all: { image: true, audio: true, pdf: true, video: true },
} as const

function make(
  profile: ZenCapabilityProfile,
  contextWindow: number,
  maxOutputTokens: number,
): Capabilities {
  const responses = profile === "gpt" || profile === "grok" || profile === "muse"
  const messages = profile === "claude" || profile === "messages"
  const gemini = profile === "gemini"
  const free = profile === "free"
  const deepseek = profile === "deepseek"
  const reasoningLevels = messages
    ? ["none", "low", "medium", "high"]
    : responses
      ? ["none", "low", "medium", "high", "xhigh", "max"]
      : deepseek
        ? ["low", "high", "max"]
        : ["low", "medium", "high", "max"]
  return {
    ...defaultCapabilities(),
    contextWindow,
    maxOutputTokens,
    maxOutputTokensBatch: null,
    thinking: {
      adaptive: messages || responses,
      extended: !messages,
      visible: true,
      interleaved: responses || messages,
    },
    effort: { levels: reasoningLevels, default: deepseek ? "high" : "medium" },
    acceptsTemperature: !responses && !gemini,
    acceptsTopP: !responses && !gemini,
    acceptsTopK: false,
    acceptsSeed: !messages && !responses,
    acceptsStopSequences: !responses,
    speedFast: false,
    caching: { ...CACHE },
    tools: { ...TOOLS },
    midConversationSystem: true,
    structuredOutputs: true,
    assistantPrefill: false,
    modalities: {
      ...(profile === "claude" ||
      profile === "gemini" ||
      profile === "grok" ||
      profile === "deepseek"
        ? MODALITIES.vision
        : profile === "muse" || free
          ? MODALITIES.all
          : MODALITIES.text),
    },
    serverSideHistory: false,
    serverTools: [],
  }
}

/** Capability profiles sourced from the Zen docs and models.dev family limits. */
export const CAPS_CLAUDE = make("claude", 1_000_000, 128_000)
export const CAPS_GEMINI = make("gemini", 1_000_000, 65_536)
export const CAPS_GPT = make("gpt", 1_050_000, 128_000)
export const CAPS_GROK = make("grok", 500_000, 128_000)
export const CAPS_MUSE = make("muse", 1_048_576, 131_072)
export const CAPS_CHAT = make("chat", 1_000_000, 131_072)
export const CAPS_MESSAGES = make("messages", 1_000_000, 131_072)
export const CAPS_FREE = make("free", 1_000_000, 131_072)
/**
 * DeepSeek V4.1 Flash (1214) and its fast tiers: 1M ctx, 384K output,
 * text+image, effort low|high|max, default high, temperature and top_p.
 * Source: live https://opencode.ai/inference/openai/v1/models (2026-12-15).
 */
export const CAPS_DEEPSEEK_FLASH = make("deepseek", 1_000_000, 384_000)

export const CAPS_OX_ALPHA_FREE = CAPS_FREE
export const CAPS_OPENCODE_ZEN_CHAT_FALLBACK = CAPS_CHAT
