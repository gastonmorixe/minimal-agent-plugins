/**
 * Capability tables per Anthropic model.
 *
 * Source of truth: cli.patched.cjs gates at L116443+ + L116685+
 * (`vGH`, `EGH`, `qh9`, `PH6`, `NA_`, `Pj`, `VcH`, `YW`, `JH6`) and
 * the embedded Anthropic skill at L713970 that lists feature
 * availability per model. Exception: CAPS_FABLE_5 post-dates that
 * capture; it is derived from the live `GET /v1/models?beta=true`
 * record of 2026-06-09 plus A/B request probes (see
 * docs/changes/2026-06-09-anthropic-fable-5.md), not the cjs gates.
 *
 * Each export is a complete `Capabilities` record so the registry
 * entries in `models.ts` stay declarative.
 *
 * @module llm/providers/anthropic/capabilities
 */

import type { Capabilities } from "@minimal-agent/core/plugin-api/llm/capabilities"
import { defaultCapabilities } from "@minimal-agent/core/plugin-api/llm/capabilities"

// ---------------------------------------------------------------------------
// Shared sub-shapes
// ---------------------------------------------------------------------------

const ADAPTIVE_THINKING_VISIBLE = {
  adaptive: true,
  extended: false,
  visible: true,
  interleaved: true,
} as const

const EXTENDED_THINKING_VISIBLE = {
  adaptive: false,
  extended: true,
  visible: true,
  interleaved: true,
} as const

const NO_THINKING = {
  adaptive: false,
  extended: false,
  visible: false,
  interleaved: false,
} as const

/**
 * Thinking of earlier assistant turns (Anthropic "Thinking block preservation
 * by model", https://platform.claude.com/docs/en/build-with-claude/extended-thinking):
 * "Keep all prior turns: Claude Opus 4.5 and later Opus models, Claude Sonnet
 * 4.6 and later Sonnet models, Claude Haiku 5.5, Claude Fable 5.2, Claude
 * Mythos 5.2". Older Opus/Sonnet and Haiku through 4.5 keep only the turn in
 * progress. Core keeps the history append-only only for keep-all models
 * (`--thinking-history keep`).
 */
const PRIOR_THINKING_KEEP_ALL = "keep-all" as const
const PRIOR_THINKING_LAST_TURN = "last-turn-only" as const

// Minimum prefix lengths: https://platform.claude.com/docs/en/build-with-claude/prompt-caching
const CACHING_FULL = {
  explicit: true,
  automatic: false,
  ttls: ["5m", "1h"] as const,
  minPrefixTokens: 1024,
  reportsCacheHits: true,
}

const TOOLS_FULL = {
  userDefined: true,
  parallel: true,
  fineGrainedStreaming: true,
  toolChoice: true,
  strictSchema: false,
}

const TOOLS_BASIC = {
  userDefined: true,
  parallel: true,
  fineGrainedStreaming: false,
  toolChoice: true,
  strictSchema: false,
}

const MODALITIES_TEXT_IMAGE_PDF = {
  image: true,
  audio: false,
  pdf: true,
  video: false,
}

const MODALITIES_TEXT_IMAGE = {
  image: true,
  audio: false,
  pdf: false,
  video: false,
}

// ---------------------------------------------------------------------------
// Input MIME types (per-model; the single source of truth for media gating)
// ---------------------------------------------------------------------------

/** Image formats the Messages API takes in an `image` block (no animation). */
export const ANTHROPIC_IMAGE_INPUT_MIME_TYPES: readonly string[] = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]

/**
 * Text-like document formats. The encoder (and the Files API upload) sends
 * each one as a `text/plain` document (see core `isTextLikeMime`). The list
 * holds every text type that core media ingest can give (txt, md, csv, tsv,
 * html, css, code as `text/plain`, json, ndjson, xml, yaml).
 */
