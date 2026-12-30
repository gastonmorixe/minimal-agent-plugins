/**
 * HuggingFace model registry entries.
 *
 * HuggingFace Inference Providers uses namespaced model ids
 * (`openai/gpt-oss-120b`, `deepseek-ai/DeepSeek-V4.1-Flash`, etc.) with an
 * optional `:provider` suffix for backend selection. All register on
 * the `openai-chat-completions` surface — HuggingFace normalizes every
 * upstream model to the OpenAI Chat Completions wire format.
 *
 * The curated snapshot keeps the 2026-11-18 pricing. Capabilities were
 * checked against https://router.huggingface.co/v1/models on 2026-12-30
 * (provider pricing USD/1M, OR-ed tools/structured across live backends,
 * context = max live `context_length`, image from
 * `architecture.input_modalities`). Any other HuggingFace model id still
 * works on the wire (the CLI doesn't gate on the registry), just without a
 * local cost estimate until ad-hoc/live enrichment.
 *
 * @module llm/providers/huggingface/models
 */

import type { Capabilities } from "@minimal-agent/core/plugin-api/llm/capabilities"
import type { ModelRegistrar } from "@minimal-agent/core/plugin-api/llm/provider-plugin"

import { estimatorForModelId } from "../ma-token-estimate-kit/src/index.ts"

import {
  CAPS_HUGGINGFACE_CHAT,
  deriveHuggingFaceCapabilities,
  type HuggingFaceModelCapabilityInfo,
} from "./capabilities.ts"
import {
  PRICING_HF_DEEPSEEK_V4_1_FLASH,
  PRICING_HF_DEEPSEEK_V4_PRO,
  PRICING_HF_GENERIC,
  PRICING_HF_GLM_5_3,
  PRICING_HF_GPT_OSS_20B,
  PRICING_HF_GPT_OSS_120B,
  PRICING_HF_KIMI_K2_7_CODE,
  PRICING_HF_KIMI_K3_1_PRO,
  PRICING_HF_MINIMAX_M3,
} from "./pricing.ts"

/**
 * Fallback tokenizer family for a model id that the kit map does not know.
 * Hugging Face serves models of many vendors, so `generic` (the fit on the union of 12 reference tokenizers)
 * is the safest guess.
 */
const HF_FALLBACK_FAMILY = "generic" as const

/**
 * Local catalog of id-to-tags captured at registration, so the adapter's
 * `recommendSubagentModels` can pick scout/balanced models from THIS
 * provider's own catalog by tag without a host-registry round-trip (the old
 * `findModelByTags` from `src/`). Populated by `registerHuggingFaceModelInto`.
 */
const localCatalog = new Map<string, readonly string[]>()

/**
 * Live `/v1/models` capability slices captured 2026-11-15 for the curated
 * set. Only fields {@link deriveHuggingFaceCapabilities} reads are kept.
 */
