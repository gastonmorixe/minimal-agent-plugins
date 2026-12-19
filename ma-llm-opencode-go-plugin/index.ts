/**
 * Public surface for the OpenCode Go provider (triple-surface: OpenAI Chat,
 * Anthropic Messages and OpenAI Responses).
 *
 * @module llm/providers/opencode
 */

export { bootstrapOpencode, opencodeAdapter, opencodeProviderPlugin } from "./adapter.ts"
export {
  buildOpencodeApiKeyCredential,
  OPENCODE_API_KEY_AUTH,
  opencodeApiKeyAuth,
  opencodeApiKeyToSecrets,
  readOpencodeApiKey,
} from "./auth.ts"
export {
  CAPS_BEAM_CONTRIBUTOR,
  CAPS_CLAUDE_HAIKU_5_5,
  // Chat surface
  CAPS_DEEPSEEK_V4_1_FLASH,
  CAPS_DEEPSEEK_V4_PRO,
  CAPS_GEMINI_4_ARGON,
  CAPS_GLM_5_3,
  CAPS_GLM_5_3_FLASH,
  CAPS_GLM_5_4,
  CAPS_GPT_5_6_LUNA,
  CAPS_GPT_6_LUNA,
  CAPS_GROK_4_7,
  CAPS_HY4,
  CAPS_HY4_FLASH,
  CAPS_ICEMAN_CONTRIBUTOR_FREE,
  CAPS_KIMI_K3,
  CAPS_KIMI_K3_1_PRO,
  CAPS_LONGCAT_2_5,
  CAPS_MIMO_V2_6_FLASH,
  CAPS_MIMO_V2_6_PRO,
  // Messages surface
  CAPS_MINIMAX_M3,
  CAPS_MINIMAX_M3_1_FLASH,
  CAPS_MINIMAX_M4,
  // Responses surface
  CAPS_MUSE_EMBER_1_1_FREE,
  CAPS_MUSE_SPARK_1_2_CONTRIBUTOR,
  CAPS_MUSE_SPARK_1_3_CONTRIBUTOR,
  // Fallbacks
  CAPS_OPENCODE_CHAT_FALLBACK,
  CAPS_OPENCODE_MESSAGES_FALLBACK,
  CAPS_QWEN3_7_PLUS,
  CAPS_QWEN3_8_FLASH,
  CAPS_QWEN3_8_MAX,
  CAPS_QWEN4_MAX,
  CAPS_STEP_5,
  CAPS_SUBQ_SAVANT_1_4_FREE,
} from "./capabilities.ts"
export { registerOpencodeModelInto, registerOpencodeModels } from "./models.ts"
export {
  PRICING_BEAM_CONTRIBUTOR,
  PRICING_CLAUDE_HAIKU_5_5,
  PRICING_DEEPSEEK_V4_1_FLASH,
  PRICING_DEEPSEEK_V4_PRO,
  PRICING_GEMINI_4_ARGON,
  PRICING_GLM_5_3,
  PRICING_GLM_5_3_FLASH,
  PRICING_GLM_5_4,
  PRICING_GPT_5_6_LUNA,
  PRICING_GPT_6_LUNA,
  PRICING_GROK_4_7,
  PRICING_HY4,
  PRICING_HY4_FLASH,
  PRICING_ICEMAN_CONTRIBUTOR_FREE,
  PRICING_KIMI_K3,
  PRICING_KIMI_K3_1_PRO,
  PRICING_LONGCAT_2_5,
  PRICING_MIMO_V2_6_FLASH,
  PRICING_MIMO_V2_6_PRO,
  PRICING_MINIMAX_M3,
  PRICING_MINIMAX_M3_1_FLASH,
  PRICING_MINIMAX_M4,
  PRICING_MUSE_EMBER_1_1_FREE,
  PRICING_MUSE_SPARK_1_2_CONTRIBUTOR,
  PRICING_MUSE_SPARK_1_3_CONTRIBUTOR,
  PRICING_OPENCODE_GENERIC,
  PRICING_QWEN3_7_PLUS,
  PRICING_QWEN3_8_FLASH,
  PRICING_QWEN3_8_MAX,
  PRICING_QWEN4_MAX,
  PRICING_STEP_5,
  PRICING_SUBQ_SAVANT_1_4_FREE,
} from "./pricing.ts"
export {
  clearOpencodeGoSessionCache,
  fetchOpencodeGoSessionInfo,
  getOpencodeGoQuotaCache,
  OPENCODE_GO_USAGE_URL,
  parseGoUsageWindows,
  primeOpencodeGoSessionInfo,
} from "./session-info.ts"