export const ANTHROPIC_TEXT_DOCUMENT_MIME_TYPES: readonly string[] = [
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/tab-separated-values",
  "text/html",
  "text/css",
  "application/json",
  "application/x-ndjson",
  "application/xml",
  "application/yaml",
]

/**
 * Document formats the Messages API takes in a `document` block: PDF plus the
 * text-like types. Office files (docx, xlsx, pptx) are not in the list: they
 * need the code execution tool and `container_upload` (out of scope, v1).
 */
export const ANTHROPIC_DOCUMENT_INPUT_MIME_TYPES: readonly string[] = [
  "application/pdf",
  ...ANTHROPIC_TEXT_DOCUMENT_MIME_TYPES,
]

/** Input types of a model with image and PDF input. No audio, no video. */
const INPUT_MIME_IMAGE_PDF: readonly string[] = [
  ...ANTHROPIC_IMAGE_INPUT_MIME_TYPES,
  ...ANTHROPIC_DOCUMENT_INPUT_MIME_TYPES,
]

/** Input types of an image-only model. */
const INPUT_MIME_IMAGE: readonly string[] = [...ANTHROPIC_IMAGE_INPUT_MIME_TYPES]

const SERVER_TOOLS_FULL = ["web_search", "code_interpreter"] as const
const SERVER_TOOLS_BASIC = ["web_search"] as const

// ---------------------------------------------------------------------------
// Opus 4.7 / 4.8 (adaptive-only, full feature set)
// ---------------------------------------------------------------------------

/**
 * Opus 4.8 capabilities. Mirrors 4.7 with no breaking changes; the
 * difference is behavioral (better tool triggering, better compaction).
 *
 * Verified against the live 2026-05-28 capture:
 *   - `temperature/top_p/top_k` all 400 → acceptsTemperature/topP/topK = false
 *   - `thinking:{type:"enabled", budget_tokens}` 400 → extended = false
 *   - `effort` default "high"; "xhigh" supported on opus 4.7+
 *   - `mid-conversation-system-2026-04-07` accepted
 *   - `extended-cache-ttl-2025-04-11` accepted (1h cache)
 *   - `fast-mode-2026-02-01` accepted; speedFast = true
 */
export const CAPS_OPUS_48: Capabilities = {
  ...defaultCapabilities(),
  contextWindow: 1_000_000,
  maxOutputTokens: 128_000,
  maxOutputTokensBatch: 300_000,
  thinking: { ...ADAPTIVE_THINKING_VISIBLE },
  effort: { levels: ["low", "medium", "high", "xhigh", "max"], default: "high" },
  acceptsTemperature: false,
  acceptsTopP: false,
  acceptsTopK: false,
  acceptsSeed: false,
  acceptsStopSequences: true,
  speedFast: true,
  caching: { ...CACHING_FULL },
  tools: { ...TOOLS_FULL },
  midConversationSystem: true,
  structuredOutputs: true,
  assistantPrefill: false,
  modalities: { ...MODALITIES_TEXT_IMAGE_PDF },
  inputMimeTypes: INPUT_MIME_IMAGE_PDF,
  serverSideHistory: false,
  serverTools: [...SERVER_TOOLS_FULL],
  priorThinking: PRIOR_THINKING_KEEP_ALL,
  thinkingHistoryKeep: false,
}

/** Opus 4.7 — identical request surface to 4.8 (the announcement). */
export const CAPS_OPUS_47: Capabilities = {
  ...CAPS_OPUS_48,
  caching: { ...CACHING_FULL, minPrefixTokens: 2048 },
  thinkingHistoryKeep: false,
}

/**
 * Claude Opus 5 (`claude-opus-5`), live 2026-07-24 per `GET /v1/models`.
 * Request surface mirrors Opus 4.8: 1M context, 128k output, adaptive-only
 * thinking, effort low/medium/high/xhigh/max (default high), fast tier,
 * image + pdf input, structured outputs, full tools + caching. Pricing
 * stays $5/$25 standard (verified against platform.claude.com pricing).
 * Knowledge cutoff: May 2026 per the 2.1.323 baked catalog.
 */