const CURATED_CAPS = {
  "deepseek-ai/DeepSeek-V4.1-Flash": {
    architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
    providers: [
      {
        provider: "deepinfra",
        status: "live",
        context_length: 1_048_576,
        supports_tools: true,
        supports_structured_output: true,
      },
      {
        provider: "novita",
        status: "live",
        context_length: 1_048_576,
        supports_tools: true,
        supports_structured_output: true,
      },
      {
        provider: "baseten",
        status: "live",
        context_length: 1_048_576,
        supports_tools: true,
        supports_structured_output: true,
      },
      { provider: "featherless-ai", status: "live" },
    ],
  },
  "deepseek-ai/DeepSeek-V4-Pro": {
    architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    providers: [
      {
        provider: "deepinfra",
        status: "live",
        context_length: 1_048_576,
        supports_tools: true,
        supports_structured_output: true,
      },
      {
        provider: "novita",
        status: "live",
        context_length: 1_048_576,
        supports_tools: true,
        supports_structured_output: false,
      },
      { provider: "featherless-ai", status: "live" },
    ],
  },
  "moonshotai/Kimi-K2.7-Code": {
    architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
    providers: [
      {
        provider: "deepinfra",
        status: "live",
        context_length: 262_144,
        supports_tools: true,
        supports_structured_output: true,
      },
      {
        provider: "novita",
        status: "live",
        context_length: 262_144,
        supports_tools: true,
        supports_structured_output: true,
      },
      { provider: "featherless-ai", status: "live" },
    ],
  },
  "moonshotai/Kimi-K3.1-Pro": {
    architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
    providers: [
      {
        provider: "deepinfra",
        status: "live",
        context_length: 1_048_576,
        supports_tools: true,
        supports_structured_output: true,
      },
    ],
  },
  "zai-org/GLM-5.3": {
    architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    providers: [
      {
        provider: "deepinfra",
        status: "live",
        context_length: 1_048_576,
        supports_tools: true,
        supports_structured_output: false,
      },
      {
        provider: "novita",
        status: "live",
        context_length: 1_048_576,
        supports_tools: true,
        supports_structured_output: false,
      },
      {
        provider: "baseten",
        status: "live",
        context_length: 1_048_576,
        supports_tools: true,
        supports_structured_output: true,
      },
      { provider: "featherless-ai", status: "live" },
      {
        provider: "zai-org",
        status: "live",
        supports_tools: true,
        supports_structured_output: true,
      },
      {
        provider: "nscale",
        status: "live",
        context_length: 1_048_576,
        supports_tools: true,
        supports_structured_output: false,
      },
    ],
  },
  "openai/gpt-oss-120b": {
    architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    providers: [
      {
        provider: "deepinfra",
        status: "live",
        context_length: 131_072,
        supports_tools: true,
        supports_structured_output: true,
      },
      {
        provider: "novita",
        status: "live",
        context_length: 131_072,
        supports_tools: true,
        supports_structured_output: true,
      },
      {
        provider: "groq",
        status: "live",
        context_length: 131_072,
        supports_tools: true,
        supports_structured_output: true,
      },
      {
        provider: "cerebras",
        status: "live",
        context_length: 131_072,
        supports_tools: true,
        supports_structured_output: true,
      },
      {
        provider: "baseten",
        status: "live",
        context_length: 128_072,
        supports_tools: true,
        supports_structured_output: true,
      },
      { provider: "featherless-ai", status: "live" },
      {
        provider: "ovhcloud",
        status: "live",
        context_length: 131_072,
        supports_tools: true,
        supports_structured_output: true,
      },
    ],
  },
  "openai/gpt-oss-20b": {
    architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    providers: [
      {
        provider: "deepinfra",
        status: "live",
        context_length: 131_072,
        supports_tools: true,
        supports_structured_output: true,
      },
      {
        provider: "groq",
        status: "live",
        context_length: 131_072,
        supports_tools: true,
        supports_structured_output: true,
      },
      { provider: "featherless-ai", status: "live" },
      {
        provider: "ovhcloud",
        status: "live",
        context_length: 131_072,
        supports_tools: true,
        supports_structured_output: true,
      },
    ],
  },
  // Updated from https://router.huggingface.co/v1/models on 2026-12-30.
  "MiniMaxAI/MiniMax-M3": {
    architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
    providers: [
      {
        provider: "coreweave",
        status: "live",
        context_length: 262_144,
        supports_tools: true,
        supports_structured_output: true,
      },
      {
        provider: "deepinfra",
        status: "live",
        context_length: 524_288,
        supports_tools: true,
        supports_structured_output: false,
      },
      {
        provider: "parasail",
        status: "live",
        context_length: 1_048_576,
        supports_tools: true,
        supports_structured_output: false,
      },
    ],
  },
} as const satisfies Record<string, HuggingFaceModelCapabilityInfo>

function capsFor(id: keyof typeof CURATED_CAPS): Capabilities {
  return deriveHuggingFaceCapabilities(CURATED_CAPS[id])
}

/**
 * Populate the canonical model registry with the HuggingFace catalog through
 * the setup-context registrar (the `models:register` capability). Taking the
 * registrar as a parameter (rather than importing the global `registerModel`
 * from `src/`) is what lets this provider live in its own repo. Idempotent
 * (last-write-wins). Returns the registered ids for tests.
 *
 * @param registrar - Host model registrar (the `models:register` capability).
 * @returns The registered model ids.
 */
