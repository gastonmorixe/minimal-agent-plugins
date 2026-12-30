import { expect, it } from "bun:test"

import { makeTestRegistry } from "./lib/test-registry.ts"
import { registerAnthropicModels } from "./models.ts"

// https://platform.claude.com/docs/en/build-with-claude/prompt-caching
it("registers the minimum prefix length for prompt caching by model", () => {
  const registry = makeTestRegistry()
  registerAnthropicModels(registry.ctx.models)
  const minimums: Record<string, number> = {
    "claude-fable-5": 512,
    "claude-fable-5-1": 512,
    "claude-fable-5-2": 512,
    "claude-opus-5": 512,
    "claude-opus-5-5": 512,
    "claude-opus-5-6": 512,
    "claude-sonnet-5-5": 512,
    "claude-sonnet-5-6": 512,
    "claude-haiku-5-5": 512,
    "claude-opus-4-8": 1024,
    "claude-sonnet-5": 1024,
    "claude-sonnet-4-6": 1024,
    "claude-opus-4-7": 2048,
    "claude-opus-4-6": 4096,
    "claude-opus-4-5": 4096,
    "claude-haiku-4-5": 4096,
  }
  for (const [id, minimum] of Object.entries(minimums)) {
    expect(registry.resolveModel(id).capabilities.caching.minPrefixTokens, id).toBe(minimum)
  }
})