export const CAPS_OPUS_5: Capabilities = {
  ...CAPS_OPUS_48,
  caching: { ...CACHING_FULL, minPrefixTokens: 512 },
  thinkingHistoryKeep: true,
}

/**
 * Claude Opus 5.5 (`claude-opus-5-5`), released 2026-09-22. Same request
 * surface as Opus 5 (1M context, 128k output, adaptive-only thinking, fast
 * tier, image + pdf input, structured outputs, full tools + caching) with
 * ONE difference: the default effort level is `medium`, not `high`. It is
 * the only model in the catalog whose default is not `high`.
 *
 * Verified 2026-09-22 against platform.claude.com/docs (models overview +
 * pricing) and the claude-code 2.1.280 baked catalog
 * (`default_effort:"medium"`, `context_window:1e6`, `max_output:128000`).
 */
export const CAPS_OPUS_55: Capabilities = {
  ...CAPS_OPUS_48,
  caching: { ...CACHING_FULL, minPrefixTokens: 512 },
  effort: { levels: ["low", "medium", "high", "xhigh", "max"], default: "medium" },
  thinkingHistoryKeep: true,
}

/**
 * Claude Opus 5.6 (`claude-opus-5-6`), released 2026-12-21. The live
 * `GET /v1/models/claude-opus-5-6?beta=true` (2026-12-23, OAuth) gives the
 * same capability set as Opus 5.5: 1M input, 128k output, adaptive-only
 * thinking, effort low..max, image + pdf input, structured outputs, batch,
 * context management, server tools. The default effort stays `medium` (docs).
 *
 * Two deltas from "What's new in Claude Opus 5.6" (platform.claude.com):
 * - No fast mode on the Claude API (Google Cloud only), so `speedFast` is
 *   false. A `speed:"fast"` request returns an error.
 * - The `output-300k-2026-03-24` batch beta has no effect, so the batch
 *   output limit is the standard 128k.
 *
 * Google Cloud has a fast tier ($8/$40). The plugin sends no `speed:"fast"`
 * for this model, so it has no fast rate picker.
 */
export const CAPS_OPUS_56: Capabilities = {
  ...CAPS_OPUS_55,
  maxOutputTokensBatch: 128_000,
  speedFast: false,
  thinkingHistoryKeep: true,
}

/**
 * Claude Opus 4.5 (`claude-opus-4-5-20251101`), live 2025-11-24 per
 * `GET /v1/models`. Older 200k/64k tier: extended thinking (enabled type)
 * with no adaptive support, effort low/medium/high (no xhigh/max),
 * image + pdf input, structured outputs, batch. Same shape as Sonnet 4.5
 * below, which is also a dated 4-5 SKU.
 */
export const CAPS_OPUS_45: Capabilities = {
  ...defaultCapabilities(),
  contextWindow: 200_000,
  maxOutputTokens: 64_000,
  maxOutputTokensBatch: null,
  thinking: { ...EXTENDED_THINKING_VISIBLE },
  effort: { levels: ["low", "medium", "high"], default: "high" },
  acceptsTemperature: true,
  acceptsTopP: true,
  acceptsTopK: true,
  acceptsSeed: false,
  acceptsStopSequences: true,
  speedFast: false,
  caching: {
    explicit: true,
    automatic: false,
    ttls: ["5m"],
    minPrefixTokens: 4096,
    reportsCacheHits: true,
  },
  tools: { ...TOOLS_BASIC },
  midConversationSystem: false,
  structuredOutputs: true,
  assistantPrefill: true,
  modalities: { ...MODALITIES_TEXT_IMAGE_PDF },
  inputMimeTypes: INPUT_MIME_IMAGE_PDF,
  serverSideHistory: false,
  serverTools: [...SERVER_TOOLS_BASIC],
  priorThinking: PRIOR_THINKING_KEEP_ALL,
  thinkingHistoryKeep: false,
}