export function registerHuggingFaceModels(registrar: ModelRegistrar): string[] {
  // deepseek-ai/DeepSeek-V4.1-Flash: cheap / scout tier (supersedes V4-Flash)
  registerHuggingFaceModelInto(registrar, {
    id: "deepseek-ai/DeepSeek-V4.1-Flash",
    displayName: "DeepSeek V4.1 Flash (HuggingFace)",
    tags: ["huggingface", "openai-compatible", "cheap"],
    pricing: PRICING_HF_DEEPSEEK_V4_1_FLASH,
    capabilities: capsFor("deepseek-ai/DeepSeek-V4.1-Flash"),
  })
  // deepseek-ai/DeepSeek-V4-Pro: larger V4 tier
  registerHuggingFaceModelInto(registrar, {
    id: "deepseek-ai/DeepSeek-V4-Pro",
    displayName: "DeepSeek V4 Pro (HuggingFace)",
    tags: ["huggingface", "openai-compatible", "flagship"],
    pricing: PRICING_HF_DEEPSEEK_V4_PRO,
    capabilities: capsFor("deepseek-ai/DeepSeek-V4-Pro"),
  })
  // moonshotai/Kimi-K2.7-Code: reasoning / code / vision
  registerHuggingFaceModelInto(registrar, {
    id: "moonshotai/Kimi-K2.7-Code",
    displayName: "Kimi K2.7 Code (HuggingFace)",
    tags: ["huggingface", "openai-compatible", "reasoning", "code"],
    pricing: PRICING_HF_KIMI_K2_7_CODE,
    capabilities: capsFor("moonshotai/Kimi-K2.7-Code"),
  })
  // moonshotai/Kimi-K3.1-Pro: flagship multimodal (supersedes Kimi-K3)
  registerHuggingFaceModelInto(registrar, {
    id: "moonshotai/Kimi-K3.1-Pro",
    displayName: "Kimi K3.1 Pro (HuggingFace)",
    tags: ["huggingface", "openai-compatible", "flagship", "reasoning"],
    pricing: PRICING_HF_KIMI_K3_1_PRO,
    capabilities: capsFor("moonshotai/Kimi-K3.1-Pro"),
  })
  // zai-org/GLM-5.3: flagship / reasoning (supersedes GLM-5.2)
  registerHuggingFaceModelInto(registrar, {
    id: "zai-org/GLM-5.3",
    displayName: "GLM 5.3 (HuggingFace)",
    tags: ["huggingface", "openai-compatible", "flagship", "reasoning"],
    pricing: PRICING_HF_GLM_5_3,
    capabilities: capsFor("zai-org/GLM-5.3"),
  })
  // openai/gpt-oss-120b: open-weights reference model
  registerHuggingFaceModelInto(registrar, {
    id: "openai/gpt-oss-120b",
    displayName: "GPT-OSS 120B (HuggingFace)",
    tags: ["huggingface", "openai-compatible"],
    pricing: PRICING_HF_GPT_OSS_120B,
    capabilities: capsFor("openai/gpt-oss-120b"),
  })
  // openai/gpt-oss-20b: smaller open-weights / cheap
  registerHuggingFaceModelInto(registrar, {
    id: "openai/gpt-oss-20b",
    displayName: "GPT-OSS 20B (HuggingFace)",
    tags: ["huggingface", "openai-compatible", "cheap"],
    pricing: PRICING_HF_GPT_OSS_20B,
    capabilities: capsFor("openai/gpt-oss-20b"),
  })
  // MiniMaxAI/MiniMax-M3
  registerHuggingFaceModelInto(registrar, {
    id: "MiniMaxAI/MiniMax-M3",
    displayName: "MiniMax M3 (HuggingFace)",
    tags: ["huggingface", "openai-compatible"],
    pricing: PRICING_HF_MINIMAX_M3,
    capabilities: capsFor("MiniMaxAI/MiniMax-M3"),
  })

  return [
    "deepseek-ai/DeepSeek-V4.1-Flash",
    "deepseek-ai/DeepSeek-V4-Pro",
    "moonshotai/Kimi-K2.7-Code",
    "moonshotai/Kimi-K3.1-Pro",
    "zai-org/GLM-5.3",
    "openai/gpt-oss-120b",
    "openai/gpt-oss-20b",
    "MiniMaxAI/MiniMax-M3",
  ]
}

export interface HuggingFaceModelSpec {
  id: string
  displayName?: string
  tags?: string[]
  pricing?: typeof PRICING_HF_GENERIC
  /**
   * Per-model capabilities. Defaults to the permissive
   * {@link CAPS_HUGGINGFACE_CHAT}; pass caps derived from the live
   * `/v1/models` entry (via `deriveHuggingFaceCapabilities`) to narrow tools /
   * structured outputs / context window / image modality to what the model's
   * backends actually offer.
   */
  capabilities?: Capabilities
}

/**
 * Register a single HuggingFace slug into the given registrar. Used for the
 * built-in catalog and for ad-hoc upstream slugs the static snapshot does not
 * know yet. Also records the model's tags in the local catalog so
 * `findHuggingFaceModelByTags` can resolve sub-agent role picks locally.
 */
export function registerHuggingFaceModelInto(
  registrar: ModelRegistrar,
  spec: HuggingFaceModelSpec,
): string {
  const tags = spec.tags ?? ["huggingface", "openai-compatible"]
  registrar.register({
    id: spec.id,
    providerId: "huggingface",
    surfaceId: "openai-chat-completions",
    displayName: spec.displayName ?? spec.id,
    tags,
    capabilities: spec.capabilities ?? CAPS_HUGGINGFACE_CHAT,
    estimateTokens: estimatorForModelId(spec.id, HF_FALLBACK_FAMILY),
    pricing: spec.pricing ?? PRICING_HF_GENERIC,
    vendorIds: { firstParty: spec.id },
  })
  localCatalog.set(spec.id, tags)
  return spec.id
}

/**
 * Find a registered HuggingFace model id whose tags include every tag in
 * `mustHave`, reading THIS provider's local catalog (no host-registry read).
 * Returns the first matching id, or undefined.
 */
export function findHuggingFaceModelByTags(mustHave: readonly string[]): string | undefined {
  for (const [id, tags] of localCatalog) {
    if (mustHave.every((t) => tags.includes(t))) return id
  }
  return undefined
}
