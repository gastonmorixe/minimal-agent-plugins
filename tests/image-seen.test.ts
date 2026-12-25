/**
 * `MediaLimits.seen` makes the scale of an image "proved". Only a provider with
 * a documented image size can give it: at this time, only Anthropic.
 */

import { readdirSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import { defaultCapabilities } from "@minimal-agent/core/plugin-api/llm/capabilities"

const ROOT = join(import.meta.dir, "..")
const PLUGINS = readdirSync(ROOT).filter((name) => /^ma-llm-.*-plugin$/.test(name))

interface Adapter {
  id: string
  mediaLimits?: (model: unknown) => { seen?: unknown }
}

const isAdapter = (value: unknown): value is Adapter =>
  typeof value === "object" && value !== null && "id" in value && "run" in value

/** The adapters that the plugin exports from `adapter.ts`. */
async function adaptersOf(plugin: string): Promise<Adapter[]> {
  const exports: Record<string, unknown> = await import(join(ROOT, plugin, "adapter.ts"))
  return Object.values(exports).filter(isAdapter)
}

const base = defaultCapabilities()
const SEEN = { maxSide: 1568 }
const model = (providerId: string, seen?: typeof SEEN) => ({
  id: "m",
  ...(seen ? { seen } : {}),
  providerId,
  surfaceId: "test",
  displayName: "m",
  capabilities: { ...base, modalities: { ...base.modalities, image: true } },
  pricing: { inputUSD: 0, outputUSD: 0, cacheWriteUSD: 0, cacheReadUSD: 0 },
})

describe("MediaLimits.seen", () => {
  it("finds the provider plugins", () => {
    expect(PLUGINS.length).toBeGreaterThan(10)
  })

  for (const plugin of PLUGINS) {
    it(`${plugin}: ${plugin.includes("anthropic") ? "gives" : "does not give"} seen`, async () => {
      const adapters = await adaptersOf(plugin)
      expect(adapters.length).toBeGreaterThan(0)
      for (const adapter of adapters) {
        const seenOf = (entry: unknown) => adapter.mediaLimits?.(entry).seen
        expect(seenOf(model(adapter.id))).toBeUndefined()
        const expected = plugin === "ma-llm-anthropic-plugin" ? SEEN : undefined
        expect(seenOf(model(adapter.id, SEEN))).toEqual(expected)
      }
    })
  }
})