/**
 * Claude Fable 5 (`claude-fable-5`) — public Mythos-class model, launched
 * 2026-06-09. Request surface is identical to Opus 4.8 per the live
 * `GET /v1/models?beta=true` capability record:
 *   - max_input_tokens 1_000_000, max_tokens 128_000
 *   - effort low/medium/high/xhigh/max
 *   - thinking: adaptive supported, enabled(extended) NOT supported
 *   - image_input + pdf_input, structured_outputs, code_execution, batch
 * The one deliberate difference from Opus 4.8: Fable ships a single flat
 * rate with no `speed:"fast"` tier, so `speedFast` is false (no fast
 * pricing picker in `models.ts`).
 */
/**
 * Claude Fable 5 (`claude-fable-5`) — public Mythos-class model, launched
 * 2026-06-09. Request surface is identical to Opus 4.8 per the live
 * `GET /v1/models?beta=true` capability record:
 *   - max_input_tokens 1_000_000, max_tokens 128_000
 *   - effort low/medium/high/xhigh/max
 *   - thinking: adaptive supported, enabled(extended) NOT supported
 *   - image_input + pdf_input, structured_outputs, code_execution, batch
 * The one deliberate difference from Opus 4.8: Fable ships a single flat
 * rate with no `speed:"fast"` tier, so `speedFast` is false (no fast
 * pricing picker in `models.ts`).
 */
export const CAPS_FABLE_5: Capabilities = {
  ...CAPS_OPUS_48,
  caching: { ...CACHING_FULL, minPrefixTokens: 512 },
  speedFast: false,
  // The thinking docs name only Fable 5.2 as keep-all; stay on today's strip.
  priorThinking: PRIOR_THINKING_LAST_TURN,
  thinkingHistoryKeep: false,
}

/**
 * Claude Fable 5.1 (`claude-fable-5-1`), live 2026-08-28 per `GET /v1/models`.
 * Same request surface as Fable 5 (1M, adaptive thinking, full effort
 * ladder, no fast tier). Pricing differs only on cache reads ($0.25/M,
 * see pricing.ts); caps stay shared with Fable 5.
 */
export const CAPS_FABLE_5_1: Capabilities = {
  ...CAPS_OPUS_48,
  caching: { ...CACHING_FULL, minPrefixTokens: 512 },
  speedFast: false,
  priorThinking: PRIOR_THINKING_LAST_TURN,
  thinkingHistoryKeep: false,
}

/**
 * Claude Fable 5.2 (`claude-fable-5-2`), live 2026-11-09 per
 * `GET /v1/models` and the newest model in the catalog. It is NOT a caps twin
 * of Fable 5 / 5.1: three things changed on the wire.
 *
 *   1. Default effort is `medium`, not `high` (the 2.1.323 baked catalog's
 *      `default_effort:"medium"`; Fable 5 and 5.1 both ship `high`).
 *   2. Fast mode is BACK: `speedFast` is true and `speed:"fast"` costs 2x
 *      ($16/$80, see `ANTHROPIC_FABLE_5_2_FAST`). Fable 5 and 5.1 are the only
 *      modern models without it.
 *   3. Output ceiling is 128k (Fable 5/5.1 cap at 64k), so
 *      `maxOutputTokens` is 128_000.
 *
 * Everything else matches the Fable family: 1M context, adaptive-only thinking
 * (extended/enabled rejected, `rejects_disabled_thinking` in the baked
 * capabilities so `thinking:{type:"disabled"}` is refused), the full effort
 * ladder low/medium/high/xhigh/max, image + pdf input, structured outputs,
 * full tools + caching.
 *
 * Live `GET /v1/models` agrees on every field it reports:
 * `max_input_tokens 1000000`, `max_tokens 128000`, all five effort levels
 * supported, `thinking.types {adaptive:true, enabled:false, disabled:false,`
 * `between_tools:false}`, image/pdf/structured-outputs/context-management all
 * true, `lifecycle:"active"`.
 */
