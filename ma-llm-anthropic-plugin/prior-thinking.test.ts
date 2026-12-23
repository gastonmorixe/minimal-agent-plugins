/**
 * Per-model thinking-history policy (F2): which Claude models keep the
 * thinking of all prior turns. Source: Anthropic "Thinking block preservation
 * by model" (Opus 4.5+, Sonnet 4.6+, Haiku 5.5, Fable 5.2, Mythos keep all;
 * older Opus/Sonnet and Haiku through 4.5 keep only the turn in progress).
 */

import { afterEach, describe, expect, test } from "bun:test"

import {
  clearModelRegistry,
  type ModelEntry as HostModelEntry,
  registerModel,
} from "@minimal-agent/core/host/model-registry"

import {
  createCacheSendState,
  keepsThinkingHistory,
} from "../node_modules/@minimal-agent/core/src/sdk/cache-send-policy.ts"

import { CAPS_SONNET_45 } from "./capabilities.ts"
import type { ModelEntry } from "./lib/host-types.ts"
import { registerAnthropicAdHocModelInto, registerAnthropicModels } from "./models.ts"

function catalog(): Map<string, ModelEntry> {
  const out = new Map<string, ModelEntry>()
  registerAnthropicModels({
    register: (spec) => out.set(spec.id, spec as unknown as ModelEntry),
    setDefault: () => {},
  })
  return out
}

describe("capabilities.priorThinking", () => {
  const models = catalog()
  const policy = (id: string) => models.get(id)?.capabilities.priorThinking

  test("keep-all models", () => {
    for (const id of [
      "claude-opus-5-6",
      "claude-opus-5-5",
      "claude-opus-5",
      "claude-opus-4-8",
      "claude-opus-4-7",
      "claude-opus-4-6",
      "claude-opus-4-5-20251101",
      "claude-sonnet-5-6",
      "claude-sonnet-5-5",
      "claude-sonnet-5",
      "claude-sonnet-4-6",
      "claude-haiku-5-5",
      "claude-fable-5-2",
    ]) {
      expect([id, policy(id)]).toEqual([id, "keep-all"])
    }
  })

  test("last-turn-only models keep today's strip", () => {
    for (const id of ["claude-haiku-4-5-20251001", "claude-fable-5", "claude-fable-5-1"]) {
      expect([id, policy(id)]).toEqual([id, "last-turn-only"])
    }
  })

  test("every catalog model declares a policy", () => {
    const missing = [...models.values()].filter((m) => m.capabilities.priorThinking === undefined)
    expect(missing.map((m) => m.id)).toEqual([])
  })

  test("an ad-hoc Mythos id is keep-all, an ad-hoc Fable id is not", () => {
    const seen = new Map<string, ModelEntry>()
    const registrar = {
      register: (spec: unknown) => {
        const e = spec as ModelEntry
        seen.set(e.id, e)
      },
      setDefault: () => {},
    }
    registerAnthropicAdHocModelInto(registrar as never, "claude-mythos-9-9")
    registerAnthropicAdHocModelInto(registrar as never, "claude-fable-9-9")
    expect(seen.get("claude-mythos-9-9")?.capabilities.priorThinking).toBe("keep-all")
    expect(seen.get("claude-fable-9-9")?.capabilities.priorThinking).toBe("last-turn-only")
  })
})

describe("capabilities.thinkingHistoryKeep (explicit 5.x version gate)", () => {
  const models = catalog()
  const CLEARED_5X = [
    "claude-opus-5",
    "claude-opus-5-5",
    "claude-opus-5-6",
    "claude-sonnet-5",
    "claude-sonnet-5-5",
    "claude-sonnet-5-6",
    "claude-haiku-5-5",
    "claude-fable-5-2",
  ]
  const STRIP_FORCED = [
    "claude-opus-4-8",
    "claude-opus-4-7",
    "claude-opus-4-6",
    "claude-opus-4-5-20251101",
    "claude-sonnet-4-6",
    "claude-haiku-4-5-20251001",
    "claude-fable-5",
    "claude-fable-5-1",
  ]

  afterEach(() => clearModelRegistry())

  function registerAllIntoHost(): void {
    registerAnthropicModels({
      register: (spec) => registerModel(spec as unknown as HostModelEntry),
      setDefault: () => {},
    })
  }

  test("partition covers every registered model in models.ts", () => {
    const expected = [...CLEARED_5X, ...STRIP_FORCED].sort()
    const actual = [...models.keys()].sort()
    expect(actual).toEqual(expected)
  })

  test("every 5.x keep-all model sets thinkingHistoryKeep: true and passes keepsThinkingHistory under keep", () => {
    registerAllIntoHost()
    const keep = createCacheSendState({ thinkingHistory: "keep" })
    const strip = createCacheSendState({})
    for (const id of CLEARED_5X) {
      expect([id, models.get(id)?.capabilities.thinkingHistoryKeep]).toEqual([id, true])
      expect([id, keepsThinkingHistory(keep, id, "anthropic")]).toEqual([id, true])
      expect([id, keepsThinkingHistory(strip, id, "anthropic")]).toEqual([id, false])
    }
  })

  test("every 4.x model (including claude-opus-4-8) and fable-5/5-1 stay strip under keep", () => {
    registerAllIntoHost()
    const keep = createCacheSendState({ thinkingHistory: "keep" })
    // Explicit assertion for claude-opus-4-8: priorThinking is keep-all, but the 5.x gate keeps it stripped.
    expect(models.get("claude-opus-4-8")?.capabilities.priorThinking).toBe("keep-all")
    expect(models.get("claude-opus-4-8")?.capabilities.thinkingHistoryKeep).toBe(false)
    expect(keepsThinkingHistory(keep, "claude-opus-4-8", "anthropic")).toBe(false)

    for (const id of STRIP_FORCED) {
      expect([id, models.get(id)?.capabilities.thinkingHistoryKeep]).toEqual([id, false])
      expect([id, keepsThinkingHistory(keep, id, "anthropic")]).toEqual([id, false])
    }
    expect(CAPS_SONNET_45.thinkingHistoryKeep).toBe(false)
  })

  test("ad-hoc and uncataloged models never get thinkingHistoryKeep: true", () => {
    const seen = new Map<string, ModelEntry>()
    const registrar = {
      register: (spec: unknown) => {
        const entry = spec as ModelEntry
        seen.set(entry.id, entry)
        registerModel(spec as unknown as HostModelEntry)
      },
      setDefault: () => {},
    }
    const keep = createCacheSendState({ thinkingHistory: "keep" })
    for (const id of [
      "claude-sonnet-4-5",
      "claude-sonnet-4-5-20250929",
      "claude-3-7-sonnet-latest",
      "claude-unknown-model",
      "claude-opus-5-7",
      "claude-mythos-5-1",
    ]) {
      registerAnthropicAdHocModelInto(registrar as never, id)
      expect([id, seen.get(id)?.capabilities.thinkingHistoryKeep]).toEqual([id, false])
      expect([id, keepsThinkingHistory(keep, id, "anthropic")]).toEqual([id, false])
    }
  })
})
