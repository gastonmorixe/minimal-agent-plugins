/**
 * `ModelInfoSnapshot.imageSeen` through the real core registry: only a model of
 * the Anthropic provider has it. A gateway that serves Claude gives none.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { buildModelInfoSnapshot } from "@minimal-agent/core/host/model-info"
import {
  clearModelRegistry,
  clearProviderRegistry,
  listRegisteredModels,
  type ModelEntry,
  registerModel,
  registerProvider,
} from "@minimal-agent/core/host/model-registry"
import type { ProviderSetupContext } from "@minimal-agent/core/plugin-api/llm/provider-plugin"

import { bootstrapAnthropic } from "../ma-llm-anthropic-plugin/adapter.ts"
import { bootstrapAntigravity } from "../ma-llm-antigravity-plugin/adapter.ts"
import { bootstrapClinepass } from "../ma-llm-clinepass-plugin/adapter.ts"
import { bootstrapCursor } from "../ma-llm-cursor-plugin/adapter.ts"
import { bootstrapGrok } from "../ma-llm-grok-plugin/adapter.ts"
import { bootstrapHuggingFace } from "../ma-llm-huggingface-plugin/adapter.ts"
import { bootstrapMeta } from "../ma-llm-meta-plugin/adapter.ts"
import { bootstrapOllama } from "../ma-llm-ollama-plugin/adapter.ts"
import { bootstrapOpenAI } from "../ma-llm-openai-plugin/adapter.ts"
import { bootstrapOpencode } from "../ma-llm-opencode-go-plugin/adapter.ts"
import { bootstrapOpencodeZen } from "../ma-llm-opencode-zen-plugin/adapter.ts"
import { bootstrapOpenRouter } from "../ma-llm-openrouter-plugin/adapter.ts"
import { bootstrapWafer } from "../ma-llm-wafer-plugin/adapter.ts"

const ctx: ProviderSetupContext = {
  models: { register: (spec) => registerModel(spec as ModelEntry), setDefault: () => {} },
  providers: {
    register: (adapter) => registerProvider(adapter as Parameters<typeof registerProvider>[0]),
  },
}

function reset(): void {
  clearModelRegistry()
  clearProviderRegistry()
}

beforeEach(reset)
afterEach(reset)

describe("imageSeen of the current model", () => {
  it("a model switch changes the answer", () => {
    bootstrapAnthropic(ctx)
    expect(buildModelInfoSnapshot("claude-opus-4-6", "anthropic").imageSeen).toEqual({
      maxSide: 1568,
      maxTokens: 1568,
      patch: 28,
    })
    expect(buildModelInfoSnapshot("claude-opus-5-6", "anthropic").imageSeen).toEqual({
      maxSide: 2576,
      maxTokens: 4784,
      patch: 28,
    })
  })

  it("no model of another provider has the key, also not a Claude model", () => {
    for (const bootstrap of [
      bootstrapAntigravity,
      bootstrapClinepass,
      bootstrapCursor,
      bootstrapGrok,
      bootstrapHuggingFace,
      bootstrapMeta,
      bootstrapOllama,
      bootstrapOpenAI,
      bootstrapOpencode,
      bootstrapOpencodeZen,
      bootstrapOpenRouter,
      bootstrapWafer,
    ]) {
      bootstrap(ctx)
    }
    const models = listRegisteredModels()
    expect(models.some((m) => m.id.includes("claude"))).toBe(true)
    const withFact = models
      .filter((m) => "imageSeen" in buildModelInfoSnapshot(m.id, m.providerId))
      .map((m) => `${m.providerId}/${m.id}`)
    expect(withFact).toEqual([])
  })
})