export const CAPS_FABLE_5_2: Capabilities = {
  ...CAPS_OPUS_48,
  caching: { ...CACHING_FULL, minPrefixTokens: 512 },
  maxOutputTokens: 128_000,
  effort: { levels: ["low", "medium", "high", "xhigh", "max"], default: "medium" },
  speedFast: true,
  thinkingHistoryKeep: true,
}

// ---------------------------------------------------------------------------
// Opus 4.6 (transition tier — extended thinking still functional)
// ---------------------------------------------------------------------------

export const CAPS_OPUS_46: Capabilities = {
  ...defaultCapabilities(),
  contextWindow: 1_000_000,
  maxOutputTokens: 128_000,
  maxOutputTokensBatch: 300_000,
  thinking: { adaptive: true, extended: true, visible: true, interleaved: true },
  effort: { levels: ["low", "medium", "high", "max"], default: "high" },
  acceptsTemperature: false,
  acceptsTopP: false,
  acceptsTopK: false,
  acceptsSeed: false,
  acceptsStopSequences: true,
  speedFast: true,
  caching: { ...CACHING_FULL, minPrefixTokens: 4096 },
  tools: { ...TOOLS_FULL },
  midConversationSystem: true,
  structuredOutputs: true,
  assistantPrefill: false,
  modalities: { ...MODALITIES_TEXT_IMAGE_PDF },
  inputMimeTypes: INPUT_MIME_IMAGE_PDF,
  serverSideHistory: false,
  serverTools: [...SERVER_TOOLS_FULL],
  priorThinking: PRIOR_THINKING_KEEP_ALL,
  thinkingHistoryKeep: false,
}

// Haiku 5.5 (first 1M Haiku; adaptive thinking; full effort ladder)
// ---------------------------------------------------------------------------
export const CAPS_HAIKU_55: Capabilities = {
  ...defaultCapabilities(),
  contextWindow: 1_000_000,
  maxOutputTokens: 128_000,
  maxOutputTokensBatch: 300_000,
  thinking: { ...ADAPTIVE_THINKING_VISIBLE },
  effort: { levels: ["low", "medium", "high", "xhigh", "max"], default: "medium" },
  acceptsTemperature: false,
  acceptsTopP: false,
  acceptsTopK: false,
  acceptsSeed: false,
  acceptsStopSequences: true,
  speedFast: false,
  caching: { ...CACHING_FULL, minPrefixTokens: 512 },
  tools: { ...TOOLS_FULL },
  midConversationSystem: true,
  structuredOutputs: true,
  assistantPrefill: false,
  modalities: { ...MODALITIES_TEXT_IMAGE_PDF },
  inputMimeTypes: INPUT_MIME_IMAGE_PDF,
  serverSideHistory: false,
  serverTools: [...SERVER_TOOLS_FULL],
  priorThinking: PRIOR_THINKING_KEEP_ALL,
  thinkingHistoryKeep: true,
}

/**
 * Claude Sonnet 5.5 (`claude-sonnet-5-5`), live 2026-09-28 per
 * `GET /v1/models`. Request surface mirrors Sonnet 5 (1M context, 128k
 * output, adaptive-only thinking, full effort ladder low/medium/high/xhigh/
 * max with medium default, image + pdf input, structured outputs, full tools
 * + caching, batch). The only wire-visible delta is
 * `thinking.between_tools` supported; the capability table carries no
 * between-tools slot, so the record is identical to Sonnet 5.
 */
