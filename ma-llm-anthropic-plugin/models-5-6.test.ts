/**
 * Claude Opus 5.6 and Sonnet 5.6 (released 2026-12-21): registration,
 * limits, pricing, and the provider default model.
 *
 * Sources: the live `GET /v1/models/<id>?beta=true` (2026-12-23, OAuth) and
 * the platform.claude.com model pages.
 */

import { describe, expect, it } from "bun:test"

import type { ProviderModelSpec } from "@minimal-agent/core/plugin-api/llm/provider-plugin"

import { registerAnthropicModels } from "./models.ts"

function register(): { specs: Map<string, ProviderModelSpec>; defaults: (string | null)[] } {
  const specs = new Map<string, ProviderModelSpec>()
  const defaults: (string | null)[] = []
  registerAnthropicModels({
    register: (spec) => {
      specs.set(spec.id, spec)
    },
    setDefault: (id) => {
      defaults.push(id)
    },
  })
  return { specs, defaults }
}

describe("Claude 5.6 models", () => {
  it("Opus 5.6 is the provider default model", () => {
    const { specs, defaults } = register()
    expect(defaults).toEqual(["claude-opus-5-6"])
    expect(specs.has("claude-opus-5-6")).toBe(true)
  })

  it("Opus 5.6 registers at $4/$20 with no fast tier and a 128k batch limit", () => {
    const opus = register().specs.get("claude-opus-5-6")!
    expect(opus.aliases).toContain("claude-opus-5-6[1m]")
    expect(opus.pricing.inputUSD).toBe(4)
    expect(opus.pricing.outputUSD).toBe(20)
    expect(opus.pricing.cacheWriteUSD).toBe(5)
    expect(opus.pricing.cacheWrite1hUSD).toBe(8)
    expect(opus.pricing.cacheReadUSD).toBe(0.2)
    // No fast mode on the Claude API, and the 300k batch beta has no effect.
    expect(opus.capabilities.speedFast).toBe(false)
    expect(opus.capabilities.maxOutputTokensBatch).toBe(128_000)
    expect(opus.capabilities.effort.default).toBe("medium")
    expect(opus.capabilities.contextWindow).toBe(1_000_000)
    expect(opus.capabilities.maxOutputTokens).toBe(128_000)
    expect(opus.capabilities.thinking.adaptive).toBe(true)
    expect(opus.capabilities.thinking.extended).toBe(false)
    expect(opus.vendorIds?.bedrock).toBe("global.anthropic.claude-opus-5-6")
  })

  it("Sonnet 5.6 registers at $2/$10 with no fast tier and a 128k batch limit", () => {
    const sonnet = register().specs.get("claude-sonnet-5-6")!
    expect(sonnet.aliases).toContain("claude-sonnet-5-6[1m]")
    expect(sonnet.pricing.inputUSD).toBe(2)
    expect(sonnet.pricing.outputUSD).toBe(10)
    expect(sonnet.pricing.cacheReadUSD).toBe(0.1)
    expect(sonnet.capabilities.speedFast).toBe(false)
    expect(sonnet.capabilities.maxOutputTokensBatch).toBe(128_000)
    expect(sonnet.capabilities.effort.default).toBe("medium")
    expect(sonnet.capabilities.contextWindow).toBe(1_000_000)
  })
})
