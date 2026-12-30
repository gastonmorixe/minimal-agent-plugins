import { describe, expect, it } from "bun:test"

import { bootstrapOpencode } from "./adapter.ts"
import { makeTestRegistry } from "./lib/test-registry.ts"

function setup() {
  const reg = makeTestRegistry()
  bootstrapOpencode({ models: reg.models, providers: reg.providers })
  return reg
}

describe("OpenCode Go public chat additions", () => {
  it("registers the fast chat models with their own rates and inputs", () => {
    const reg = setup()
    for (const [id, price, output, image] of [
      ["deepseek-v4.1-flash-fast", 0.3, 384_000, true],
      ["glm-5.3-fast", 2.8, 131_072, false],
      ["kimi-k3.1-pro-fast", 4, 1_048_576, true],
      ["kimi-k3.2-flash", 0.3, 1_048_576, true],
    ] as const) {
      const m = reg.resolveModel(id)
      expect(m.surfaceId).toBe("openai-chat-completions")
      expect(m.capabilities.maxOutputTokens).toBe(output)
      expect(m.capabilities.modalities.image).toBe(image)
      expect(m.pricing?.inputUSD).toBe(price)
    }
    expect(reg.resolveModel("kimi-k3.1-pro-fast").capabilities.effort.default).toBe("max")
    expect(reg.resolveModel("kimi-k3.2-flash").capabilities.effort.default).toBe("high")
    expect(reg.resolveModel("iceman-contributor-free").capabilities.contextWindow).toBe(1_048_576)
  })

  it("keeps the paid Responses models separate from the free entries", () => {
    const reg = setup()
    for (const id of ["muse-ember-1.1", "subq-savant-1.4", "subq-savant-1.5"]) {
      const m = reg.resolveModel(id)
      expect(m.surfaceId).toBe("openai-responses")
      expect(m.tags).not.toContain("free")
      expect(m.pricing?.outputUSD).toBe(id.startsWith("muse") ? 0.35 : 0.5)
      expect(m.capabilities.modalities.pdf).toBe(true)
      expect(m.capabilities.modalities.video).toBe(false)
    }
  })
})