export const CAPS_SONNET_55: Capabilities = {
  ...defaultCapabilities(),
  contextWindow: 1_000_000,
  maxOutputTokens: 128_000,
  maxOutputTokensBatch: 300_000,
  thinking: { adaptive: true, extended: false, visible: true, interleaved: true },
  effort: { levels: ["low", "medium", "high", "xhigh", "max"], default: "medium" },
  acceptsTemperature: false,
  acceptsTopP: false,
  acceptsTopK: false,
  acceptsSeed: false,
  acceptsStopSequences: true,
  speedFast: false,
  caching: { ...CACHING_FULL, minPrefixTokens: 512 },
  tools: { ...TOOLS_FULL },
  midConversationSystem: true,
  structuredOutputs: true,
  assistantPrefill: false,
  modalities: { ...MODALITIES_TEXT_IMAGE_PDF },
  inputMimeTypes: INPUT_MIME_IMAGE_PDF,
  serverSideHistory: false,
  serverTools: [...SERVER_TOOLS_FULL],
  priorThinking: PRIOR_THINKING_KEEP_ALL,
  thinkingHistoryKeep: true,
}

/**
 * Claude Sonnet 5.6 (`claude-sonnet-5-6`), released 2026-12-21. The live
 * `GET /v1/models/claude-sonnet-5-6?beta=true` (2026-12-23, OAuth) gives the
 * same capability set as Opus 5.6 (1M input, 128k output, adaptive-only
 * thinking, effort low..max). No fast tier. The docs list only Sonnet 5.5
 * and older for the 300k batch output beta, so the batch output limit is the
 * standard 128k.
 *
 * Deltas from Sonnet 5.5 ("What's new in Claude Sonnet 5.6"):
 * - `thinking:{type:"between_tools"}` returns a 400. The plugin never sends
 *   it (adaptive only).
 * - The docs give the default effort as `medium` (Sonnet 5.5: `high`).
 * - Its thinking blocks carry over only to Opus 5.6. The API drops them on
 *   a switch to other models, so `keep-all` stays correct.
 */
export const CAPS_SONNET_56: Capabilities = {
  ...CAPS_SONNET_55,
  maxOutputTokensBatch: 128_000,
  thinkingHistoryKeep: true,
}

// ---------------------------------------------------------------------------
// Sonnet 5 (most-agentic Sonnet; adaptive thinking, effort incl. xhigh)
// ---------------------------------------------------------------------------

/**
 * Claude Sonnet 5 (`claude-sonnet-5`), launched 2026-06-30. Positioned as
 * the most agentic Sonnet, with performance close to Opus 4.8 at lower cost
 * (https://www.anthropic.com/news/claude-sonnet-5).
 *
 * Request surface mirrors Sonnet 4.6 (1M-native context, adaptive-only
 * thinking, no `speed:"fast"` tier, image + pdf input, structured outputs,
 * full tools + caching) with one documented difference: the launch
 * cost-performance charts plot Sonnet 5 at an `xhigh` effort level, so the
 * effort ladder gains `xhigh` over Sonnet 4.6's `low|medium|high`. The
 * default stays `medium` (the Sonnet-family default); callers opt up to
 * `high`/`xhigh` for harder agentic work. The model also ships an updated
 * tokenizer (≈1.0-1.35x token expansion vs Sonnet 4.6), which the
 * introductory pricing offsets to stay roughly cost-neutral.
 */
export const CAPS_SONNET_5: Capabilities = {
  ...defaultCapabilities(),
  contextWindow: 1_000_000,
  maxOutputTokens: 64_000,
  maxOutputTokensBatch: 300_000,
  thinking: { adaptive: true, extended: false, visible: true, interleaved: true },
  effort: { levels: ["low", "medium", "high", "xhigh", "max"], default: "medium" },
  acceptsTemperature: false,
  acceptsTopP: false,
  acceptsTopK: false,
  acceptsSeed: false,
  acceptsStopSequences: true,
  speedFast: false,
  caching: { ...CACHING_FULL },
  tools: { ...TOOLS_FULL },
  midConversationSystem: true,
  structuredOutputs: true,
  assistantPrefill: false,
  modalities: { ...MODALITIES_TEXT_IMAGE_PDF },
  inputMimeTypes: INPUT_MIME_IMAGE_PDF,
  serverSideHistory: false,
  serverTools: [...SERVER_TOOLS_FULL],
  priorThinking: PRIOR_THINKING_KEEP_ALL,
  thinkingHistoryKeep: true,
}

