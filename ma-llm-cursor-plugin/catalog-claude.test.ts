import { expect, test } from "bun:test"

import { getCursorEncodeSpec, lookupCursorRunSku } from "./encode-spec.ts"
import type { ProviderModelSpec } from "./lib/provider-plugin.ts"
import { registerCursorModels } from "./models.ts"

// Cursor AvailableModels: the default is high in the 300k context, not max mode.
test("Cursor registers Claude 5.6 with the advertised effort variants and text-only input", () => {
  const models = new Map<string, ProviderModelSpec>()
  registerCursorModels({
    register(model) {
      models.set(model.id, model)
    },
    setDefault(id) {
      expect(id).toBe("cursor-auto")
    },
  })
  const levels = ["low", "medium", "high", "xhigh", "max"]
  for (const family of ["opus", "sonnet"]) {
    const wire = `claude-${family}-5-6`
    const id = `cursor-${wire}`
    const model = models.get(id)
    expect(model?.capabilities.contextWindow).toBe(300_000)
    expect(model?.capabilities.thinking.visible).toBe(true)
    expect(model?.capabilities.effort.levels).toEqual(levels)
    expect(model?.tags).toContain("vision")
    expect(model?.capabilities.modalities.image).toBe(false)
    expect(getCursorEncodeSpec(id)?.defaultRunModelId).toBe(`${wire}-high`)
    for (const effort of levels) {
      const variant = models.get(`${id}-${effort}`)
      expect(variant?.capabilities.effort.levels).toEqual([effort])
      expect(variant?.vendorIds?.cursor).toBe(`${wire}-${effort}`)
      expect(lookupCursorRunSku(wire, { effort })).toBe(`${wire}-${effort}`)
    }
  }
})