// Live /v1/models additions on 2026-12-15 (31 chat ids). Caps and pricing: the same live list.
describe("opencode-go catalog additions (2026-12-15)", () => {
  it("registers hy4 with live caps and pricing", () => {
    const hy4 = setup().resolveModel("hy4")
    expect(hy4.providerId).toBe("opencode-go")
    expect(hy4.surfaceId).toBe("openai-chat-completions")
    expect(hy4.capabilities.contextWindow).toBe(1_048_576)
    expect(hy4.capabilities.maxOutputTokens).toBe(65_536)
    expect(hy4.capabilities.modalities.image).toBe(true)
    expect([...hy4.capabilities.effort.levels]).toEqual(["none", "high"])
    expect(hy4.pricing?.inputUSD).toBe(0.834)
    expect(hy4.pricing?.outputUSD).toBe(2.501)
    expect(hy4.pricing?.cacheReadUSD).toBe(0.042)
  })

  it("registers hy4-flash as a paid chat model", () => {
    const m = setup().resolveModel("hy4-flash")
    expect(m.providerId).toBe("opencode-go")
    expect(m.surfaceId).toBe("openai-chat-completions")
    expect(m.capabilities.contextWindow).toBe(1_048_576)
    expect(m.capabilities.maxOutputTokens).toBe(65_536)
    expect(m.capabilities.modalities.image).toBe(true)
    expect([...m.capabilities.effort.levels]).toEqual(["none", "high"])
    expect(m.pricing?.inputUSD).toBe(0.07)
    expect(m.pricing?.outputUSD).toBe(0.281)
    expect(m.pricing?.cacheReadUSD).toBe(0.003)
  })

  it("registers qwen4-max on the Messages surface with models.dev caps and pricing", () => {
    const m = setup().resolveModel("qwen4-max")
    expect(m.providerId).toBe("opencode-go")
    expect(m.surfaceId).toBe("anthropic-messages")
    expect(m.capabilities.contextWindow).toBe(1_000_000)
    expect(m.capabilities.maxOutputTokens).toBe(262_144)
    expect([...m.capabilities.effort.levels]).toEqual(["none", "low", "high", "xhigh"])
    expect(m.pricing?.inputUSD).toBe(1.5)
    expect(m.pricing?.outputUSD).toBe(4.5)
    expect(m.pricing?.cacheReadUSD).toBe(0.075)
  })

  it("registers longcat-2.5 as a paid chat model", () => {
    const lc = setup().resolveModel("longcat-2.5")
    expect(lc.providerId).toBe("opencode-go")
    expect(lc.surfaceId).toBe("openai-chat-completions")
    expect(lc.capabilities.contextWindow).toBe(1_000_000)
    expect(lc.capabilities.maxOutputTokens).toBe(262_144)
    expect(lc.capabilities.modalities.image).toBe(true)
    expect(lc.capabilities.acceptsTemperature).toBe(false)
    expect(lc.pricing?.inputUSD).toBe(0.3)
    expect(lc.pricing?.outputUSD).toBe(1.2)
    expect(lc.pricing?.cacheReadUSD).toBe(0.006)
  })

  it("registers the 2026-12-15 additions: glm-5.4, minimax-m4, step-5, beam-contributor", () => {
    const reg = setup()
    const glm = reg.resolveModel("glm-5.4")
    expect(glm.surfaceId).toBe("openai-chat-completions")
    expect(glm.capabilities.contextWindow).toBe(1_000_000)
    expect(glm.capabilities.maxOutputTokens).toBe(131_072)
    expect(glm.capabilities.modalities.pdf).toBe(true)
    expect([...glm.capabilities.effort.levels]).toEqual(["low", "high", "max"])
    expect(glm.pricing?.inputUSD).toBe(1.4)
    expect(glm.pricing?.outputUSD).toBe(4.4)
    expect(glm.pricing?.cacheReadUSD).toBe(0.26)

    const mm = reg.resolveModel("minimax-m4")
    expect(mm.capabilities.contextWindow).toBe(1_000_000)
    expect(mm.capabilities.maxOutputTokens).toBe(262_144)
    expect(mm.capabilities.acceptsTemperature).toBe(false)
    expect(mm.capabilities.acceptsTopP).toBe(false)
    expect([...mm.capabilities.effort.levels]).toEqual(["low", "medium", "high", "xhigh", "max"])
    expect(mm.pricing?.inputUSD).toBe(0.8)
    expect(mm.pricing?.outputUSD).toBe(3.1)

    const step = reg.resolveModel("step-5")
    expect(step.capabilities.maxOutputTokens).toBe(65_536)
    expect(step.capabilities.modalities.video).toBe(true)
    expect(step.pricing?.inputUSD).toBe(1)
    expect(step.pricing?.outputUSD).toBe(2.7)

    const beam = reg.resolveModel("beam-contributor")
    expect(beam.tags).toContain("free")
    expect(beam.pricing?.inputUSD).toBe(0)
    expect(beam.pricing?.outputUSD).toBe(0)
  })

  it("removes the 9 ids retired from the live list", () => {
    const gone =
      "beam-free glm-5.2 hy3 hy4-flash-free hy4-preview kimi-k2.7-code longcat-2.0 longcat-2.5-free step-5-preview"
    const reg = setup()
    for (const id of gone.split(" ")) expect(() => reg.resolveModel(id)).toThrow()
  })

  it("registers the two Responses free models (subq-savant-1.4-free, muse-ember-1.1-free)", () => {
    const reg = setup()
    const subq = reg.resolveModel("subq-savant-1.4-free")
    expect(subq.surfaceId).toBe("openai-responses")
    expect(subq.capabilities.contextWindow).toBe(4_194_304)
    expect(subq.capabilities.maxOutputTokens).toBe(4_194_304)
    expect(subq.capabilities.modalities.pdf).toBe(true)
    expect(subq.tags).toContain("free")
    expect([...subq.capabilities.effort.levels]).toEqual(["low", "high", "max"])
    expect(subq.pricing?.inputUSD).toBe(0)

    const ember = reg.resolveModel("muse-ember-1.1-free")
    expect(ember.surfaceId).toBe("openai-responses")
    expect(ember.capabilities.contextWindow).toBe(1_048_576)
    expect(ember.capabilities.maxOutputTokens).toBe(270_000)
    expect(ember.tags).toContain("free")
    expect(ember.pricing?.inputUSD).toBe(0)
  })
})