// ---------------------------------------------------------------------------
// Sonnet 4.6 (effort-supporting, no fast mode, no xhigh)
// ---------------------------------------------------------------------------

export const CAPS_SONNET_46: Capabilities = {
  ...defaultCapabilities(),
  contextWindow: 1_000_000,
  maxOutputTokens: 64_000,
  maxOutputTokensBatch: 300_000,
  thinking: { adaptive: true, extended: false, visible: true, interleaved: true },
  effort: { levels: ["low", "medium", "high", "max"], default: "medium" },
  acceptsTemperature: false,
  acceptsTopP: false,
  acceptsTopK: false,
  acceptsSeed: false,
  acceptsStopSequences: true,
  speedFast: false,
  caching: { ...CACHING_FULL },
  tools: { ...TOOLS_FULL },
  midConversationSystem: true,
  structuredOutputs: true,
  assistantPrefill: false,
  modalities: { ...MODALITIES_TEXT_IMAGE_PDF },
  inputMimeTypes: INPUT_MIME_IMAGE_PDF,
  serverSideHistory: false,
  serverTools: [...SERVER_TOOLS_FULL],
  priorThinking: PRIOR_THINKING_KEEP_ALL,
  thinkingHistoryKeep: false,
}

// ---------------------------------------------------------------------------
// Sonnet 4.5 (live 1M native per GET /v1/models; extended thinking, dated SKU)
// ---------------------------------------------------------------------------

export const CAPS_SONNET_45: Capabilities = {
  ...defaultCapabilities(),
  contextWindow: 1_000_000,
  maxOutputTokens: 64_000,
  maxOutputTokensBatch: null,
  thinking: { ...EXTENDED_THINKING_VISIBLE },
  effort: { levels: [], default: "medium" },
  acceptsTemperature: true,
  acceptsTopP: true,
  acceptsTopK: true,
  acceptsSeed: false,
  acceptsStopSequences: true,
  speedFast: false,
  caching: {
    explicit: true,
    automatic: false,
    ttls: ["5m"],
    minPrefixTokens: 1024,
    reportsCacheHits: true,
  },
  tools: { ...TOOLS_BASIC },
  midConversationSystem: false,
  structuredOutputs: true,
  assistantPrefill: true,
  modalities: { ...MODALITIES_TEXT_IMAGE_PDF },
  inputMimeTypes: INPUT_MIME_IMAGE_PDF,
  serverSideHistory: false,
  serverTools: [...SERVER_TOOLS_BASIC],
  priorThinking: PRIOR_THINKING_LAST_TURN,
  thinkingHistoryKeep: false,
}

// ---------------------------------------------------------------------------
// Haiku 4.5 (no thinking, no effort, fast & cheap)
// ---------------------------------------------------------------------------

export const CAPS_HAIKU_45: Capabilities = {
  ...defaultCapabilities(),
  contextWindow: 200_000,
  maxOutputTokens: 64_000,
  maxOutputTokensBatch: null,
  thinking: { ...NO_THINKING },
  effort: { levels: [], default: "medium" },
  acceptsTemperature: true,
  acceptsTopP: true,
  acceptsTopK: true,
  acceptsSeed: false,
  acceptsStopSequences: true,
  speedFast: false,
  caching: {
    explicit: true,
    automatic: false,
    ttls: ["5m"],
    minPrefixTokens: 4096,
    reportsCacheHits: true,
  },
  tools: { ...TOOLS_BASIC },
  midConversationSystem: false,
  structuredOutputs: true,
  assistantPrefill: true,
  modalities: { ...MODALITIES_TEXT_IMAGE },
  inputMimeTypes: INPUT_MIME_IMAGE,
  serverSideHistory: false,
  serverTools: [...SERVER_TOOLS_BASIC],
  priorThinking: PRIOR_THINKING_LAST_TURN,
  thinkingHistoryKeep: false,
}
