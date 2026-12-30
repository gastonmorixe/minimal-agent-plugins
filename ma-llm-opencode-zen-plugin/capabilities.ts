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

// https://opencode.ai/inference/openai/v1/models (2026-12-30).
// Override family limits only for listed chat models. Preserve the ad-hoc fallback.
const limits = new Map<string, readonly [number, number]>()
function setLimits(context: number, output: number, ids: string[]): void {
  for (const id of ids) limits.set(id, [context, output])
}
setLimits(200_000, 32_000, ["big-pickle", "mimo-v2.6-flash-free", "deepseek-v4.1-flash-free"])
setLimits(200_000, 64_000, ["claude-haiku-4-5", "claude-opus-4-5"])
setLimits(1_000_000, 384_000, ["deepseek-v4-pro"])
setLimits(1_048_576, 65_536, [
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.6-flash",
  "gemini-3.7-flash",
  "gemini-3.8-flash",
  "gemini-4-argon",
  "gemini-4-carbon",
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "hy4-flash-free",
  "hy4",
])
setLimits(400_000, 128_000, [
  "gpt-5",
  "gpt-5-codex",
  "gpt-5.1",
  "gpt-5.1-codex",
  "gpt-5.1-codex-max",
  "gpt-5.1-codex-mini",
  "gpt-5.2",
  "gpt-5.2-codex",
  "gpt-5.3-codex",
  "gpt-5.4-mini",
  "gpt-5.4-nano",
])
setLimits(128_000, 128_000, ["gpt-5.3-codex-spark"])
setLimits(500_000, 500_000, ["grok-4.5", "grok-4.6", "grok-4.7"])
setLimits(256_000, 256_000, ["grok-build-0.1"])
setLimits(1_048_576, 1_048_576, ["kimi-k3", "kimi-k3.1-pro", "kimi-k3.1-pro-fast"])
setLimits(204_800, 131_072, ["minimax-m2.5", "minimax-m2.7"])
setLimits(512_000, 128_000, ["minimax-m3"])
setLimits(1_000_000, 524_288, ["minimax-m3.1-flash"])
setLimits(524_288, 262_144, ["mistral-large-4"])
setLimits(262_144, 65_536, ["qwen3.5-plus", "qwen3.6-plus"])
setLimits(262_144, 131_072, ["qwen3.8-max", "iceman-free"])
setLimits(262_144, 262_144, [
  "nemotron-3.5-lightning-free",
  "flint-v1.1-free",
  "nemotron-3.5-super-vl",
])
setLimits(1_048_576, 131_072, ["amazon-ergo-1.0", "nemotron-3.5-super-vl-free", "crux-alpha-free"])
setLimits(1_048_576, 270_000, ["muse-ember-1.0", "muse-ember-1.1-free", "muse-ember-1.1"])

const noSampling = { acceptsTemperature: false, acceptsTopP: false, acceptsTopK: false }
const fullSampling = { acceptsTemperature: true, acceptsTopP: true, acceptsTopK: true }
const standard = ["low", "medium", "high", "xhigh", "max"]
const claude56 = {
  ...noSampling,
  effort: { levels: standard, default: "medium" },
  caching: {
    ...CACHE,
    explicit: true,
    automatic: false,
    ttls: ["5m", "1h"] as const,
    minPrefixTokens: 512,
  },
  tools: { ...TOOLS, strictSchema: true },
}
const astra = {
  effort: { levels: standard, default: "medium" },
  tools: { ...TOOLS, strictSchema: true },
}
const kimiPro = {
  ...noSampling,
  effort: { levels: ["low", "high", "max"], default: "max" },
  midConversationSystem: false,
  tools: { ...TOOLS, strictSchema: true },
}
const ember = {
  effort: { levels: ["minimal", ...standard], default: "medium" },
  acceptsTemperature: true,
  acceptsTopP: true,
  midConversationSystem: false,
}
const hy4 = {
  ...fullSampling,
  effort: { levels: ["none", "high"], default: "high" },
  midConversationSystem: false,
}
const overrides: Readonly<Record<string, Partial<Capabilities>>> = {
  "claude-opus-5-6": claude56,
  "claude-sonnet-5-6": claude56,
  "gpt-6-astra": astra,
  "gpt-6.2-astra": astra,
  "gpt-6.3-astra": astra,
  "kimi-k3.1-pro": kimiPro,
  "kimi-k3.1-pro-fast": kimiPro,
  "muse-ember-1.1": ember,
  "muse-ember-1.1-free": ember,
  "muse-ember-1.0": ember,
  hy4,
  "hy4-flash-free": hy4,
  "minimax-m3.1-flash": {
    effort: { levels: standard, default: "medium" },
    midConversationSystem: false,
    tools: { ...TOOLS, toolChoice: false },
  },
  "glm-5.3-fast": {
    ...fullSampling,
    effort: { levels: ["low", "high", "max"], default: "high" },
    tools: { ...TOOLS, toolChoice: false },
  },
  "nemotron-3.5-super-vl": {
    ...fullSampling,
    midConversationSystem: false,
    effort: defaultCapabilities().effort,
  },
  "crux-alpha-free": {
    midConversationSystem: false,
    acceptsTopP: false,
    effort: { levels: ["none", ...standard], default: "medium" },
  },
  "qwen3.8-max": {
    ...fullSampling,
    midConversationSystem: false,
    effort: { levels: ["low", "medium", "xhigh"], default: "medium" },
  },
  "qwen3.8-omni-flash": {
    ...fullSampling,
    midConversationSystem: false,
    effort: { levels: ["none", "low", "medium", "xhigh"], default: "xhigh" },
  },
}

/** Apply the published per-model limits before the surface filters input types. */
export function zenCapabilities(id: string, base: Capabilities): Capabilities {
  const limit = limits.get(id)
  return {
    ...base,
    ...overrides[id],
    contextWindow: limit?.[0] ?? base.contextWindow,
    maxOutputTokens: limit?.[1] ?? base.maxOutputTokens,
  }
}
